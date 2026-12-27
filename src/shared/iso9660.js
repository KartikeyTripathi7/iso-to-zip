import { sanitizeArchivePath } from './constants.js';

const ASCII_DECODER = new TextDecoder('latin1');
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: false });
const UTF16BE_DECODER = new TextDecoder('utf-16be', { fatal: false });

const MAX_DIR_DEPTH = 256;
const MAX_SUSP_CONTINUATIONS = 32;
const MAX_ENTRIES = 1_000_000;

/**
 * Decode an ISO 9660 7-byte directory recording timestamp into a Date.
 * @param {Uint8Array} buf
 * @param {number} offset
 * @returns {Date}
 */
function parseIsoShortDate(buf, offset) {
  const year = 1900 + buf[offset];
  const month = buf[offset + 1];
  const day = buf[offset + 2];
  const hour = buf[offset + 3];
  const minute = buf[offset + 4];
  const second = buf[offset + 5];
  const gmtSigned = buf[offset + 6] << 24 >> 24; // signed int8 in 15-min units
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return new Date();
  }
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second) - gmtSigned * 15 * 60 * 1000;
  return Number.isFinite(utcMs) ? new Date(utcMs) : new Date();
}

/**
 * Decode an ISO 9660 17-byte ASCII timestamp (used by Rock Ridge TF long format).
 * @param {Uint8Array} buf
 * @param {number} offset
 * @returns {Date | null}
 */
function parseIsoLongDate(buf, offset) {
  const s = ASCII_DECODER.decode(buf.subarray(offset, offset + 16));
  const year = Number.parseInt(s.slice(0, 4), 10);
  const month = Number.parseInt(s.slice(4, 6), 10);
  const day = Number.parseInt(s.slice(6, 8), 10);
  const hour = Number.parseInt(s.slice(8, 10), 10);
  const minute = Number.parseInt(s.slice(10, 12), 10);
  const second = Number.parseInt(s.slice(12, 14), 10);
  if (!Number.isFinite(year) || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const gmtSigned = buf[offset + 16] << 24 >> 24;
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second) - gmtSigned * 15 * 60 * 1000;
  return Number.isFinite(utcMs) ? new Date(utcMs) : null;
}

/**
 * Check if buffer slice matches an ASCII signature.
 * @param {Uint8Array} buf
 * @param {number} offset
 * @param {string} sig
 * @returns {boolean}
 */
function matchesAscii(buf, offset, sig) {
  if (offset + sig.length > buf.length) return false;
  for (let i = 0; i < sig.length; i++) {
    if (buf[offset + i] !== sig.charCodeAt(i)) return false;
  }
  return true;
}

/**
 * Detect sector geometry (standard 2048-byte ISO vs raw 2352-byte Mode 1 / Mode 2 XA).
 * @param {{ size: number, read: (offset: number, length: number) => Promise<Uint8Array> }} reader
 * @returns {Promise<{ rawSectorSize: number, userDataOffset: number } | null>}
 */
export async function detectIsoSectorGeometry(reader) {
  const candidates = [
    { rawSectorSize: 2048, userDataOffset: 0 },
    { rawSectorSize: 2352, userDataOffset: 16 }, // CD-ROM Mode 1
    { rawSectorSize: 2352, userDataOffset: 24 }, // CD-ROM Mode 2 XA Form 1
  ];

  for (const cand of candidates) {
    const pos = 16 * cand.rawSectorSize + cand.userDataOffset;
    if (pos + 6 > reader.size) continue;
    const hdr = await reader.read(pos, 6);
    if (matchesAscii(hdr, 1, 'CD001') || matchesAscii(hdr, 1, 'BEA01')) {
      return cand;
    }
  }
  return null;
}

/**
 * Build a logical-sector reader that handles both 2048-byte and raw 2352-byte sectors.
 * @param {{ size: number, read: (offset: number, length: number) => Promise<Uint8Array> }} reader
 * @param {number} rawSectorSize
 * @param {number} userDataOffset
 * @param {number} logicalBlockSize
 */
function createSectorHelper(reader, rawSectorSize, userDataOffset, logicalBlockSize) {
  const isSimple2048 = rawSectorSize === 2048 && userDataOffset === 0;

  async function readLogical(lba, byteLength) {
    if (byteLength <= 0) return new Uint8Array(0);
    if (isSimple2048) {
      const start = lba * logicalBlockSize;
      const available = Math.max(0, Math.min(byteLength, reader.size - start));
      if (available === 0) return new Uint8Array(0);
      return reader.read(start, available);
    }

    const out = new Uint8Array(byteLength);
    let written = 0;
    let curLba = lba;
    while (written < byteLength) {
      const sectorStart = curLba * rawSectorSize + userDataOffset;
      if (sectorStart >= reader.size) break;
      const toRead = Math.min(logicalBlockSize, byteLength - written, reader.size - sectorStart);
      if (toRead <= 0) break;
      const chunk = await reader.read(sectorStart, toRead);
      out.set(chunk, written);
      written += chunk.length;
      curLba++;
      if (chunk.length < toRead) break;
    }
    return written === byteLength ? out : out.subarray(0, written);
  }

  /**
   * Convert a logical extent `(lba, byteLength)` into physical file byte ranges.
   * For standard 2048-byte ISOs this is a single range.
   */
  function toPhysicalRanges(lba, byteLength) {
    if (byteLength <= 0) return [];
    if (isSimple2048) {
      const offset = lba * logicalBlockSize;
      const safeLen = Math.max(0, Math.min(byteLength, reader.size - offset));
      return safeLen > 0 ? [{ offset, length: safeLen }] : [];
    }
    const ranges = [];
    let remaining = byteLength;
    let curLba = lba;
    while (remaining > 0) {
      const offset = curLba * rawSectorSize + userDataOffset;
      if (offset >= reader.size) break;
      const len = Math.min(logicalBlockSize, remaining, reader.size - offset);
      if (len <= 0) break;
      ranges.push({ offset, length: len });
      remaining -= len;
      curLba++;
    }
    return ranges;
  }

  return { readLogical, toPhysicalRanges };
}

/**
 * Strip ISO 9660 `;1` version suffix and trailing empty dot when applicable.
 * @param {string} name
 * @param {boolean} isJoliet
 * @returns {string}
 */
function cleanIsoFilename(name, isJoliet) {
  let out = name.replace(/;\d+$/, '');
  if (!isJoliet && out.endsWith('.') && out !== '.') {
    out = out.slice(0, -1);
  }
  return out;
}

/**
 * Check if SVD escape sequences denote Joliet UCS-2 Level 1/2/3.
 * @param {Uint8Array} desc
 * @returns {number} 0 if not Joliet, else 1 | 2 | 3
 */
function getJolietLevel(desc) {
  const esc = desc.subarray(88, 120);
  for (let i = 0; i <= esc.length - 3; i += 3) {
    if (esc[i] === 0x25 && esc[i + 1] === 0x2f) {
      if (esc[i + 2] === 0x40) return 1;
      if (esc[i + 2] === 0x43) return 2;
      if (esc[i + 2] === 0x45) return 3;
    }
  }
  return 0;
}

/**
 * Parse a 34+ byte ISO 9660 directory record header (without SUSP).
 */
function parseDirectoryRecord(buf, offset, isJoliet) {
  const length = buf[offset];
  if (length === 0 || offset + length > buf.length || length < 34) return null;

  const view = new DataView(buf.buffer, buf.byteOffset + offset, length);
  const extentLBA = view.getUint32(2, true);
  const dataLength = view.getUint32(10, true);
  const mtime = parseIsoShortDate(buf, offset + 18);
  const flags = buf[offset + 25];
  const fileIdLen = buf[offset + 32];

  const fileIdStart = offset + 33;
  const fileIdEnd = Math.min(fileIdStart + fileIdLen, offset + length);
  const fileIdBytes = buf.subarray(fileIdStart, fileIdEnd);

  const isSpecialCurrent = fileIdLen === 1 && fileIdBytes[0] === 0x00;
  const isSpecialParent = fileIdLen === 1 && fileIdBytes[0] === 0x01;

  let rawName = '';
  if (!isSpecialCurrent && !isSpecialParent) {
    rawName = isJoliet
      ? UTF16BE_DECODER.decode(fileIdBytes)
      : ASCII_DECODER.decode(fileIdBytes);
    rawName = cleanIsoFilename(rawName, isJoliet);
  }

  // System Use area begins after file identifier + 1 byte padding if fileIdLen is even
  const sysUseOffset = offset + 33 + fileIdLen + (fileIdLen % 2 === 0 ? 1 : 0);
  const sysUseEnd = offset + length;
  const sysUse = sysUseOffset < sysUseEnd ? buf.subarray(sysUseOffset, sysUseEnd) : new Uint8Array(0);

  return {
    length,
    extentLBA,
    dataLength,
    mtime,
    flags,
    isDirectory: (flags & 0x02) !== 0,
    isMultiExtent: (flags & 0x80) !== 0,
    isSpecialCurrent,
    isSpecialParent,
    rawName,
    sysUse,
  };
}

/**
 * Parse Rock Ridge / SUSP entries in a System Use area, following `CE` continuations.
 */
async function parseSuspEntries(initialSysUse, skipBytes, sectorHelper) {
  const result = {
    hasSP: false,
    spSkip: 0,
    hasRR: false,
    rrName: null,
    posixMode: null,
    symlinkTarget: null,
    relocatedChildLBA: null,
    isRelocatedOrigin: false,
    mtime: null,
  };

  if (initialSysUse.length <= skipBytes) return result;

  const nmParts = [];
  const slParts = [];
  let slCurrentComponent = [];
  let pendingCE = null;

  const processArea = (area, initialSkip) => {
    let pos = initialSkip;
    while (pos + 4 <= area.length) {
      const sig = String.fromCharCode(area[pos], area[pos + 1]);
      const entryLen = area[pos + 2];
      const version = area[pos + 3];
      if (entryLen < 4 || pos + entryLen > area.length) break;
      if (sig === 'ST') break;

      const entry = area.subarray(pos, pos + entryLen);
      const ev = new DataView(entry.buffer, entry.byteOffset, entry.byteLength);

      if (sig === 'SP' && entryLen >= 7 && version === 1 && entry[4] === 0xbe && entry[5] === 0xef) {
        result.hasSP = true;
        result.spSkip = entry[6];
      } else if (sig === 'RR' && version === 1) {
        result.hasRR = true;
      } else if (sig === 'CE' && entryLen >= 28 && version === 1) {
        pendingCE = {
          block: ev.getUint32(4, true),
          offset: ev.getUint32(12, true),
          length: ev.getUint32(20, true),
        };
      } else if (sig === 'NM' && entryLen >= 5 && version === 1) {
        result.hasRR = true;
        const nmFlags = entry[4];
        if ((nmFlags & 0x02) === 0 && (nmFlags & 0x04) === 0) {
          nmParts.push(entry.subarray(5));
        }
      } else if (sig === 'PX' && entryLen >= 36 && version === 1) {
        result.hasRR = true;
        result.posixMode = ev.getUint32(4, true);
      } else if (sig === 'CL' && entryLen >= 12 && version === 1) {
        result.hasRR = true;
        result.relocatedChildLBA = ev.getUint32(4, true);
      } else if (sig === 'RE' && version === 1) {
        result.hasRR = true;
        result.isRelocatedOrigin = true;
      } else if (sig === 'SL' && entryLen >= 5 && version === 1) {
        result.hasRR = true;
        let cp = 5;
        while (cp + 2 <= entry.length) {
          const cFlags = entry[cp];
          const cLen = entry[cp + 1];
          if (cp + 2 + cLen > entry.length) break;
          const compData = entry.subarray(cp + 2, cp + 2 + cLen);
          if ((cFlags & 0x02) !== 0) {
            slParts.push('.');
          } else if ((cFlags & 0x04) !== 0) {
            slParts.push('..');
          } else if ((cFlags & 0x08) !== 0) {
            slParts.push(''); // leading slash
          } else {
            slCurrentComponent.push(compData);
            if ((cFlags & 0x01) === 0) {
              slParts.push(UTF8_DECODER.decode(concatUint8Arrays(slCurrentComponent)));
              slCurrentComponent = [];
            }
          }
          cp += 2 + cLen;
        }
      } else if (sig === 'TF' && entryLen >= 5 && version === 1) {
        const tfFlags = entry[4];
        const longForm = (tfFlags & 0x80) !== 0;
        const step = longForm ? 17 : 7;
        let tp = 5;
        // Bit 0: creation, Bit 1: modify
        if ((tfFlags & 0x01) !== 0) tp += step;
        if ((tfFlags & 0x02) !== 0 && tp + step <= entry.length) {
          result.mtime = longForm
            ? parseIsoLongDate(entry, tp)
            : parseIsoShortDate(entry, tp);
        }
      }

      pos += entryLen;
    }
  };

  processArea(initialSysUse, skipBytes);

  const visitedCE = new Set();
  let hops = 0;
  while (pendingCE && hops < MAX_SUSP_CONTINUATIONS) {
    const key = `${pendingCE.block}:${pendingCE.offset}:${pendingCE.length}`;
    if (visitedCE.has(key) || pendingCE.length === 0 || pendingCE.length > 1024 * 1024) break;
    visitedCE.add(key);
    const ceSpec = pendingCE;
    pendingCE = null;

    const sectorData = await sectorHelper.readLogical(ceSpec.block, ceSpec.offset + ceSpec.length);
    if (ceSpec.offset + ceSpec.length <= sectorData.length) {
      processArea(sectorData.subarray(ceSpec.offset, ceSpec.offset + ceSpec.length), 0);
    }
    hops++;
  }

  if (nmParts.length > 0) {
    result.rrName = UTF8_DECODER.decode(concatUint8Arrays(nmParts));
  }
  if (slCurrentComponent.length > 0) {
    slParts.push(UTF8_DECODER.decode(concatUint8Arrays(slCurrentComponent)));
  }
  if (slParts.length > 0) {
    result.symlinkTarget = slParts.length === 1 && slParts[0] === '' ? '/' : slParts.join('/');
  }

  return result;
}

function concatUint8Arrays(arrays) {
  if (arrays.length === 1) return arrays[0];
  let total = 0;
  for (const a of arrays) total += a.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

/**
 * Probe an ISO image for ISO 9660 / Joliet / Rock Ridge descriptors without walking the entire tree yet.
 * @param {{ size: number, read: (offset: number, length: number) => Promise<Uint8Array> }} reader
 */
export async function probeIso9660(reader) {
  const geom = await detectIsoSectorGeometry(reader);
  if (!geom) return null;

  let pvd = null;
  let bestJoliet = null;
  let bestJolietLevel = 0;

  for (let sector = 16; sector < 80; sector++) {
    const pos = sector * geom.rawSectorSize + geom.userDataOffset;
    if (pos + 2048 > reader.size) break;
    const desc = await reader.read(pos, 2048);
    if (!matchesAscii(desc, 1, 'CD001')) break;

    const type = desc[0];
    if (type === 255) break;
    if (type === 1 && !pvd) {
      pvd = desc;
    } else if (type === 2) {
      const level = getJolietLevel(desc);
      if (level > bestJolietLevel) {
        bestJoliet = desc;
        bestJolietLevel = level;
      }
    }
  }

  if (!pvd && !bestJoliet) return null;

  const parseVolumeInfo = (desc, isJoliet) => {
    const dv = new DataView(desc.buffer, desc.byteOffset, desc.byteLength);
    let blockSize = dv.getUint16(128, true);
    if (blockSize !== 512 && blockSize !== 1024 && blockSize !== 2048 && blockSize !== 4096) {
      blockSize = 2048;
    }
    const volIdBytes = desc.subarray(40, 72);
    const volumeLabel = (isJoliet ? UTF16BE_DECODER.decode(volIdBytes) : ASCII_DECODER.decode(volIdBytes))
      .replace(/\0+$/g, '')
      .trim();
    const rootRec = parseDirectoryRecord(desc, 156, isJoliet);
    return { blockSize, volumeLabel, rootRec };
  };

  const primaryInfo = pvd ? parseVolumeInfo(pvd, false) : null;
  const jolietInfo = bestJoliet ? parseVolumeInfo(bestJoliet, true) : null;

  // Check if Primary Volume Descriptor has Rock Ridge SUSP extensions
  let hasRockRidge = false;
  let suspSkip = 0;
  if (primaryInfo?.rootRec) {
    const helper = createSectorHelper(reader, geom.rawSectorSize, geom.userDataOffset, primaryInfo.blockSize);
    const rootBuf = await helper.readLogical(
      primaryInfo.rootRec.extentLBA,
      Math.min(primaryInfo.rootRec.dataLength, 65536)
    );
    const dotRec = parseDirectoryRecord(rootBuf, 0, false);
    if (dotRec && dotRec.sysUse.length > 0) {
      const sp = await parseSuspEntries(dotRec.sysUse, 0, helper);
      if (sp.hasSP) {
        hasRockRidge = true;
        suspSkip = sp.spSkip;
      } else {
        // Also check the second/third entries in root dir for NM/RR signatures
        let scanOff = dotRec.length;
        for (let count = 0; count < 8 && scanOff < rootBuf.length; count++) {
          if (rootBuf[scanOff] === 0) {
            scanOff = Math.ceil((scanOff + 1) / primaryInfo.blockSize) * primaryInfo.blockSize;
            continue;
          }
          const rec = parseDirectoryRecord(rootBuf, scanOff, false);
          if (!rec) break;
          if (!rec.isSpecialCurrent && !rec.isSpecialParent && rec.sysUse.length > 0) {
            const probe = await parseSuspEntries(rec.sysUse, 0, helper);
            if (probe.hasRR || probe.rrName) {
              hasRockRidge = true;
              break;
            }
          }
          scanOff += rec.length;
        }
      }
    }
  }

  return {
    geom,
    primaryInfo,
    jolietInfo,
    jolietLevel: bestJolietLevel,
    hasRockRidge,
    suspSkip,
  };
}

/**
 * Parse full file & directory tree from an ISO 9660 / Joliet / Rock Ridge filesystem.
 * @param {{ size: number, read: (offset: number, length: number) => Promise<Uint8Array> }} reader
 * @param {Awaited<ReturnType<typeof probeIso9660>>} probe
 * @param {{ mode?: 'auto' | 'rockridge' | 'joliet' | 'iso9660' }} [options]
 */
export async function parseIso9660Tree(reader, probe, options = {}) {
  const requested = options.mode || 'auto';
  let useJoliet = false;
  let useRockRidge = false;
  let selectedInfo = probe.primaryInfo;
  let filesystemName = 'ISO 9660';

  if (requested === 'joliet' && probe.jolietInfo) {
    useJoliet = true;
    selectedInfo = probe.jolietInfo;
    filesystemName = `ISO 9660 + Joliet (Level ${probe.jolietLevel})`;
  } else if (requested === 'rockridge' && probe.primaryInfo) {
    useRockRidge = probe.hasRockRidge;
    selectedInfo = probe.primaryInfo;
    filesystemName = probe.hasRockRidge ? 'ISO 9660 + Rock Ridge' : 'ISO 9660';
  } else if (requested === 'iso9660' && probe.primaryInfo) {
    selectedInfo = probe.primaryInfo;
    filesystemName = 'ISO 9660';
  } else {
    // Auto: prefer Rock Ridge if detected (supports 255-char UTF-8 names & deep paths),
    // otherwise Joliet for Unicode/long names, otherwise pure ISO 9660.
    if (probe.hasRockRidge && probe.primaryInfo) {
      useRockRidge = true;
      selectedInfo = probe.primaryInfo;
      filesystemName = 'ISO 9660 + Rock Ridge';
    } else if (probe.jolietInfo) {
      useJoliet = true;
      selectedInfo = probe.jolietInfo;
      filesystemName = `ISO 9660 + Joliet (Level ${probe.jolietLevel})`;
    } else {
      selectedInfo = probe.primaryInfo;
      filesystemName = 'ISO 9660';
    }
  }

  if (!selectedInfo?.rootRec) {
    throw new Error('ISO 9660 root directory record is missing.');
  }

  const sectorHelper = createSectorHelper(
    reader,
    probe.geom.rawSectorSize,
    probe.geom.userDataOffset,
    selectedInfo.blockSize
  );

  const entries = [];
  const usedPaths = new Set();

  const makeUniquePath = (basePath) => {
    if (!usedPaths.has(basePath)) {
      usedPaths.add(basePath);
      return basePath;
    }
    const slash = basePath.lastIndexOf('/');
    const dir = slash >= 0 ? basePath.slice(0, slash + 1) : '';
    const file = slash >= 0 ? basePath.slice(slash + 1) : basePath;
    const dot = file.lastIndexOf('.');
    const stem = dot > 0 ? file.slice(0, dot) : file;
    const ext = dot > 0 ? file.slice(dot) : '';
    let counter = 2;
    while (true) {
      const candidate = `${dir}${stem} (${counter})${ext}`;
      if (!usedPaths.has(candidate)) {
        usedPaths.add(candidate);
        return candidate;
      }
      counter++;
    }
  };

  async function walkDirectory(dirLBA, dirByteLength, prefixPath, depth, ancestorLBAs) {
    if (depth > MAX_DIR_DEPTH) {
      throw new Error(`Directory depth exceeded safety limit (${MAX_DIR_DEPTH}).`);
    }
    if (ancestorLBAs.has(dirLBA)) return; // Cycle guard

    const nextAncestors = new Set(ancestorLBAs);
    nextAncestors.add(dirLBA);

    const safeDirLen = Math.min(dirByteLength, 64 * 1024 * 1024);
    const buf = await sectorHelper.readLogical(dirLBA, safeDirLen);

    let pos = 0;
    let pendingMultiExtent = null;

    const flushPending = () => {
      if (!pendingMultiExtent) return;
      const item = pendingMultiExtent;
      pendingMultiExtent = null;
      const fullPath = sanitizeArchivePath(prefixPath ? `${prefixPath}/${item.name}` : item.name);
      if (!fullPath) return;

      const uniquePath = makeUniquePath(fullPath);
      const totalSize = item.extents.reduce((acc, ex) => acc + ex.length, 0);
      const physicalRanges = [];
      for (const ex of item.extents) {
        physicalRanges.push(...sectorHelper.toPhysicalRanges(ex.lba, ex.length));
      }
      entries.push({
        path: uniquePath,
        name: item.name,
        isDirectory: false,
        isSymlink: false,
        size: totalSize,
        mtime: item.mtime,
        posixMode: item.posixMode,
        extents: physicalRanges,
      });
    };

    while (pos < buf.length) {
      if (entries.length >= MAX_ENTRIES) {
        throw new Error(`Archive entry count exceeded limit (${MAX_ENTRIES}).`);
      }

      const recLen = buf[pos];
      if (recLen === 0) {
        const nextSector = (Math.floor(pos / selectedInfo.blockSize) + 1) * selectedInfo.blockSize;
        if (nextSector <= pos) break;
        pos = nextSector;
        continue;
      }

      const rec = parseDirectoryRecord(buf, pos, useJoliet);
      if (!rec) break;
      pos += rec.length;

      if (rec.isSpecialCurrent || rec.isSpecialParent) continue;

      let name = rec.rawName;
      let mtime = rec.mtime;
      let posixMode = null;
      let symlinkTarget = null;
      let relocatedChildLBA = null;
      let isRelocatedOrigin = false;

      if (useRockRidge && rec.sysUse.length > 0) {
        const susp = await parseSuspEntries(rec.sysUse, probe.suspSkip, sectorHelper);
        if (susp.isRelocatedOrigin) {
          isRelocatedOrigin = true;
        }
        if (susp.rrName) name = susp.rrName;
        if (susp.mtime) mtime = susp.mtime;
        if (susp.posixMode !== null) posixMode = susp.posixMode;
        if (susp.symlinkTarget !== null) symlinkTarget = susp.symlinkTarget;
        if (susp.relocatedChildLBA !== null) relocatedChildLBA = susp.relocatedChildLBA;
      }

      if (isRelocatedOrigin) continue;
      if (!name || name === '.' || name === '..') continue;

      // Relocated deep directory via Rock Ridge CL
      if (relocatedChildLBA !== null) {
        flushPending();
        const dirPath = sanitizeArchivePath(prefixPath ? `${prefixPath}/${name}` : name);
        if (!dirPath) continue;
        // Read relocated directory's `.` entry to determine its byte length
        const relProbe = await sectorHelper.readLogical(relocatedChildLBA, 256);
        const relDot = parseDirectoryRecord(relProbe, 0, false);
        const relLen = relDot ? relDot.dataLength : selectedInfo.blockSize;

        entries.push({
          path: dirPath,
          name,
          isDirectory: true,
          isSymlink: false,
          size: 0,
          mtime,
          posixMode: posixMode ?? 0o40755,
          extents: [],
        });
        await walkDirectory(relocatedChildLBA, relLen, dirPath, depth + 1, nextAncestors);
        continue;
      }

      // Skip Rock Ridge empty relocation directory container (`rr_moved`) when empty
      const isSymlink = symlinkTarget !== null || (posixMode !== null && (posixMode & 0o170000) === 0o120000);

      if (rec.isDirectory && !isSymlink) {
        flushPending();
        const dirPath = sanitizeArchivePath(prefixPath ? `${prefixPath}/${name}` : name);
        if (!dirPath) continue;

        const beforeCount = entries.length;
        const dirEntry = {
          path: dirPath,
          name,
          isDirectory: true,
          isSymlink: false,
          size: 0,
          mtime,
          posixMode: posixMode ?? 0o40755,
          extents: [],
        };
        entries.push(dirEntry);
        await walkDirectory(rec.extentLBA, rec.dataLength, dirPath, depth + 1, nextAncestors);
        // Remove empty `rr_moved` relocation container created by mkisofs/genisoimage
        if (useRockRidge && name.toLowerCase() === 'rr_moved' && entries.length === beforeCount + 1) {
          entries.pop();
        }
        continue;
      }

      if (isSymlink && symlinkTarget !== null) {
        flushPending();
        const linkPath = sanitizeArchivePath(prefixPath ? `${prefixPath}/${name}` : name);
        if (!linkPath) continue;
        const uniquePath = makeUniquePath(linkPath);
        const targetBytes = new TextEncoder().encode(symlinkTarget);
        entries.push({
          path: uniquePath,
          name,
          isDirectory: false,
          isSymlink: true,
          symlinkTarget,
          inlineData: targetBytes,
          size: targetBytes.length,
          mtime,
          posixMode: posixMode ?? 0o120777,
          extents: [],
        });
        continue;
      }

      // Regular file (potentially multi-extent if rec.isMultiExtent is set)
      if (pendingMultiExtent && pendingMultiExtent.name === name) {
        pendingMultiExtent.extents.push({ lba: rec.extentLBA, length: rec.dataLength });
        if (!rec.isMultiExtent) {
          flushPending();
        }
      } else {
        flushPending();
        pendingMultiExtent = {
          name,
          mtime,
          posixMode: posixMode ?? 0o100644,
          extents: [{ lba: rec.extentLBA, length: rec.dataLength }],
        };
        if (!rec.isMultiExtent) {
          flushPending();
        }
      }
    }

    flushPending();
  }

  await walkDirectory(
    selectedInfo.rootRec.extentLBA,
    selectedInfo.rootRec.dataLength,
    '',
    0,
    new Set()
  );

  return {
    filesystem: filesystemName,
    volumeLabel: selectedInfo.volumeLabel || 'ISO_IMAGE',
    blockSize: selectedInfo.blockSize,
    entries,
  };
}
