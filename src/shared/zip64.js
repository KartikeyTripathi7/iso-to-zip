import {
  ZIP32_MAX_ENTRIES,
  ZIP32_MAX_UINT32,
  STREAM_ZIP64_SIZE_THRESHOLD,
  ZIP_METHOD_STORE,
  ZIP_METHOD_DEFLATE,
} from './constants.js';
import { crc32 as fallbackCrc32 } from './crc32.js';

const UTF8_ENCODER = new TextEncoder();

/**
 * Convert a JS Date into MS-DOS time and date 16-bit integers.
 * @param {Date} date
 * @returns {{ dosTime: number, dosDate: number }}
 */
export function dateToDos(date) {
  const d = date instanceof Date && Number.isFinite(date.getTime()) ? date : new Date();
  let year = d.getUTCFullYear();
  if (year < 1980) year = 1980;
  if (year > 2107) year = 2107;
  const month = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const hours = d.getUTCHours();
  const minutes = d.getUTCMinutes();
  const seconds = d.getUTCSeconds();

  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | ((seconds >> 1) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

/**
 * Build a ZIP64 Extra Field (`0x0001`) with only the requested 64-bit fields in APPNOTE order.
 * @param {{ uncompressedSize?: number, compressedSize?: number, localHeaderOffset?: number }} fields
 * @returns {Uint8Array}
 */
function buildZip64ExtraField(fields) {
  const values = [];
  if (fields.uncompressedSize !== undefined) values.push(BigInt(fields.uncompressedSize));
  if (fields.compressedSize !== undefined) values.push(BigInt(fields.compressedSize));
  if (fields.localHeaderOffset !== undefined) values.push(BigInt(fields.localHeaderOffset));
  if (values.length === 0) return new Uint8Array(0);

  const dataLen = values.length * 8;
  const buf = new Uint8Array(4 + dataLen);
  const dv = new DataView(buf.buffer);
  dv.setUint16(0, 0x0001, true);
  dv.setUint16(2, dataLen, true);
  for (let i = 0; i < values.length; i++) {
    dv.setBigUint64(4 + i * 8, values[i], true);
  }
  return buf;
}

/**
 * Streaming ZIP & ZIP64 writer supporting files and archives well beyond 4 GB (up to 100 GB+).
 */
export class StreamingZip64Writer {
  /**
   * @param {{
   *   write: (chunk: Uint8Array) => Promise<void>,
   *   createDeflator: (onCompressedChunk: (chunk: Uint8Array) => Promise<void>) => {
   *     push: (chunk: Uint8Array) => Promise<void>,
   *     finish: () => Promise<void>,
   *   },
   *   crc32?: (data: Uint8Array, prev?: number) => number,
   * }} sink
   */
  constructor(sink) {
    this.sink = sink;
    this.crcFn = sink.crc32 || fallbackCrc32;
    this.bytesWritten = 0;
    this.centralDirRecords = [];
    this.finalized = false;
  }

  async _emit(chunk) {
    if (chunk.length === 0) return;
    await this.sink.write(chunk);
    this.bytesWritten += chunk.length;
  }

  /**
   * Write a directory entry (`name` automatically ensured to end with `/`).
   * @param {{ path: string, mtime?: Date, posixMode?: number }} entry
   */
  async addDirectory(entry) {
    if (this.finalized) throw new Error('ZIP archive is already finalized.');
    const dirPath = entry.path.endsWith('/') ? entry.path : `${entry.path}/`;
    const nameBytes = UTF8_ENCODER.encode(dirPath);
    const { dosTime, dosDate } = dateToDos(entry.mtime);
    const localHeaderOffset = this.bytesWritten;

    const lfh = new Uint8Array(30 + nameBytes.length);
    const dv = new DataView(lfh.buffer);
    dv.setUint32(0, 0x04034b50, true);
    dv.setUint16(4, 20, true); // version needed
    dv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    dv.setUint16(8, ZIP_METHOD_STORE, true);
    dv.setUint16(10, dosTime, true);
    dv.setUint16(12, dosDate, true);
    dv.setUint32(14, 0, true);
    dv.setUint32(18, 0, true);
    dv.setUint32(22, 0, true);
    dv.setUint16(26, nameBytes.length, true);
    dv.setUint16(28, 0, true);
    lfh.set(nameBytes, 30);

    await this._emit(lfh);

    const rawPosix = entry.posixMode ?? 0o40755;
    const posix = (rawPosix | 0o40755) & 0o40777;
    const extAttr = ((posix << 16) | 0x10) >>> 0;

    this.centralDirRecords.push({
      nameBytes,
      method: ZIP_METHOD_STORE,
      flags: 0x0800,
      dosTime,
      dosDate,
      crc: 0,
      compressedSize: 0,
      uncompressedSize: 0,
      localHeaderOffset,
      usedZip64Lfh: false,
      externalAttr: extAttr,
    });
  }

  /**
   * Add a file (or symlink) by streaming its chunks from `feedChunks`.
   * @param {{
   *   path: string,
   *   expectedSize: number,
   *   method: 0 | 8,
   *   mtime?: Date,
   *   posixMode?: number,
   * }} entry
   * @param {(onChunk: (chunk: Uint8Array) => Promise<void>) => Promise<void>} feedChunks
   */
  async addStreamedFile(entry, feedChunks) {
    if (this.finalized) throw new Error('ZIP archive is already finalized.');
    const nameBytes = UTF8_ENCODER.encode(entry.path);
    const { dosTime, dosDate } = dateToDos(entry.mtime);
    const localHeaderOffset = this.bytesWritten;

    const useZip64DataDesc = entry.expectedSize >= STREAM_ZIP64_SIZE_THRESHOLD;
    const versionNeeded = useZip64DataDesc ? 45 : 20;
    const flags = 0x0800 | 0x0008; // UTF-8 + Data Descriptor

    const lfhExtra = useZip64DataDesc
      ? buildZip64ExtraField({ uncompressedSize: 0, compressedSize: 0 })
      : new Uint8Array(0);

    const lfh = new Uint8Array(30 + nameBytes.length + lfhExtra.length);
    const dv = new DataView(lfh.buffer);
    dv.setUint32(0, 0x04034b50, true);
    dv.setUint16(4, versionNeeded, true);
    dv.setUint16(6, flags, true);
    dv.setUint16(8, entry.method, true);
    dv.setUint16(10, dosTime, true);
    dv.setUint16(12, dosDate, true);
    dv.setUint32(14, 0, true); // CRC written in Data Descriptor
    dv.setUint32(18, useZip64DataDesc ? ZIP32_MAX_UINT32 : 0, true);
    dv.setUint32(22, useZip64DataDesc ? ZIP32_MAX_UINT32 : 0, true);
    dv.setUint16(26, nameBytes.length, true);
    dv.setUint16(28, lfhExtra.length, true);
    lfh.set(nameBytes, 30);
    if (lfhExtra.length > 0) {
      lfh.set(lfhExtra, 30 + nameBytes.length);
    }

    await this._emit(lfh);

    let crc = 0;
    let uncompressedSize = 0;
    let compressedSize = 0;

    if (entry.method === ZIP_METHOD_DEFLATE) {
      const deflator = this.sink.createDeflator(async (compChunk) => {
        compressedSize += compChunk.length;
        await this._emit(compChunk);
      });

      await feedChunks(async (rawChunk) => {
        if (rawChunk.length === 0) return;
        crc = this.crcFn(rawChunk, crc);
        uncompressedSize += rawChunk.length;
        await deflator.push(rawChunk);
      });

      await deflator.finish();
    } else {
      await feedChunks(async (rawChunk) => {
        if (rawChunk.length === 0) return;
        crc = this.crcFn(rawChunk, crc);
        uncompressedSize += rawChunk.length;
        compressedSize += rawChunk.length;
        await this._emit(rawChunk);
      });
    }

    // Write Data Descriptor (16 bytes for standard 32-bit, 24 bytes for ZIP64)
    if (useZip64DataDesc) {
      const dd = new Uint8Array(24);
      const ddv = new DataView(dd.buffer);
      ddv.setUint32(0, 0x08074b50, true);
      ddv.setUint32(4, crc >>> 0, true);
      ddv.setBigUint64(8, BigInt(compressedSize), true);
      ddv.setBigUint64(16, BigInt(uncompressedSize), true);
      await this._emit(dd);
    } else {
      if (compressedSize >= ZIP32_MAX_UINT32 || uncompressedSize >= ZIP32_MAX_UINT32) {
        throw new Error(
          `Entry "${entry.path}" exceeded 32-bit Data Descriptor limit without ZIP64 header.`
        );
      }
      const dd = new Uint8Array(16);
      const ddv = new DataView(dd.buffer);
      ddv.setUint32(0, 0x08074b50, true);
      ddv.setUint32(4, crc >>> 0, true);
      ddv.setUint32(8, compressedSize >>> 0, true);
      ddv.setUint32(12, uncompressedSize >>> 0, true);
      await this._emit(dd);
    }

    const rawPosix = entry.posixMode ?? 0o100644;
    const isSymlink = (rawPosix & 0o170000) === 0o120000;
    const posix = isSymlink ? rawPosix : rawPosix | 0o00200;
    const extAttr = (posix << 16) >>> 0;

    this.centralDirRecords.push({
      nameBytes,
      method: entry.method,
      flags,
      dosTime,
      dosDate,
      crc: crc >>> 0,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      usedZip64Lfh: useZip64DataDesc,
      externalAttr: extAttr,
    });

    return {
      crc: crc >>> 0,
      compressedSize,
      uncompressedSize,
    };
  }

  /**
   * Write Central Directory and ZIP64/Standard End of Central Directory records.
   */
  async finalize() {
    if (this.finalized) return;
    this.finalized = true;

    const centralDirOffset = this.bytesWritten;
    let centralDirSize = 0;

    for (const rec of this.centralDirRecords) {
      const needU64 = rec.uncompressedSize >= ZIP32_MAX_UINT32;
      const needC64 = rec.compressedSize >= ZIP32_MAX_UINT32;
      const needOff64 = rec.localHeaderOffset >= ZIP32_MAX_UINT32;
      const needZip64 = needU64 || needC64 || needOff64;

      const extra = needZip64
        ? buildZip64ExtraField({
            uncompressedSize: needU64 ? rec.uncompressedSize : undefined,
            compressedSize: needC64 ? rec.compressedSize : undefined,
            localHeaderOffset: needOff64 ? rec.localHeaderOffset : undefined,
          })
        : new Uint8Array(0);

      const versionMadeBy = (3 << 8) | 45; // Unix + 4.5
      const versionNeeded = needZip64 || rec.usedZip64Lfh ? 45 : 20;

      const cdh = new Uint8Array(46 + rec.nameBytes.length + extra.length);
      const dv = new DataView(cdh.buffer);
      dv.setUint32(0, 0x02014b50, true);
      dv.setUint16(4, versionMadeBy, true);
      dv.setUint16(6, versionNeeded, true);
      dv.setUint16(8, rec.flags, true);
      dv.setUint16(10, rec.method, true);
      dv.setUint16(12, rec.dosTime, true);
      dv.setUint16(14, rec.dosDate, true);
      dv.setUint32(16, rec.crc, true);
      dv.setUint32(20, needC64 ? ZIP32_MAX_UINT32 : rec.compressedSize, true);
      dv.setUint32(24, needU64 ? ZIP32_MAX_UINT32 : rec.uncompressedSize, true);
      dv.setUint16(28, rec.nameBytes.length, true);
      dv.setUint16(30, extra.length, true);
      dv.setUint16(32, 0, true); // comment length
      dv.setUint16(34, 0, true); // disk number start
      dv.setUint16(36, 0, true); // internal attributes
      dv.setUint32(38, rec.externalAttr, true);
      dv.setUint32(42, needOff64 ? ZIP32_MAX_UINT32 : rec.localHeaderOffset, true);
      cdh.set(rec.nameBytes, 46);
      if (extra.length > 0) {
        cdh.set(extra, 46 + rec.nameBytes.length);
      }

      centralDirSize += cdh.length;
      await this._emit(cdh);
    }

    const totalEntries = this.centralDirRecords.length;
    const needZip64Eocd =
      totalEntries >= ZIP32_MAX_ENTRIES ||
      centralDirSize >= ZIP32_MAX_UINT32 ||
      centralDirOffset >= ZIP32_MAX_UINT32;

    if (needZip64Eocd) {
      const zip64EocdOffset = this.bytesWritten;
      const eocd64 = new Uint8Array(56);
      const dv64 = new DataView(eocd64.buffer);
      dv64.setUint32(0, 0x06064b50, true);
      dv64.setBigUint64(4, 44n, true);
      dv64.setUint16(12, (3 << 8) | 45, true);
      dv64.setUint16(14, 45, true);
      dv64.setUint32(16, 0, true);
      dv64.setUint32(20, 0, true);
      dv64.setBigUint64(24, BigInt(totalEntries), true);
      dv64.setBigUint64(32, BigInt(totalEntries), true);
      dv64.setBigUint64(40, BigInt(centralDirSize), true);
      dv64.setBigUint64(48, BigInt(centralDirOffset), true);
      await this._emit(eocd64);

      const loc64 = new Uint8Array(20);
      const dvl = new DataView(loc64.buffer);
      dvl.setUint32(0, 0x07064b50, true);
      dvl.setUint32(4, 0, true);
      dvl.setBigUint64(8, BigInt(zip64EocdOffset), true);
      dvl.setUint32(16, 1, true);
      await this._emit(loc64);
    }

    const eocd = new Uint8Array(22);
    const dve = new DataView(eocd.buffer);
    dve.setUint32(0, 0x06054b50, true);
    dve.setUint16(4, 0, true);
    dve.setUint16(6, 0, true);
    dve.setUint16(8, totalEntries >= ZIP32_MAX_ENTRIES ? ZIP32_MAX_ENTRIES : totalEntries, true);
    dve.setUint16(10, totalEntries >= ZIP32_MAX_ENTRIES ? ZIP32_MAX_ENTRIES : totalEntries, true);
    dve.setUint32(12, centralDirSize >= ZIP32_MAX_UINT32 ? ZIP32_MAX_UINT32 : centralDirSize, true);
    dve.setUint32(16, centralDirOffset >= ZIP32_MAX_UINT32 ? ZIP32_MAX_UINT32 : centralDirOffset, true);
    dve.setUint16(20, 0, true);
    await this._emit(eocd);

    return {
      totalEntries,
      totalBytesWritten: this.bytesWritten,
      isZip64: needZip64Eocd || this.centralDirRecords.some((r) => r.usedZip64Lfh || r.uncompressedSize >= ZIP32_MAX_UINT32),
    };
  }
}
