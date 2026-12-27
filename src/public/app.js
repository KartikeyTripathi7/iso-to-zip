import {
  BLOB_DOWNLOAD_LIMIT_BYTES,
  COMPRESSION_MODES,
  MAX_ISO_SIZE_BYTES,
  MAX_ISO_SIZE_LABEL,
  SERVER_MAX_UPLOAD_CHUNK_BYTES,
  ZIP32_MAX_ENTRIES,
  ZIP32_MAX_UINT32,
  formatBytes,
  validateIsoSize,
} from '/shared/constants.js';

const PAGE_SIZE = 200;

const state = {
  file: null,
  inspection: null,
  entriesByPath: new Map(),
  childrenByDir: new Map(),
  selectedPaths: new Set(),
  currentDir: '',
  searchQuery: '',
  visibleLimit: PAGE_SIZE,
  serverCapabilities: { available: false, maxUploadChunkBytes: SERVER_MAX_UPLOAD_CHUNK_BYTES },
  supportsDirectSave: typeof window.showSaveFilePicker === 'function',
  worker: null,
  activeServerJobId: null,
  converting: false,
  paused: false,
  cancelled: false,
  blobUrl: null,
};

const el = {
  errorBanner: document.getElementById('errorBanner'),
  errorTitle: document.getElementById('errorTitle'),
  errorMessage: document.getElementById('errorMessage'),
  dismissErrorBtn: document.getElementById('dismissErrorBtn'),
  engineStatusPill: document.getElementById('engineStatusPill'),
  engineStatusText: document.getElementById('engineStatusText'),
  themeToggle: document.getElementById('themeToggle'),

  dropzoneSection: document.getElementById('dropzoneSection'),
  dropzone: document.getElementById('dropzone'),
  fileInput: document.getElementById('fileInput'),
  browseBtn: document.getElementById('browseBtn'),

  workspaceSection: document.getElementById('workspaceSection'),
  isoFileName: document.getElementById('isoFileName'),
  volumeLabel: document.getElementById('volumeLabel'),
  filesystemLabel: document.getElementById('filesystemLabel'),
  zip64Badge: document.getElementById('zip64Badge'),
  fsSwitchWrap: document.getElementById('fsSwitchWrap'),
  fsSelect: document.getElementById('fsSelect'),
  changeFileBtn: document.getElementById('changeFileBtn'),

  isoSizeText: document.getElementById('isoSizeText'),
  quotaPercentText: document.getElementById('quotaPercentText'),
  quotaFill: document.getElementById('quotaFill'),

  metricFiles: document.getElementById('metricFiles'),
  metricFolders: document.getElementById('metricFolders'),
  metricExtractedSize: document.getElementById('metricExtractedSize'),
  metricLargestFile: document.getElementById('metricLargestFile'),
  metricSelectedSummary: document.getElementById('metricSelectedSummary'),

  selectAllBtn: document.getElementById('selectAllBtn'),
  deselectAllBtn: document.getElementById('deselectAllBtn'),
  breadcrumbs: document.getElementById('breadcrumbs'),
  treeSearchInput: document.getElementById('treeSearchInput'),
  folderCheckAll: document.getElementById('folderCheckAll'),
  treeTbody: document.getElementById('treeTbody'),
  treeEmptyState: document.getElementById('treeEmptyState'),
  explorerFooter: document.getElementById('explorerFooter'),
  explorerPaginationInfo: document.getElementById('explorerPaginationInfo'),
  loadMoreEntriesBtn: document.getElementById('loadMoreEntriesBtn'),

  convertForm: document.getElementById('convertForm'),
  outputFileName: document.getElementById('outputFileName'),
  compressionMode: document.getElementById('compressionMode'),
  compressionHint: document.getElementById('compressionHint'),
  deliveryMode: document.getElementById('deliveryMode'),
  deliveryHint: document.getElementById('deliveryHint'),
  wrapFolderCheck: document.getElementById('wrapFolderCheck'),
  wrapFolderNameWrap: document.getElementById('wrapFolderNameWrap'),
  wrapFolderName: document.getElementById('wrapFolderName'),
  preserveSymlinksCheck: document.getElementById('preserveSymlinksCheck'),
  convertBtn: document.getElementById('convertBtn'),

  progressPanel: document.getElementById('progressPanel'),
  progressPhase: document.getElementById('progressPhase'),
  progressPct: document.getElementById('progressPct'),
  progressBarFill: document.getElementById('progressBarFill'),
  teleInput: document.getElementById('teleInput'),
  teleOutput: document.getElementById('teleOutput'),
  teleSpeed: document.getElementById('teleSpeed'),
  teleEta: document.getElementById('teleEta'),
  teleCurrentFile: document.getElementById('teleCurrentFile'),
  pauseResumeBtn: document.getElementById('pauseResumeBtn'),
  cancelBtn: document.getElementById('cancelBtn'),

  completePanel: document.getElementById('completePanel'),
  completeMessage: document.getElementById('completeMessage'),
  doneEntries: document.getElementById('doneEntries'),
  doneZipSize: document.getElementById('doneZipSize'),
  doneElapsed: document.getElementById('doneElapsed'),
  doneSpeed: document.getElementById('doneSpeed'),
  manualDownloadLink: document.getElementById('manualDownloadLink'),
  convertAgainBtn: document.getElementById('convertAgainBtn'),
};

function showError(title, message) {
  el.errorTitle.textContent = title;
  el.errorMessage.textContent = message;
  el.errorBanner.classList.remove('hidden');
}

function hideError() {
  el.errorBanner.classList.add('hidden');
}

function formatDuration(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '—';
  const rounded = Math.ceil(sec);
  if (rounded < 60) return `${rounded}s`;
  const mins = Math.floor(rounded / 60);
  const secs = rounded % 60;
  if (mins < 60) return `${mins}m ${String(secs).padStart(2, '0')}s`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h ${remMins}m`;
}

function formatDate(isoStr) {
  if (!isoStr) return '—';
  const d = new Date(isoStr);
  if (!Number.isFinite(d.getTime())) return '—';
  return d.toISOString().slice(0, 16).replace('T', ' ');
}

function resetBlobUrl() {
  if (state.blobUrl) {
    URL.revokeObjectURL(state.blobUrl);
    state.blobUrl = null;
  }
}

async function cleanupActiveServerJob() {
  if (!state.activeServerJobId) return;
  const id = state.activeServerJobId;
  state.activeServerJobId = null;
  await fetch(`/api/jobs/${id}`, { method: 'DELETE', keepalive: true }).catch(() => {});
}

function ensureWorker() {
  if (state.worker) return state.worker;
  const worker = new Worker('/worker.js', { type: 'module' });
  state.worker = worker;
  return worker;
}

async function checkServerHealth() {
  try {
    const res = await fetch('/api/health', { cache: 'no-store' });
    if (res.ok) {
      const data = await res.json();
      state.serverCapabilities = {
        available: Boolean(data.serverStreaming),
        maxUploadChunkBytes: data.maxUploadChunkBytes || SERVER_MAX_UPLOAD_CHUNK_BYTES,
      };
    }
  } catch {
    state.serverCapabilities.available = false;
  }

  const parts = [];
  if (state.supportsDirectSave) parts.push('Direct Disk Stream');
  if (state.serverCapabilities.available) parts.push('Server Pipeline');
  if (parts.length === 0) parts.push('Blob Download (≤1.5 GB)');

  el.engineStatusPill.classList.add('ok');
  el.engineStatusText.textContent = parts.join(' + ');
}

function inspectFileInWorker(file, filesystemPreference = 'auto') {
  return new Promise((resolve, reject) => {
    const worker = ensureWorker();
    const requestId = `${Date.now()}-${Math.random()}`;
    const onMessage = (event) => {
      const msg = event.data;
      if (!msg || msg.requestId !== requestId) return;
      if (msg.type === 'inspected') {
        worker.removeEventListener('message', onMessage);
        resolve(msg.result);
      } else if (msg.type === 'inspect-error') {
        worker.removeEventListener('message', onMessage);
        const err = new Error(msg.error);
        err.code = msg.code;
        reject(err);
      }
    };
    worker.addEventListener('message', onMessage);
    worker.postMessage({ type: 'inspect', requestId, file, filesystemPreference });
  });
}

function buildDirectoryIndex(entries) {
  state.entriesByPath.clear();
  state.childrenByDir.clear();
  state.childrenByDir.set('', []);

  for (const entry of entries) {
    state.entriesByPath.set(entry.path, entry);
    const slash = entry.path.lastIndexOf('/');
    const parent = slash >= 0 ? entry.path.slice(0, slash) : '';
    if (!state.childrenByDir.has(parent)) {
      state.childrenByDir.set(parent, []);
    }
    state.childrenByDir.get(parent).push(entry);
    if (entry.isDirectory && !state.childrenByDir.has(entry.path)) {
      state.childrenByDir.set(entry.path, []);
    }
  }

  // Sort each folder: directories first, then alphabetical
  for (const list of state.childrenByDir.values()) {
    list.sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    });
  }
}

function selectAllEntries() {
  state.selectedPaths.clear();
  if (!state.inspection) return;
  for (const entry of state.inspection.entries) {
    state.selectedPaths.add(entry.path);
  }
  updateSelectionSummary();
  renderTree();
}

function deselectAllEntries() {
  state.selectedPaths.clear();
  updateSelectionSummary();
  renderTree();
}

function toggleEntrySelection(entry, checked) {
  const apply = (path, val) => {
    if (val) state.selectedPaths.add(path);
    else state.selectedPaths.delete(path);
  };
  apply(entry.path, checked);

  if (entry.isDirectory) {
    const prefix = entry.path + '/';
    for (const item of state.inspection.entries) {
      if (item.path.startsWith(prefix)) {
        apply(item.path, checked);
      }
    }
  } else if (checked) {
    // Ensure parent directories are selected when a child is checked
    const parts = entry.path.split('/');
    for (let i = 1; i < parts.length; i++) {
      state.selectedPaths.add(parts.slice(0, i).join('/'));
    }
  }
  updateSelectionSummary();
  renderTree();
}

function updateSelectionSummary() {
  if (!state.inspection) return;
  let files = 0;
  let bytes = 0;
  let maxFile = 0;
  let totalEntries = 0;

  for (const entry of state.inspection.entries) {
    if (!state.selectedPaths.has(entry.path)) continue;
    totalEntries++;
    if (!entry.isDirectory) {
      files++;
      bytes += entry.size;
      if (entry.size > maxFile) maxFile = entry.size;
    }
  }

  el.metricSelectedSummary.textContent = `${files.toLocaleString()} files (${formatBytes(bytes)})`;
  const needsZip64 =
    totalEntries >= ZIP32_MAX_ENTRIES ||
    bytes >= ZIP32_MAX_UINT32 ||
    maxFile >= ZIP32_MAX_UINT32;
  el.zip64Badge.classList.toggle('hidden', !needsZip64);

  el.convertBtn.disabled = totalEntries === 0 || state.converting;
  populateDeliveryOptions(bytes);
}

function populateDeliveryOptions(selectedBytes) {
  const prev = el.deliveryMode.value;
  el.deliveryMode.innerHTML = '';

  const opts = [];
  if (state.supportsDirectSave) {
    opts.push({
      value: 'direct',
      label: 'Direct-to-Disk Stream (Up to 100 GB — Recommended)',
    });
  }
  if (selectedBytes <= BLOB_DOWNLOAD_LIMIT_BYTES) {
    opts.push({
      value: 'blob',
      label: 'Quick Browser Download (In-Memory ≤ 1.5 GB)',
    });
  }
  if (state.serverCapabilities.available) {
    opts.push({
      value: 'server',
      label: 'Server Streaming Pipeline (All Browsers, Up to 100 GB)',
    });
  }
  if (opts.length === 0) {
    opts.push({
      value: 'unsupported',
      label: 'Requires Chrome/Edge (Direct Stream) or Node Server for > 1.5 GB',
    });
  }

  for (const o of opts) {
    const optEl = document.createElement('option');
    optEl.value = o.value;
    optEl.textContent = o.label;
    el.deliveryMode.appendChild(optEl);
  }

  if (prev && opts.some((o) => o.value === prev)) {
    el.deliveryMode.value = prev;
  } else if (state.supportsDirectSave) {
    el.deliveryMode.value = 'direct';
  } else if (selectedBytes <= BLOB_DOWNLOAD_LIMIT_BYTES) {
    el.deliveryMode.value = 'blob';
  } else if (state.serverCapabilities.available) {
    el.deliveryMode.value = 'server';
  }

  updateDeliveryHint();
}

function updateDeliveryHint() {
  const mode = el.deliveryMode.value;
  if (mode === 'direct') {
    el.deliveryHint.textContent =
      'Streams directly from your .iso to the destination .zip on disk via File System Access API. Zero upload and constant ~32 MB RAM.';
    el.convertBtn.disabled = state.selectedPaths.size === 0 || state.converting;
  } else if (mode === 'blob') {
    el.deliveryHint.textContent =
      'Builds the ZIP64 archive in worker memory and triggers an immediate browser download (best for outputs ≤ 1.5 GB).';
    el.convertBtn.disabled = state.selectedPaths.size === 0 || state.converting;
  } else if (mode === 'server') {
    el.deliveryHint.textContent =
      'Uploads in 32 MiB chunks to the local Node.js server (max 100 GB) and streams ZIP64 straight to your browser Download Manager.';
    el.convertBtn.disabled = state.selectedPaths.size === 0 || state.converting;
  } else {
    el.deliveryHint.textContent =
      'Your browser does not expose showSaveFilePicker for > 1.5 GB outputs and no Node streaming server was detected. Open in Chrome/Edge or start with `npm start`.';
    el.convertBtn.disabled = true;
  }
}

function updateCompressionHint() {
  const mode = el.compressionMode.value;
  if (mode === COMPRESSION_MODES.STORE) {
    el.compressionHint.textContent =
      'Writes uncompressed entries at maximum disk speed. Strongly recommended for 20–100 GB ISOs with already-compressed packages.';
  } else if (mode === COMPRESSION_MODES.DEFLATE) {
    el.compressionHint.textContent =
      'Applies raw Deflate compression to every file. Produces the smallest .zip at lower throughput.';
  } else {
    el.compressionHint.textContent =
      'Compresses documents, executables, and configs while storing pre-compressed archives/media at raw disk speed.';
  }
}

function renderBreadcrumbs() {
  el.breadcrumbs.innerHTML = '';
  const rootBtn = document.createElement('button');
  rootBtn.type = 'button';
  rootBtn.className = `crumb-btn ${state.currentDir === '' && !state.searchQuery ? 'active' : ''}`;
  rootBtn.textContent = 'Root';
  rootBtn.addEventListener('click', () => {
    state.currentDir = '';
    state.searchQuery = '';
    el.treeSearchInput.value = '';
    state.visibleLimit = PAGE_SIZE;
    renderTree();
  });
  el.breadcrumbs.appendChild(rootBtn);

  if (state.searchQuery) {
    const span = document.createElement('span');
    span.textContent = ` / Search: "${state.searchQuery}"`;
    el.breadcrumbs.appendChild(span);
    return;
  }

  if (!state.currentDir) return;
  const parts = state.currentDir.split('/');
  let acc = '';
  for (let i = 0; i < parts.length; i++) {
    acc = acc ? `${acc}/${parts[i]}` : parts[i];
    const targetPath = acc;
    const sep = document.createElement('span');
    sep.textContent = '/';
    el.breadcrumbs.appendChild(sep);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `crumb-btn ${i === parts.length - 1 ? 'active' : ''}`;
    btn.textContent = parts[i];
    btn.addEventListener('click', () => {
      state.currentDir = targetPath;
      state.visibleLimit = PAGE_SIZE;
      renderTree();
    });
    el.breadcrumbs.appendChild(btn);
  }
}

function renderTree() {
  renderBreadcrumbs();
  el.treeTbody.innerHTML = '';

  let list = [];
  if (state.searchQuery) {
    const q = state.searchQuery.toLowerCase();
    for (const entry of state.inspection.entries) {
      if (entry.path.toLowerCase().includes(q)) {
        list.push(entry);
      }
    }
  } else {
    list = state.childrenByDir.get(state.currentDir) || [];
  }

  const totalMatches = list.length;
  const visible = list.slice(0, state.visibleLimit);

  if (totalMatches === 0) {
    el.treeEmptyState.classList.remove('hidden');
    el.explorerFooter.classList.add('hidden');
    el.folderCheckAll.checked = false;
    return;
  }

  el.treeEmptyState.classList.add('hidden');

  let allVisibleChecked = true;
  const frag = document.createDocumentFragment();

  for (const entry of visible) {
    const checked = state.selectedPaths.has(entry.path);
    if (!checked) allVisibleChecked = false;

    const tr = document.createElement('tr');

    const tdCheck = document.createElement('td');
    tdCheck.className = 'col-check';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = checked;
    cb.addEventListener('change', () => toggleEntrySelection(entry, cb.checked));
    tdCheck.appendChild(cb);
    tr.appendChild(tdCheck);

    const tdName = document.createElement('td');
    const displayName = state.searchQuery ? entry.path : entry.name;
    if (entry.isDirectory) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'entry-name-btn is-dir';
      btn.textContent = `📁 ${displayName}/`;
      btn.addEventListener('click', () => {
        state.currentDir = entry.path;
        state.searchQuery = '';
        el.treeSearchInput.value = '';
        state.visibleLimit = PAGE_SIZE;
        renderTree();
      });
      tdName.appendChild(btn);
    } else {
      const wrap = document.createElement('span');
      wrap.className = 'entry-name-static';
      wrap.textContent = `${entry.isSymlink ? '🔗' : '📄'} ${displayName}`;
      if (entry.isSymlink) {
        const tag = document.createElement('span');
        tag.className = 'entry-tag';
        tag.textContent = 'SYMLINK';
        wrap.appendChild(tag);
      } else if (entry.size >= ZIP32_MAX_UINT32) {
        const tag = document.createElement('span');
        tag.className = 'entry-tag';
        tag.textContent = '>4GB';
        wrap.appendChild(tag);
      }
      tdName.appendChild(wrap);
    }
    tr.appendChild(tdName);

    const tdSize = document.createElement('td');
    tdSize.className = 'col-size mono';
    tdSize.textContent = entry.isDirectory ? '—' : formatBytes(entry.size);
    tr.appendChild(tdSize);

    const tdDate = document.createElement('td');
    tdDate.className = 'col-date mono';
    tdDate.textContent = formatDate(entry.mtime);
    tr.appendChild(tdDate);

    frag.appendChild(tr);
  }

  el.treeTbody.appendChild(frag);
  el.folderCheckAll.checked = allVisibleChecked;

  if (totalMatches > visible.length || totalMatches > PAGE_SIZE) {
    el.explorerFooter.classList.remove('hidden');
    el.explorerPaginationInfo.textContent = `Showing ${visible.length.toLocaleString()} of ${totalMatches.toLocaleString()} items`;
    el.loadMoreEntriesBtn.classList.toggle('hidden', visible.length >= totalMatches);
  } else {
    el.explorerFooter.classList.add('hidden');
  }
}

function applyInspection(file, inspection) {
  state.file = file;
  state.inspection = inspection;
  state.currentDir = '';
  state.searchQuery = '';
  el.treeSearchInput.value = '';
  state.visibleLimit = PAGE_SIZE;

  buildDirectoryIndex(inspection.entries);
  state.selectedPaths.clear();
  for (const e of inspection.entries) {
    state.selectedPaths.add(e.path);
  }

  el.isoFileName.textContent = file.name;
  el.volumeLabel.textContent = inspection.volumeLabel || 'ISO_IMAGE';
  el.filesystemLabel.textContent = inspection.filesystem;

  const baseName = file.name.replace(/\.iso$/i, '') || 'archive';
  el.outputFileName.value = `${baseName}.zip`;
  el.wrapFolderName.value = baseName;

  const pctQuota = Math.min(100, (file.size / MAX_ISO_SIZE_BYTES) * 100);
  el.isoSizeText.textContent = formatBytes(file.size);
  el.quotaPercentText.textContent = `${pctQuota.toFixed(2)}% of ${MAX_ISO_SIZE_LABEL} max`;
  el.quotaFill.style.width = `${Math.max(1, pctQuota)}%`;

  el.metricFiles.textContent = inspection.fileCount.toLocaleString();
  el.metricFolders.textContent = inspection.folderCount.toLocaleString();
  el.metricExtractedSize.textContent = formatBytes(inspection.totalUncompressedBytes);
  el.metricLargestFile.textContent = formatBytes(inspection.largestFileBytes);

  // Filesystem switcher if image has multiple views (e.g., UDF + ISO 9660)
  if (inspection.availableViews.length > 1) {
    el.fsSwitchWrap.classList.remove('hidden');
    el.fsSelect.innerHTML = '';
    for (const v of inspection.availableViews) {
      const opt = document.createElement('option');
      opt.value = v.id;
      opt.textContent = v.label;
      el.fsSelect.appendChild(opt);
    }
    el.fsSelect.value = inspection.activeView;
  } else {
    el.fsSwitchWrap.classList.add('hidden');
  }

  el.progressPanel.classList.add('hidden');
  el.completePanel.classList.add('hidden');
  el.convertForm.classList.remove('hidden');

  el.dropzoneSection.classList.add('hidden');
  el.workspaceSection.classList.remove('hidden');

  updateSelectionSummary();
  renderTree();
}

async function handleSelectedFile(file) {
  hideError();
  resetBlobUrl();
  await cleanupActiveServerJob();

  if (!file) return;
  const check = validateIsoSize(file.size);
  if (!check.ok) {
    showError(
      check.code === 'FILE_TOO_LARGE'
        ? `File exceeds ${MAX_ISO_SIZE_LABEL} maximum limit`
        : 'Invalid ISO file size',
      check.message
    );
    return;
  }

  try {
    const inspected = await inspectFileInWorker(file, 'auto');
    applyInspection(file, inspected);
  } catch (err) {
    showError('Could not read ISO filesystem', err.message || 'Unknown ISO parsing error.');
  }
}

function setConvertingUi(active) {
  state.converting = active;
  el.convertBtn.disabled = active;
  el.changeFileBtn.disabled = active;
  el.fsSelect.disabled = active;
  el.compressionMode.disabled = active;
  el.deliveryMode.disabled = active;
  el.outputFileName.disabled = active;
}

function updateProgressUi(stats, phaseLabel) {
  if (phaseLabel) el.progressPhase.textContent = phaseLabel;
  const total = Math.max(1, stats.totalInputBytes || 1);
  const pct = stats.totalInputBytes === 0 ? 100 : Math.min(100, (stats.processedInputBytes / total) * 100);
  el.progressPct.textContent = `${pct.toFixed(1)}%`;
  el.progressBarFill.style.width = `${pct}%`;
  el.teleInput.textContent = `${formatBytes(stats.processedInputBytes)} / ${formatBytes(stats.totalInputBytes)}`;
  el.teleOutput.textContent = formatBytes(stats.bytesWritten);
  el.teleSpeed.textContent = `${formatBytes(stats.bytesPerSec)}/s`;
  el.teleEta.textContent = formatDuration(stats.etaSec);
  el.teleCurrentFile.textContent = stats.currentPath || 'Finalizing archive…';
}

async function runClientConversion(deliveryMode, outName) {
  let fileHandle = null;
  if (deliveryMode === 'direct') {
    try {
      fileHandle = await window.showSaveFilePicker({
        suggestedName: outName,
        types: [{ description: 'ZIP Archive', accept: { 'application/zip': ['.zip'] } }],
      });
    } catch (err) {
      if (err?.name === 'AbortError') return;
      throw err;
    }
  }

  setConvertingUi(true);
  state.paused = false;
  state.cancelled = false;
  el.pauseResumeBtn.classList.remove('hidden');
  el.pauseResumeBtn.textContent = 'Pause';
  el.progressPanel.classList.remove('hidden');
  el.completePanel.classList.add('hidden');
  updateProgressUi(
    {
      processedInputBytes: 0,
      totalInputBytes: state.inspection.totalUncompressedBytes,
      bytesWritten: 0,
      bytesPerSec: 0,
      etaSec: null,
      currentPath: 'Initializing ZIP64 stream…',
    },
    deliveryMode === 'direct' ? 'Streaming directly to disk…' : 'Building ZIP64 archive…'
  );

  const worker = ensureWorker();

  await new Promise((resolve, reject) => {
    const onMessage = (event) => {
      const msg = event.data;
      if (!msg) return;
      if (msg.type === 'progress') {
        if (!state.paused) {
          updateProgressUi(
            msg.stats,
            deliveryMode === 'direct' ? 'Streaming directly to disk…' : 'Building ZIP64 archive…'
          );
        }
      } else if (msg.type === 'state') {
        el.progressPhase.textContent = msg.state === 'paused' ? 'Paused' : 'Streaming directly to disk…';
      } else if (msg.type === 'complete') {
        worker.removeEventListener('message', onMessage);
        el.progressPanel.classList.add('hidden');
        el.completePanel.classList.remove('hidden');
        el.doneEntries.textContent = msg.summary.totalEntries.toLocaleString();
        el.doneZipSize.textContent = formatBytes(msg.summary.totalBytesWritten);
        el.doneElapsed.textContent = formatDuration(msg.summary.elapsedSec);
        el.doneSpeed.textContent = `${formatBytes(msg.summary.averageBytesPerSec)}/s`;

        if (deliveryMode === 'blob' && msg.blob) {
          resetBlobUrl();
          state.blobUrl = URL.createObjectURL(msg.blob);
          el.manualDownloadLink.href = state.blobUrl;
          el.manualDownloadLink.download = outName;
          el.manualDownloadLink.classList.remove('hidden');
          el.manualDownloadLink.click();
          el.completeMessage.textContent = `Download triggered for "${outName}". (${msg.summary.isZip64 ? 'ZIP64 format' : 'Standard ZIP'})`;
        } else {
          el.manualDownloadLink.classList.add('hidden');
          el.completeMessage.textContent = `Saved directly to disk as "${outName}". (${msg.summary.isZip64 ? 'ZIP64 format' : 'Standard ZIP'})`;
        }
        resolve();
      } else if (msg.type === 'cancelled') {
        worker.removeEventListener('message', onMessage);
        el.progressPanel.classList.add('hidden');
        resolve();
      } else if (msg.type === 'error') {
        worker.removeEventListener('message', onMessage);
        el.progressPanel.classList.add('hidden');
        reject(new Error(msg.error));
      }
    };

    worker.addEventListener('message', onMessage);
    worker.postMessage({
      type: 'convert',
      file: state.file,
      deliveryMode,
      fileHandle,
      compressionMode: el.compressionMode.value,
      wrapInRootFolder: el.wrapFolderCheck.checked ? el.wrapFolderName.value.trim() : null,
      selectedPaths: Array.from(state.selectedPaths),
      preserveSymlinks: el.preserveSymlinksCheck.checked,
      filesystemPreference: el.fsSelect.value || state.inspection.activeView,
    });
  });
}

async function runServerConversion(outName) {
  setConvertingUi(true);
  state.cancelled = false;
  el.pauseResumeBtn.classList.add('hidden');
  el.progressPanel.classList.remove('hidden');
  el.completePanel.classList.add('hidden');

  const file = state.file;
  const startTime = Date.now();

  const createRes = await fetch('/api/jobs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fileName: file.name, fileSize: file.size }),
  });
  const createData = await createRes.json();
  if (!createRes.ok) {
    throw new Error(createData.error || 'Failed to create server conversion job.');
  }

  const jobId = createData.jobId;
  state.activeServerJobId = jobId;
  const chunkSize = createData.maxChunkBytes || SERVER_MAX_UPLOAD_CHUNK_BYTES;

  let offset = 0;
  while (offset < file.size) {
    if (state.cancelled) {
      await cleanupActiveServerJob();
      el.progressPanel.classList.add('hidden');
      return;
    }

    const slice = file.slice(offset, Math.min(file.size, offset + chunkSize));
    const putRes = await fetch(`/api/jobs/${jobId}/chunk?offset=${offset}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: slice,
    });
    if (!putRes.ok) {
      const errData = await putRes.json().catch(() => ({}));
      throw new Error(errData.error || 'Chunk upload failed.');
    }

    offset += slice.size;
    const elapsedSec = Math.max(0.001, (Date.now() - startTime) / 1000);
    const speed = offset / elapsedSec;
    updateProgressUi(
      {
        processedInputBytes: offset,
        totalInputBytes: file.size,
        bytesWritten: 0,
        bytesPerSec: speed,
        etaSec: speed > 0 ? (file.size - offset) / speed : null,
        currentPath: `Uploading ISO chunks to server (${formatBytes(offset)} / ${formatBytes(file.size)})`,
      },
      'Uploading to server pipeline…'
    );
  }

  const prepRes = await fetch(`/api/jobs/${jobId}/prepare`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      outputName: outName,
      compressionMode: el.compressionMode.value,
      wrapInRootFolder: el.wrapFolderCheck.checked ? el.wrapFolderName.value.trim() : null,
      selectedPaths: Array.from(state.selectedPaths),
      preserveSymlinks: el.preserveSymlinksCheck.checked,
      filesystemPreference: el.fsSelect.value || state.inspection.activeView,
    }),
  });
  if (!prepRes.ok) {
    const errData = await prepRes.json().catch(() => ({}));
    throw new Error(errData.error || 'Failed to prepare server download.');
  }

  const downloadUrl = `/api/jobs/${jobId}/download`;
  el.progressPanel.classList.add('hidden');
  el.completePanel.classList.remove('hidden');
  el.doneEntries.textContent = state.selectedPaths.size.toLocaleString();
  el.doneZipSize.textContent = 'Streaming';
  el.doneElapsed.textContent = formatDuration((Date.now() - startTime) / 1000);
  el.doneSpeed.textContent = 'Live HTTP';
  el.manualDownloadLink.href = downloadUrl;
  el.manualDownloadLink.download = outName;
  el.manualDownloadLink.classList.remove('hidden');
  el.completeMessage.textContent =
    `Server ZIP64 stream started for "${outName}". Check your browser downloads bar.`;

  const a = document.createElement('a');
  a.href = downloadUrl;
  a.download = outName;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function initEvents() {
  el.themeToggle.addEventListener('click', () => {
    const root = document.documentElement;
    root.setAttribute('data-theme', root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark');
  });

  el.dismissErrorBtn.addEventListener('click', hideError);

  el.browseBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    el.fileInput.click();
  });

  el.dropzone.addEventListener('click', () => el.fileInput.click());
  el.dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      el.fileInput.click();
    }
  });

  el.dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    el.dropzone.classList.add('dragover');
  });
  el.dropzone.addEventListener('dragleave', () => {
    el.dropzone.classList.remove('dragover');
  });
  el.dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    el.dropzone.classList.remove('dragover');
    const file = e.dataTransfer?.files?.[0];
    if (file) void handleSelectedFile(file);
  });

  el.fileInput.addEventListener('change', () => {
    const file = el.fileInput.files?.[0];
    el.fileInput.value = '';
    if (file) void handleSelectedFile(file);
  });

  el.changeFileBtn.addEventListener('click', async () => {
    hideError();
    resetBlobUrl();
    await cleanupActiveServerJob();
    state.file = null;
    state.inspection = null;
    el.workspaceSection.classList.add('hidden');
    el.dropzoneSection.classList.remove('hidden');
  });

  el.convertAgainBtn.addEventListener('click', () => {
    el.completePanel.classList.add('hidden');
    el.changeFileBtn.click();
  });

  el.fsSelect.addEventListener('change', async () => {
    if (!state.file) return;
    try {
      const inspected = await inspectFileInWorker(state.file, el.fsSelect.value);
      applyInspection(state.file, inspected);
    } catch (err) {
      showError('Failed to switch filesystem view', err.message);
    }
  });

  el.selectAllBtn.addEventListener('click', selectAllEntries);
  el.deselectAllBtn.addEventListener('click', deselectAllEntries);

  el.folderCheckAll.addEventListener('change', () => {
    const checked = el.folderCheckAll.checked;
    const list = state.searchQuery
      ? state.inspection.entries.filter((e) => e.path.toLowerCase().includes(state.searchQuery.toLowerCase()))
      : state.childrenByDir.get(state.currentDir) || [];

    for (const entry of list.slice(0, state.visibleLimit)) {
      if (checked) state.selectedPaths.add(entry.path);
      else state.selectedPaths.delete(entry.path);
      if (entry.isDirectory) {
        const prefix = entry.path + '/';
        for (const item of state.inspection.entries) {
          if (item.path.startsWith(prefix)) {
            if (checked) state.selectedPaths.add(item.path);
            else state.selectedPaths.delete(item.path);
          }
        }
      }
    }
    updateSelectionSummary();
    renderTree();
  });

  el.treeSearchInput.addEventListener('input', () => {
    state.searchQuery = el.treeSearchInput.value.trim();
    state.visibleLimit = PAGE_SIZE;
    renderTree();
  });

  el.loadMoreEntriesBtn.addEventListener('click', () => {
    state.visibleLimit += PAGE_SIZE;
    renderTree();
  });

  el.compressionMode.addEventListener('change', updateCompressionHint);
  el.deliveryMode.addEventListener('change', updateDeliveryHint);

  el.wrapFolderCheck.addEventListener('change', () => {
    el.wrapFolderNameWrap.classList.toggle('hidden', !el.wrapFolderCheck.checked);
  });

  el.pauseResumeBtn.addEventListener('click', () => {
    if (!state.worker || !state.converting) return;
    state.paused = !state.paused;
    if (state.paused) {
      state.worker.postMessage({ type: 'pause' });
      el.pauseResumeBtn.textContent = 'Resume';
    } else {
      state.worker.postMessage({ type: 'resume' });
      el.pauseResumeBtn.textContent = 'Pause';
    }
  });

  el.cancelBtn.addEventListener('click', () => {
    state.cancelled = true;
    state.paused = false;
    if (state.worker) state.worker.postMessage({ type: 'cancel' });
  });

  el.convertForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    hideError();
    if (!state.file || !state.inspection || state.converting) return;

    const rawOut = el.outputFileName.value.trim() || 'archive.zip';
    const outName = rawOut.toLowerCase().endsWith('.zip') ? rawOut : `${rawOut}.zip`;
    const deliveryMode = el.deliveryMode.value;

    try {
      if (deliveryMode === 'server') {
        await runServerConversion(outName);
      } else if (deliveryMode === 'direct' || deliveryMode === 'blob') {
        await runClientConversion(deliveryMode, outName);
      } else {
        showError('Output engine unavailable', 'Please open this app in Chrome/Edge or run the Node.js server.');
      }
    } catch (err) {
      showError('Conversion failed', err.message || 'An unexpected error occurred during ZIP creation.');
      el.progressPanel.classList.add('hidden');
    } finally {
      setConvertingUi(false);
    }
  });

  window.addEventListener('beforeunload', () => {
    if (state.activeServerJobId) {
      fetch(`/api/jobs/${state.activeServerJobId}`, { method: 'DELETE', keepalive: true }).catch(() => {});
    }
  });
}

initEvents();
updateCompressionHint();
void checkServerHealth();
