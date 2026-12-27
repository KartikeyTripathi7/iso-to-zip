import {
  COMPRESSION_MODES,
  INCOMPRESSIBLE_EXTENSIONS,
  STREAM_CHUNK_SIZE,
  ZIP_METHOD_DEFLATE,
  ZIP_METHOD_STORE,
  sanitizeArchivePath,
} from './constants.js';
import { StreamingZip64Writer } from './zip64.js';

/**
 * Decide ZIP compression method (0 = Store, 8 = Deflate) for an ISO entry.
 * @param {{ name: string, size: number, isSymlink?: boolean }} entry
 * @param {'auto' | 'store' | 'deflate'} compressionMode
 * @returns {0 | 8}
 */
export function chooseCompressionMethod(entry, compressionMode) {
  if (entry.isSymlink || entry.size < 64) {
    return ZIP_METHOD_STORE;
  }
  if (compressionMode === COMPRESSION_MODES.STORE) {
    return ZIP_METHOD_STORE;
  }
  if (compressionMode === COMPRESSION_MODES.DEFLATE) {
    return ZIP_METHOD_DEFLATE;
  }
  // Smart Auto mode: skip Deflate for already-compressed formats
  const dot = entry.name.lastIndexOf('.');
  if (dot > 0) {
    const ext = entry.name.slice(dot + 1).toLowerCase();
    if (INCOMPRESSIBLE_EXTENSIONS.has(ext)) {
      return ZIP_METHOD_STORE;
    }
  }
  return ZIP_METHOD_DEFLATE;
}

/**
 * Convert an inspected ISO tree into a streamed ZIP64 archive.
 * Supports aborting, pause/resume gates, optional root folder wrapping, and partial selection.
 *
 * @param {{
 *   reader: { size: number, read: (offset: number, length: number) => Promise<Uint8Array> },
 *   entries: Array<any>,
 *   sink: {
 *     write: (chunk: Uint8Array) => Promise<void>,
 *     createDeflator: (onCompressedChunk: (chunk: Uint8Array) => Promise<void>) => any,
 *     crc32?: (data: Uint8Array, prev?: number) => number,
 *   },
 *   compressionMode?: 'auto' | 'store' | 'deflate',
 *   wrapInRootFolder?: string | null,
 *   selectedPaths?: Set<string> | null,
 *   preserveSymlinks?: boolean,
 *   chunkSize?: number,
 *   signal?: AbortSignal,
 *   waitIfPaused?: () => Promise<void>,
 *   onProgress?: (stats: any) => void,
 * }} opts
 */
export async function convertIsoEntriesToZip(opts) {
  const {
    reader,
    entries,
    sink,
    compressionMode = COMPRESSION_MODES.AUTO,
    wrapInRootFolder = null,
    selectedPaths = null,
    preserveSymlinks = true,
    chunkSize = STREAM_CHUNK_SIZE,
    signal,
    waitIfPaused,
    onProgress,
  } = opts;

  const checkAbort = () => {
    if (signal?.aborted) {
      const err = new Error('Conversion cancelled by user.');
      err.name = 'AbortError';
      err.code = 'ABORTED';
      throw err;
    }
  };

  const rootPrefix = wrapInRootFolder ? sanitizeArchivePath(wrapInRootFolder) : '';

  // Filter entries according to user selection and symlink preference
  const activeEntries = [];
  for (const entry of entries) {
    if (!preserveSymlinks && entry.isSymlink) continue;
    if (selectedPaths && !selectedPaths.has(entry.path)) continue;
    activeEntries.push(entry);
  }

  const totalInputBytes = activeEntries.reduce(
    (sum, e) => sum + (e.isDirectory ? 0 : e.size),
    0
  );

  const zipWriter = new StreamingZip64Writer(sink);
  const startTime = Date.now();
  let processedInputBytes = 0;
  let completedEntries = 0;
  let lastProgressEmit = 0;
  let storeCount = 0;
  let deflateCount = 0;

  const emitProgress = (currentPath, force = false) => {
    if (!onProgress) return;
    const now = Date.now();
    if (!force && now - lastProgressEmit < 100) return;
    lastProgressEmit = now;

    const elapsedSec = Math.max(0.001, (now - startTime) / 1000);
    const bytesPerSec = processedInputBytes / elapsedSec;
    const remainingBytes = Math.max(0, totalInputBytes - processedInputBytes);
    const etaSec = bytesPerSec > 0 ? remainingBytes / bytesPerSec : null;

    onProgress({
      processedInputBytes,
      totalInputBytes,
      bytesWritten: zipWriter.bytesWritten,
      completedEntries,
      totalEntries: activeEntries.length,
      currentPath,
      bytesPerSec,
      etaSec,
      elapsedSec,
    });
  };

  if (rootPrefix) {
    await zipWriter.addDirectory({ path: rootPrefix, mtime: new Date() });
  }

  emitProgress('', true);

  for (const entry of activeEntries) {
    checkAbort();
    if (waitIfPaused) await waitIfPaused();
    checkAbort();

    const targetPath = rootPrefix ? `${rootPrefix}/${entry.path}` : entry.path;

    if (entry.isDirectory) {
      await zipWriter.addDirectory({
        path: targetPath,
        mtime: entry.mtime,
        posixMode: entry.posixMode,
      });
      completedEntries++;
      emitProgress(entry.path);
      continue;
    }

    const method = chooseCompressionMethod(entry, compressionMode);
    if (method === ZIP_METHOD_STORE) storeCount++;
    else deflateCount++;

    await zipWriter.addStreamedFile(
      {
        path: targetPath,
        expectedSize: entry.size,
        method,
        mtime: entry.mtime,
        posixMode: entry.posixMode,
      },
      async (onChunk) => {
        if (entry.inlineData) {
          checkAbort();
          if (waitIfPaused) await waitIfPaused();
          await onChunk(entry.inlineData);
          processedInputBytes += entry.inlineData.length;
          emitProgress(entry.path);
          return;
        }

        if (entry.size === 0 || !entry.extents || entry.extents.length === 0) {
          return;
        }

        for (const ext of entry.extents) {
          let remaining = ext.length;
          let pos = ext.offset || 0;

          while (remaining > 0) {
            checkAbort();
            if (waitIfPaused) await waitIfPaused();
            checkAbort();

            const toRead = Math.min(chunkSize, remaining);
            let chunk;
            if (ext.sparse) {
              chunk = new Uint8Array(toRead); // zero-filled
            } else {
              chunk = await reader.read(pos, toRead);
              if (chunk.length === 0) break;
              pos += chunk.length;
            }
            await onChunk(chunk);
            remaining -= chunk.length;
            processedInputBytes += chunk.length;
            emitProgress(entry.path);
          }
        }
      }
    );

    completedEntries++;
    emitProgress(entry.path);
  }

  checkAbort();
  const summary = await zipWriter.finalize();
  const elapsedSec = Math.max(0.001, (Date.now() - startTime) / 1000);
  emitProgress('Finalized', true);

  return {
    ...summary,
    totalInputBytes,
    elapsedSec,
    averageBytesPerSec: totalInputBytes / elapsedSec,
    storeCount,
    deflateCount,
  };
}
