import { sanitizeArchivePath } from './constants.js';
import { detectIsoSectorGeometry } from './iso9660.js';

const UTF16BE_DECODER = new TextDecoder('utf-16be', { fatal: false });
const ASCII_DECODER = new TextDecoder('latin1');

const MAX_DIR_DEPTH = 256;
const MAX_AD_CHAINS = 128;
const MAX_ENTRIES = 1_000_000;

/**
 * Decode OSTA Compressed Unicode (CS0).
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function decodeOstaCS0(bytes) {
  if (!bytes || bytes.length === 0) return '';
  const compId = bytes[0];
  const payload = bytes.subarray(1);
  if (compId === 8) {
    let s = '';
    for (let i = 0; i < payload.length; i++) {
      s += String.fromCharCode(payload[i]);
    }
    return s;
  }
  if (compId === 16) {
    // Ensure even byte length for UTF-16BE
    const evenLen = payload.length - (payload.length % 2);
    return UTF16BE_DECODER.decode(payload.subarray(0, evenLen));
  }
  // Fallback if uncompressed or unknown id
  return ASCII_DECODER.decode(bytes).replace(/\0+$/g, '');
}

/**
 * Decode an ECMA-167 dstring field (last byte holds length).
 * @param {Uint8Array} buf
 * @param {number} offset
 * @param {number} fieldLength
 * @returns {string}
 */
function decodeDString(buf, offset, fieldLength) {
  if (offset + fieldLength > buf.length) return '';
  const len = buf[offset + fieldLength - 1];
  if (len === 0) return '';
  const sliceLen = Math.min(len, fieldLength - 1);
  return decodeOstaCS0(buf.subarray(offset, offset + sliceLen)).replace(/\0+$/g, '');
}

/**
 * Parse a 12-byte ECMA-167 timestamp.
 */
function parseUdfTimestamp(buf, offset) {
  if (offset + 12 > buf.length) return new Date();
  const dv = new DataView(buf.buffer, buf.byteOffset + offset, 12);
  const typeAndTz = dv.getUint16(0, true);
  const tzRaw = typeAndTz & 0x0fff;
  // 12-bit signed timezone offset in minutes; 0x0800 (-2048) means unspecified
  const tzMinutes = tzRaw === 0x0800 ? 0 : (tzRaw << 20) >> 20;
  const year = dv.getInt16(2, true);
  const month = buf[offset + 4];
  const day = buf[offset + 5];
  const hour = buf[offset + 6];
  const minute = buf[offset + 7];
  const second = buf[offset + 8];
  if (year < 1970 || month < 1 || month > 12 || day < 1 || day > 31) {
    return new Date();
  }
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second) - tzMinutes * 60 * 1000;
  return Number.isFinite(utcMs) ? new Date(utcMs) : new Date();
}

function getTagId(buf, offset = 0) {
  if (offset + 16 > buf.length) return 0;
  const dv = new DataView(buf.buffer, buf.byteOffset + offset, 16);
  return dv.getUint16(0, true);
}

function matchesAscii(buf, offset, sig) {
  if (offset + sig.length > buf.length) return false;
  for (let i = 0; i < sig.length; i++) {
    if (buf[offset + i] !== sig.charCodeAt(i)) return false;
  }
  return true;
}

/**
 * Parse a LongAD (16 bytes).
 */
function parseLongAD(buf, offset) {
  const dv = new DataView(buf.buffer, buf.byteOffset + offset, 16);
  const lenWithFlags = dv.getUint32(0, true);
  return {
    extentType: (lenWithFlags >>> 30) & 0x03,
    length: lenWithFlags & 0x3fffffff,
    lbn: dv.getUint32(4, true),
    partRefNum: dv.getUint16(8, true),
  };
}

/**
 * Probe an ISO image for a UDF (ECMA-167) volume.
 * @param {{ size: number, read: (offset: number, length: number) => Promise<Uint8Array> }} reader
 */
export async function probeUdf(reader) {
  const geom = await detectIsoSectorGeometry(reader);
  const rawSectorSize = geom ? geom.rawSectorSize : 2048;
  const userDataOffset = geom ? geom.userDataOffset : 0;

  // Check Volume Recognition Sequence starting at sector 16 for BEA01 + NSR02/NSR03
  let foundNsr = null;
  let inVrs = false;
  for (let sector = 16; sector < 48; sector++) {
    const pos = sector * rawSectorSize + userDataOffset;
    if (pos + 6 > reader.size) break;
    const hdr = await reader.read(pos, 6);
    if (matchesAscii(hdr, 1, 'BEA01')) {
      inVrs = true;
    } else if (inVrs && (matchesAscii(hdr, 1, 'NSR02') || matchesAscii(hdr, 1, 'NSR03'))) {
      foundNsr = matchesAscii(hdr, 1, 'NSR03') ? 'UDF 2.x (NSR03)' : 'UDF 1.x (NSR02)';
    } else if (inVrs && matchesAscii(hdr, 1, 'TEA01')) {
      break;
    }
  }

  // Some UDF images omit VRS or start directly with AVDP at sector 256
  const totalSectors = Math.floor(reader.size / rawSectorSize);
  const avdpCandidates = [256];
  if (totalSectors > 257) avdpCandidates.push(totalSectors - 257);
  if (totalSectors > 1) avdpCandidates.push(totalSectors - 1);
  if (totalSectors > 512) avdpCandidates.push(512);

  let avdp = null;
  for (const sec of avdpCandidates) {
    if (sec < 0 || sec >= totalSectors) continue;
    const pos = sec * rawSectorSize + userDataOffset;
    if (pos + 512 > reader.size) continue;
    const buf = await reader.read(pos, 512);
    if (getTagId(buf, 0) === 2) {
      const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      const tagLoc = dv.getUint32(12, true);
      if (tagLoc === sec || foundNsr) {
        avdp = buf;
        break;
      }
    }
  }

  if (!avdp) return null;

  const avdpView = new DataView(avdp.buffer, avdp.byteOffset, avdp.byteLength);
  const mvdsLen = avdpView.getUint32(16, true);
  const mvdsLoc = avdpView.getUint32(20, true);
  const rvdsLen = avdpView.getUint32(24, true);
  const rvdsLoc = avdpView.getUint32(28, true);

  const readVds = async (loc, len) => {
    if (len === 0 || len > 1024 * 1024) return null;
    const pvdList = [];
    const partitions = new Map();
    let lvd = null;

    const sectorCount = Math.ceil(len / 2048);
    for (let i = 0; i < sectorCount; i++) {
      const pos = (loc + i) * rawSectorSize + userDataOffset;
      if (pos + 512 > reader.size) break;
      const secBuf = await reader.read(pos, Math.min(2048, reader.size - pos));
      const tagId = getTagId(secBuf, 0);
      if (tagId === 8 || tagId === 0) break;

      const dv = new DataView(secBuf.buffer, secBuf.byteOffset, secBuf.byteLength);
      if (tagId === 1) {
        const volId = decodeDString(secBuf, 24, 32);
        pvdList.push(volId);
      } else if (tagId === 5) {
        const partNum = dv.getUint16(22, true);
        const startLoc = dv.getUint32(188, true);
        const partLen = dv.getUint32(192, true);
        partitions.set(partNum, { partNum, startLoc, partLen });
      } else if (tagId === 6) {
        const volumeLabel = decodeDString(secBuf, 84, 128);
        let blockSize = dv.getUint32(212, true);
        if (blockSize !== 512 && blockSize !== 1024 && blockSize !== 2048 && blockSize !== 4096) {
          blockSize = 2048;
        }
        const fsdAd = parseLongAD(secBuf, 248);
        const mapTableLength = dv.getUint32(264, true);
        const numMaps = dv.getUint32(268, true);
        const maps = [];
        let mp = 440;
        const mapEnd = Math.min(secBuf.length, 440 + mapTableLength);
        for (let m = 0; m < numMaps && mp + 2 <= mapEnd; m++) {
          const mapType = secBuf[mp];
          const mapLen = secBuf[mp + 1];
          if (mapLen < 2 || mp + mapLen > secBuf.length) break;
          if (mapType === 1 && mapLen >= 6) {
            const partNum = dv.getUint16(mp + 4, true);
            maps.push({ type: 1, partNum });
          } else if (mapType === 2 && mapLen >= 64) {
            const typeId = ASCII_DECODER.decode(secBuf.subarray(mp + 4, mp + 28));
            const partNum = dv.getUint16(mp + 38, true);
            if (typeId.includes('*UDF Metadata Partition')) {
              maps.push({
                type: 'metadata',
                partNum,
                metadataFileLoc: dv.getUint32(mp + 40, true),
                metadataMirrorLoc: dv.getUint32(mp + 44, true),
              });
            } else {
              maps.push({ type: 'other2', partNum, typeId });
            }
          }
          mp += mapLen;
        }
        lvd = { volumeLabel, blockSize, fsdAd, maps };
      }
    }

    if (!lvd || partitions.size === 0) return null;
    return {
      volumeLabel: lvd.volumeLabel || pvdList[0] || 'UDF_VOLUME',
      blockSize: lvd.blockSize,
      fsdAd: lvd.fsdAd,
      maps: lvd.maps,
      partitions,
    };
  };

  const vds = (await readVds(mvdsLoc, mvdsLen)) || (await readVds(rvdsLoc, rvdsLen));
  if (!vds) return null;

  const hasMetadataMap = vds.maps.some((m) => m.type === 'metadata');
  const fsLabel = hasMetadataMap ? 'UDF 2.50+ (Metadata)' : foundNsr || 'UDF (ECMA-167)';

  return {
    filesystem: fsLabel,
    rawSectorSize,
    userDataOffset,
    ...vds,
  };
}

/**
 * Parse full file & directory tree from a probed UDF volume.
 * @param {{ size: number, read: (offset: number, length: number) => Promise<Uint8Array> }} reader
 * @param {NonNullable<Awaited<ReturnType<typeof probeUdf>>>} probe
 */
export async function parseUdfTree(reader, probe) {
  const { rawSectorSize, userDataOffset, blockSize, partitions, maps, fsdAd } = probe;
  const isSimple2048 = rawSectorSize === 2048 && userDataOffset === 0 && blockSize === 2048;

  const readPhysicalSectorBytes = async (physSector, length) => {
    if (isSimple2048) {
      const start = physSector * 2048;
      const avail = Math.max(0, Math.min(length, reader.size - start));
      return avail > 0 ? reader.read(start, avail) : new Uint8Array(0);
    }
    const out = new Uint8Array(length);
    let written = 0;
    let curSec = physSector;
    while (written < length) {
      const pos = curSec * rawSectorSize + userDataOffset;
      if (pos >= reader.size) break;
      const toRead = Math.min(blockSize, length - written, reader.size - pos);
      if (toRead <= 0) break;
      const chunk = await reader.read(pos, toRead);
      out.set(chunk, written);
      written += chunk.length;
      curSec++;
      if (chunk.length < toRead) break;
    }
    return written === length ? out : out.subarray(0, written);
  };

  // Build metadata partition extent table if a Type 2 Metadata Partition exists
  const metadataExtentsByPartRef = new Map();

  const resolvePhysicalBlock = (partRefNum, lbn) => {
    const map = maps[partRefNum];
    if (!map) return null;
    if (map.type === 'metadata' && metadataExtentsByPartRef.has(partRefNum)) {
      const table = metadataExtentsByPartRef.get(partRefNum);
      const targetByte = lbn * blockSize;
      for (const seg of table) {
        if (targetByte >= seg.logicalStart && targetByte < seg.logicalEnd) {
          const deltaBlocks = Math.floor((targetByte - seg.logicalStart) / blockSize);
          return seg.physStartSector + deltaBlocks;
        }
      }
      return null;
    }
    const part = partitions.get(map.partNum);
    if (!part) return null;
    return part.startLoc + lbn;
  };

  const readLogicalBlockBytes = async (partRefNum, lbn, length) => {
    const physSec = resolvePhysicalBlock(partRefNum, lbn);
    if (physSec === null) {
      throw new Error(`Unable to resolve UDF block (${partRefNum}, ${lbn}).`);
    }
    return readPhysicalSectorBytes(physSec, length);
  };

  const parseFileEntryExtents = async (feBuf, defaultPartRefNum) => {
    const tagId = getTagId(feBuf, 0);
    if (tagId !== 261 && tagId !== 266) {
      throw new Error(`Expected UDF File Entry (261/266), got tag ${tagId}.`);
    }
    const dv = new DataView(feBuf.buffer, feBuf.byteOffset, feBuf.byteLength);
    const fileType = feBuf[27];
    const icbFlags = dv.getUint16(34, true);
    const adType = icbFlags & 0x07;
    const infoLength = Number(dv.getBigUint64(56, true));
    const mtime = parseUdfTimestamp(feBuf, tagId === 266 ? 112 : 104);

    const eaLen = dv.getUint32(tagId === 266 ? 208 : 168, true);
    const adLen = dv.getUint32(tagId === 266 ? 212 : 172, true);
    const adStart = (tagId === 266 ? 216 : 176) + eaLen;

    if (adType === 3) {
      const inlineLen = Math.min(infoLength, adLen, Math.max(0, feBuf.length - adStart));
      return {
        fileType,
        size: infoLength,
        mtime,
        inlineData: feBuf.slice(adStart, adStart + inlineLen),
        extents: [],
      };
    }

    const extents = [];
    let remainingInfo = infoLength;
    let curBuf = feBuf.subarray(adStart, Math.min(feBuf.length, adStart + adLen));
    let curPartRef = defaultPartRefNum;
    let chainCount = 0;

    while (chainCount < MAX_AD_CHAINS) {
      let nextChain = null;
      let p = 0;
      const step = adType === 0 ? 8 : adType === 1 ? 16 : 20;

      while (p + step <= curBuf.length && remainingInfo > 0) {
        const adv = new DataView(curBuf.buffer, curBuf.byteOffset + p, step);
        const lenWithFlags = adv.getUint32(0, true);
        const extType = (lenWithFlags >>> 30) & 0x03;
        const extBytes = lenWithFlags & 0x3fffffff;

        if (extBytes === 0 && extType === 0) {
          p += step;
          break;
        }

        let extLbn = 0;
        let extPart = curPartRef;
        if (adType === 0) {
          extLbn = adv.getUint32(4, true);
        } else if (adType === 1) {
          extLbn = adv.getUint32(4, true);
          extPart = adv.getUint16(8, true);
        } else if (adType === 2) {
          extLbn = adv.getUint32(12, true);
          extPart = adv.getUint16(16, true);
        }

        if (extType === 3) {
          nextChain = { partRefNum: extPart, lbn: extLbn, length: extBytes };
          break;
        }

        const clamped = Math.min(extBytes, remainingInfo);
        if (extType === 0) {
          extents.push({ sparse: false, partRefNum: extPart, lbn: extLbn, length: clamped });
        } else {
          // Sparse / unrecorded extent -> zero bytes
          extents.push({ sparse: true, length: clamped });
        }
        remainingInfo -= clamped;
        p += step;
      }

      if (!nextChain) break;
      const aedBuf = await readLogicalBlockBytes(nextChain.partRefNum, nextChain.lbn, Math.max(nextChain.length, blockSize));
      if (getTagId(aedBuf, 0) !== 258) break;
      const aedView = new DataView(aedBuf.buffer, aedBuf.byteOffset, aedBuf.byteLength);
      const nextAdLen = aedView.getUint32(20, true);
      curBuf = aedBuf.subarray(24, Math.min(aedBuf.length, 24 + nextAdLen));
      curPartRef = nextChain.partRefNum;
      chainCount++;
    }

    return { fileType, size: infoLength, mtime, inlineData: null, extents };
  };

  // Initialize any Type 2 Metadata Partition maps (UDF 2.50+)
  for (let idx = 0; idx < maps.length; idx++) {
    const m = maps[idx];
    if (m.type !== 'metadata') continue;
    const part = partitions.get(m.partNum);
    if (!part) continue;

    let metaFe = await readPhysicalSectorBytes(part.startLoc + m.metadataFileLoc, blockSize);
    if (getTagId(metaFe, 0) !== 261 && getTagId(metaFe, 0) !== 266) {
      metaFe = await readPhysicalSectorBytes(part.startLoc + m.metadataMirrorLoc, blockSize);
    }
    if (getTagId(metaFe, 0) !== 261 && getTagId(metaFe, 0) !== 266) continue;

    const parsedMeta = await parseFileEntryExtents(metaFe, idx);
    const segments = [];
    let logicalCursor = 0;
    for (const ex of parsedMeta.extents) {
      if (!ex.sparse) {
        segments.push({
          logicalStart: logicalCursor,
          logicalEnd: logicalCursor + ex.length,
          physStartSector: part.startLoc + ex.lbn,
        });
      }
      logicalCursor += ex.length;
    }
    metadataExtentsByPartRef.set(idx, segments);
  }

  const readParsedPayload = async (parsed) => {
    if (parsed.inlineData) return parsed.inlineData;
    const out = new Uint8Array(parsed.size);
    let offset = 0;
    for (const ex of parsed.extents) {
      if (offset >= out.length) break;
      const take = Math.min(ex.length, out.length - offset);
      if (ex.sparse) {
        offset += take;
        continue;
      }
      const chunk = await readLogicalBlockBytes(ex.partRefNum, ex.lbn, take);
      out.set(chunk.subarray(0, take), offset);
      offset += take;
    }
    return out;
  };

  const toPhysicalExtents = (parsed) => {
    if (parsed.inlineData) return { inlineData: parsed.inlineData, extents: [] };
    const physRanges = [];
    for (const ex of parsed.extents) {
      if (ex.sparse) {
        physRanges.push({ sparse: true, length: ex.length });
        continue;
      }
      const physStartSector = resolvePhysicalBlock(ex.partRefNum, ex.lbn);
      if (physStartSector === null) {
        throw new Error(`Missing UDF partition mapping for extent (${ex.partRefNum}, ${ex.lbn}).`);
      }
      if (isSimple2048) {
        const offset = physStartSector * 2048;
        const safeLen = Math.max(0, Math.min(ex.length, reader.size - offset));
        if (safeLen > 0) physRanges.push({ offset, length: safeLen });
      } else {
        let rem = ex.length;
        let curSec = physStartSector;
        while (rem > 0) {
          const offset = curSec * rawSectorSize + userDataOffset;
          if (offset >= reader.size) break;
          const len = Math.min(blockSize, rem, reader.size - offset);
          if (len <= 0) break;
          physRanges.push({ offset, length: len });
          rem -= len;
          curSec++;
        }
      }
    }
    return { inlineData: null, extents: physRanges };
  };

  // Read File Set Descriptor (FSD)
  const fsdBuf = await readLogicalBlockBytes(fsdAd.partRefNum, fsdAd.lbn, blockSize);
  if (getTagId(fsdBuf, 0) !== 256) {
    throw new Error('UDF File Set Descriptor (tag 256) not found.');
  }
  const rootIcb = parseLongAD(fsdBuf, 400);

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

  async function walkUdfDir(icb, prefixPath, depth, ancestorIcbKeys) {
    if (depth > MAX_DIR_DEPTH) {
      throw new Error(`UDF directory depth exceeded limit (${MAX_DIR_DEPTH}).`);
    }
    const icbKey = `${icb.partRefNum}:${icb.lbn}`;
    if (ancestorIcbKeys.has(icbKey)) return;
    const nextAncestors = new Set(ancestorIcbKeys);
    nextAncestors.add(icbKey);

    const feBuf = await readLogicalBlockBytes(icb.partRefNum, icb.lbn, blockSize);
    const parsedDir = await parseFileEntryExtents(feBuf, icb.partRefNum);
    if (parsedDir.fileType !== 4) return;

    const dirBytes = await readParsedPayload(parsedDir);
    let pos = 0;

    while (pos + 38 <= dirBytes.length) {
      if (entries.length >= MAX_ENTRIES) {
        throw new Error(`Archive entry count exceeded limit (${MAX_ENTRIES}).`);
      }

      const tagId = getTagId(dirBytes, pos);
      if (tagId !== 257) break;

      const dv = new DataView(dirBytes.buffer, dirBytes.byteOffset + pos, dirBytes.length - pos);
      const characteristics = dirBytes[pos + 18];
      const fileIdLen = dirBytes[pos + 19];
      const childIcb = parseLongAD(dirBytes, pos + 20);
      const implUseLen = dv.getUint16(36, true);

      const fidTotalLen = Math.ceil((38 + implUseLen + fileIdLen) / 4) * 4;
      const nameStart = pos + 38 + implUseLen;
      const nameEnd = Math.min(dirBytes.length, nameStart + fileIdLen);
      pos += fidTotalLen;

      const isDeleted = (characteristics & 0x04) !== 0;
      const isParent = (characteristics & 0x08) !== 0;
      const isDir = (characteristics & 0x02) !== 0;
      if (isDeleted || isParent || fileIdLen === 0) continue;

      const name = decodeOstaCS0(dirBytes.subarray(nameStart, nameEnd));
      if (!name || name === '.' || name === '..') continue;

      if (isDir) {
        const dirPath = sanitizeArchivePath(prefixPath ? `${prefixPath}/${name}` : name);
        if (!dirPath) continue;
        const childFeBuf = await readLogicalBlockBytes(childIcb.partRefNum, childIcb.lbn, blockSize);
        const childParsed = await parseFileEntryExtents(childFeBuf, childIcb.partRefNum);
        entries.push({
          path: dirPath,
          name,
          isDirectory: true,
          isSymlink: false,
          size: 0,
          mtime: childParsed.mtime,
          posixMode: 0o40755,
          extents: [],
        });
        await walkUdfDir(childIcb, dirPath, depth + 1, nextAncestors);
      } else {
        const childFeBuf = await readLogicalBlockBytes(childIcb.partRefNum, childIcb.lbn, blockSize);
        const childParsed = await parseFileEntryExtents(childFeBuf, childIcb.partRefNum);
        const filePath = sanitizeArchivePath(prefixPath ? `${prefixPath}/${name}` : name);
        if (!filePath) continue;
        const uniquePath = makeUniquePath(filePath);
        const isSymlink = childParsed.fileType === 12;
        const payload = toPhysicalExtents(childParsed);

        entries.push({
          path: uniquePath,
          name,
          isDirectory: false,
          isSymlink,
          inlineData: payload.inlineData,
          size: childParsed.size,
          mtime: childParsed.mtime,
          posixMode: isSymlink ? 0o120777 : 0o100644,
          extents: payload.extents,
        });
      }
    }
  }

  await walkUdfDir(rootIcb, '', 0, new Set());

  return {
    filesystem: probe.filesystem,
    volumeLabel: probe.volumeLabel || 'UDF_IMAGE',
    blockSize,
    entries,
  };
}
