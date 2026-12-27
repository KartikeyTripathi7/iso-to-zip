/**
 * Shared constants for the ISO-to-ZIP64 converter.
 */

/** Maximum supported input ISO size: 100 GiB (107,374,182,400 bytes). */
export const MAX_ISO_SIZE_BYTES = 100 * 1024 * 1024 * 1024;
export const MAX_ISO_SIZE_LABEL = '100 GB';

/** Minimum viable ISO image size (16 system sectors + 1 volume descriptor). */
export const MIN_ISO_SIZE_BYTES = 17 * 2048;

/** Safe threshold for client-side in-memory Blob fallback downloads (1.5 GiB). */
export const BLOB_DOWNLOAD_LIMIT_BYTES = Math.floor(1.5 * 1024 * 1024 * 1024);

/** ZIP64 32-bit threshold markers. */
export const ZIP32_MAX_UINT32 = 0xffffffff;
export const ZIP32_MAX_ENTRIES = 0xffff;

/**
 * Threshold above which a streaming entry with unknown compressed length
 * reserves a 64-bit Data Descriptor (accounts for slight Deflate expansion).
 */
export const STREAM_ZIP64_SIZE_THRESHOLD = 0xfe000000;

/** Default streaming chunk size (4 MiB) for reading/writing large ISOs. */
export const STREAM_CHUNK_SIZE = 4 * 1024 * 1024;

/** Maximum server upload chunk size (32 MiB) per PUT request. */
export const SERVER_MAX_UPLOAD_CHUNK_BYTES = 32 * 1024 * 1024;

/** Compression modes offered in the UI and engine. */
export const COMPRESSION_MODES = Object.freeze({
  AUTO: 'auto',
  STORE: 'store',
  DEFLATE: 'deflate',
});

/** Compression methods in the ZIP header spec. */
export const ZIP_METHOD_STORE = 0;
export const ZIP_METHOD_DEFLATE = 8;

/** File extensions that are already compressed or high-entropy media. */
export const INCOMPRESSIBLE_EXTENSIONS = new Set([
  'zip', '7z', 'rar', 'gz', 'tgz', 'bz2', 'tbz2', 'xz', 'txz', 'zst', 'lz4', 'lzma',
  'cab', 'wim', 'esd', 'swm', 'deb', 'rpm', 'apk', 'jar', 'war', 'ear', 'dmg', 'pkg',
  'squashfs', 'appimage', 'iso', 'img', 'vmdk', 'qcow2',
  'mp4', 'm4v', 'mkv', 'webm', 'mov', 'avi', 'ts', 'm2ts',
  'mp3', 'aac', 'ogg', 'opus', 'flac', 'm4a',
  'jpg', 'jpeg', 'png', 'webp', 'avif', 'heic', 'heif', 'gif',
  'woff', 'woff2', 'pdf',
]);

/**
 * Format a byte count into a concise human-readable string (base-1024 units).
 * @param {number} bytes
 * @param {number} [decimals=2]
 * @returns {string}
 */
export function formatBytes(bytes, decimals = 2) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const idx = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  if (idx === 0) return `${bytes} B`;
  const val = bytes / (1024 ** idx);
  return `${val.toFixed(decimals)} ${units[idx]}`;
}

/**
 * Validate whether a file size complies with the 100 GB limit and minimum ISO size.
 * @param {number} sizeBytes
 * @returns {{ ok: boolean, code?: string, message?: string }}
 */
export function validateIsoSize(sizeBytes) {
  if (typeof sizeBytes !== 'number' || !Number.isFinite(sizeBytes) || sizeBytes < 0) {
    return { ok: false, code: 'INVALID_SIZE', message: 'Invalid file size.' };
  }
  if (sizeBytes > MAX_ISO_SIZE_BYTES) {
    return {
      ok: false,
      code: 'FILE_TOO_LARGE',
      message: `File size (${formatBytes(sizeBytes)}) exceeds the maximum limit of ${MAX_ISO_SIZE_LABEL} (${MAX_ISO_SIZE_BYTES.toLocaleString()} bytes).`,
    };
  }
  if (sizeBytes < MIN_ISO_SIZE_BYTES) {
    return {
      ok: false,
      code: 'FILE_TOO_SMALL',
      message: `File is too small (${formatBytes(sizeBytes)}) to be a valid ISO image (minimum ${formatBytes(MIN_ISO_SIZE_BYTES)}).`,
    };
  }
  return { ok: true };
}

/**
 * Sanitize and normalize an entry path inside an ISO so it cannot escape or break ZIP archives.
 * @param {string} rawPath
 * @returns {string}
 */
export function sanitizeArchivePath(rawPath) {
  const parts = String(rawPath || '')
    .replace(/\\/g, '/')
    .split('/');
  const safe = [];
  for (const part of parts) {
    if (!part || part === '.' || part === '..') continue;
    // Strip control characters (0x00-0x1F)
    const cleaned = part.replace(/[\x00-\x1f]/g, '_');
    if (cleaned) safe.push(cleaned);
  }
  return safe.join('/');
}
