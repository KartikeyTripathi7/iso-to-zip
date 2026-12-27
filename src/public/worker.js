import { inspectIsoImage } from '/shared/iso-inspector.js';
import { convertIsoEntriesToZip } from '/shared/converter.js';
import {
  createBlobZipSink,
  createBrowserFileReader,
  createDirectDiskZipSink,
} from './browser-stream.js';

let activeAbortController = null;
let paused = false;
let pauseWaiters = [];

function wakePaused() {
  const resolvers = pauseWaiters;
  pauseWaiters = [];
  for (const r of resolvers) r();
}

async function waitIfPaused() {
  while (paused) {
    if (activeAbortController?.signal.aborted) return;
    await new Promise((resolve) => pauseWaiters.push(resolve));
  }
}

self.onmessage = async (event) => {
  const msg = event.data;
  if (!msg || !msg.type) return;

  if (msg.type === 'pause') {
    paused = true;
    self.postMessage({ type: 'state', state: 'paused' });
    return;
  }

  if (msg.type === 'resume') {
    paused = false;
    wakePaused();
    self.postMessage({ type: 'state', state: 'running' });
    return;
  }

  if (msg.type === 'cancel') {
    paused = false;
    if (activeAbortController) activeAbortController.abort();
    wakePaused();
    return;
  }

  if (msg.type === 'inspect') {
    try {
      const reader = createBrowserFileReader(msg.file);
      const inspected = await inspectIsoImage(reader, {
        filesystemPreference: msg.filesystemPreference || 'auto',
      });
      const fileKey = `${msg.file.name}:${msg.file.size}:${msg.file.lastModified}`;
      // Send lightweight metadata to main thread (keep full entries with extents cached in worker)
      self.__lastInspection = { fileKey, inspected };
      self.postMessage({
        type: 'inspected',
        requestId: msg.requestId,
        result: {
          isoSizeBytes: inspected.isoSizeBytes,
          filesystem: inspected.filesystem,
          activeView: inspected.activeView,
          availableViews: inspected.availableViews,
          volumeLabel: inspected.volumeLabel,
          blockSize: inspected.blockSize,
          fileCount: inspected.fileCount,
          folderCount: inspected.folderCount,
          totalUncompressedBytes: inspected.totalUncompressedBytes,
          largestFileBytes: inspected.largestFileBytes,
          requiresZip64: inspected.requiresZip64,
          entries: inspected.entries.map((e) => ({
            path: e.path,
            name: e.name,
            isDirectory: e.isDirectory,
            isSymlink: e.isSymlink,
            size: e.size,
            mtime: e.mtime instanceof Date ? e.mtime.toISOString() : null,
          })),
        },
      });
    } catch (err) {
      self.postMessage({
        type: 'inspect-error',
        requestId: msg.requestId,
        error: err.message || 'Failed to inspect ISO image.',
        code: err.code || 'INSPECT_FAILED',
      });
    }
    return;
  }

  if (msg.type === 'convert') {
    paused = false;
    activeAbortController = new AbortController();
    let writable = null;

    try {
      const reader = createBrowserFileReader(msg.file);
      const fileKey = `${msg.file.name}:${msg.file.size}:${msg.file.lastModified}`;
      let entries;
      if (
        self.__lastInspection &&
        self.__lastInspection.fileKey === fileKey &&
        self.__lastInspection.inspected.activeView === (msg.filesystemPreference || self.__lastInspection.inspected.activeView)
      ) {
        entries = self.__lastInspection.inspected.entries;
      } else {
        const inspected = await inspectIsoImage(reader, {
          filesystemPreference: msg.filesystemPreference || 'auto',
        });
        entries = inspected.entries;
      }

      let sink;
      if (msg.deliveryMode === 'direct') {
        if (!msg.fileHandle) {
          throw new Error('Missing destination file handle for direct-to-disk streaming.');
        }
        writable = await msg.fileHandle.createWritable();
        sink = createDirectDiskZipSink(writable);
      } else {
        sink = createBlobZipSink();
      }

      const selectedPaths = Array.isArray(msg.selectedPaths) ? new Set(msg.selectedPaths) : null;

      const summary = await convertIsoEntriesToZip({
        reader,
        entries,
        sink,
        compressionMode: msg.compressionMode,
        wrapInRootFolder: msg.wrapInRootFolder || null,
        selectedPaths,
        preserveSymlinks: msg.preserveSymlinks !== false,
        signal: activeAbortController.signal,
        waitIfPaused,
        onProgress: (stats) => {
          self.postMessage({ type: 'progress', stats });
        },
      });

      await sink.flush();

      if (msg.deliveryMode === 'direct' && writable) {
        await writable.close();
        writable = null;
        self.postMessage({ type: 'complete', summary });
      } else {
        const blob = sink.toBlob();
        self.postMessage({ type: 'complete', summary, blob });
      }
    } catch (err) {
      if (writable) {
        await writable.abort().catch(() => {});
        writable = null;
      }
      const cancelled = err.name === 'AbortError' || err.code === 'ABORTED';
      self.postMessage({
        type: cancelled ? 'cancelled' : 'error',
        error: err.message || 'Conversion failed.',
        code: err.code || 'CONVERT_FAILED',
      });
    } finally {
      activeAbortController = null;
      paused = false;
      wakePaused();
    }
  }
};
