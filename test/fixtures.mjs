/**
 * Programmatic ISO 9660, Joliet, Rock Ridge, Multi-Extent, and UDF test fixture builders.
 * Works purely in-memory with zero external tools and supports virtual sparse sizes > 4 GB / 100 GB!
 */

const SECTOR = 2048;

function writeAscii(buf, offset, str, totalLen) {
  for (let i = 0; i < totalLen; i++) {
    buf[offset + i] = i < str.length ? str.charCodeAt(i) : 0x20;
  }
}

function writeBothEndian32(dv, offset, val) {
  dv.setUint32(offset, val >>> 0, true);
  dv.setUint32(offset + 4, val >>> 0, false);
}

function writeBothEndian16(dv, offset, val) {
  dv.setUint16(offset, val & 0xffff, true);
  dv.setUint16(offset + 2, val & 0xffff, false);
}

function encodeUtf16BE(str) {
  const out = new Uint8Array(str.length * 2);
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    out[i * 2] = (code >>> 8) & 0xff;
    out[i * 2 + 1] = code & 0xff;
  }
  return out;
}

function buildIsoDirRecord({
  extentLBA,
  dataLength,
  isDir = false,
  isMultiExtent = false,
  fileIdBytes,
  sysUseBytes = new Uint8Array(0),
}) {
  const pad = fileIdBytes.length % 2 === 0 ? 1 : 0;
  const totalLen = 33 + fileIdBytes.length + pad + sysUseBytes.length;
  const rec = new Uint8Array(totalLen);
  const dv = new DataView(rec.buffer);

  rec[0] = totalLen;
  rec[1] = 0;
  writeBothEndian32(dv, 2, extentLBA);
  writeBothEndian32(dv, 10, dataLength);

  // Recording date: 2026-12-24 10:30:00 UTC
  rec[18] = 126;
  rec[19] = 12;
  rec[20] = 24;
  rec[21] = 10;
  rec[22] = 30;
  rec[23] = 0;
  rec[24] = 0;

  let flags = 0;
  if (isDir) flags |= 0x02;
  if (isMultiExtent) flags |= 0x80;
  rec[25] = flags;
  writeBothEndian16(dv, 28, 1); // volume sequence number
  rec[32] = fileIdBytes.length;
  rec.set(fileIdBytes, 33);
  if (sysUseBytes.length > 0) {
    rec.set(sysUseBytes, 33 + fileIdBytes.length + pad);
  }
  return rec;
}

function packRecordsIntoSector(records) {
  const sec = new Uint8Array(SECTOR);
  let pos = 0;
  for (const r of records) {
    if (pos + r.length > SECTOR) {
      throw new Error('Test fixture directory exceeded 1 sector');
    }
    sec.set(r, pos);
    pos += r.length;
  }
  return sec;
}

/**
 * Create a virtual sparse RandomAccessReader backed by sector overrides + virtual size.
 * Allows testing 4+ GB multi-extent ISOs and 100 GB boundary images without allocating 100 GB RAM!
 */
export function createSparseIsoReader(totalSize, sectorsMap, fallbackByte = 0) {
  return {
    size: totalSize,
    async read(offset, length) {
      const end = Math.min(totalSize, offset + length);
      if (end <= offset) return new Uint8Array(0);
      const out = new Uint8Array(end - offset);
      if (fallbackByte !== 0) out.fill(fallbackByte);

      const startSec = Math.floor(offset / SECTOR);
      const endSec = Math.floor((end - 1) / SECTOR);

      for (let sec = startSec; sec <= endSec; sec++) {
        const data = sectorsMap.get(sec);
        if (!data) continue;
        const secStart = sec * SECTOR;
        const copyStart = Math.max(offset, secStart);
        const copyEnd = Math.min(end, secStart + data.length);
        if (copyEnd > copyStart) {
          out.set(
            data.subarray(copyStart - secStart, copyEnd - secStart),
            copyStart - offset
          );
        }
      }
      return out;
    },
  };
}

/**
 * Build a multi-filesystem ISO 9660 + Joliet + Rock Ridge fixture image in memory.
 */
export function buildSyntheticIso9660({
  includeJoliet = true,
  includeRockRidge = true,
  includeMultiExtent = false,
} = {}) {
  const sectors = new Map();

  // Sector 16: Primary Volume Descriptor
  const pvd = new Uint8Array(SECTOR);
  const pvdDv = new DataView(pvd.buffer);
  pvd[0] = 1;
  writeAscii(pvd, 1, 'CD001', 5);
  pvd[6] = 1;
  writeAscii(pvd, 40, 'TEST_ISO_VOL', 32);
  writeBothEndian32(pvdDv, 80, 40);
  writeBothEndian16(pvdDv, 120, 1);
  writeBothEndian16(pvdDv, 124, 1);
  writeBothEndian16(pvdDv, 128, SECTOR);

  const rootDirLba = 20;
  const rootRecordPvd = buildIsoDirRecord({
    extentLBA: rootDirLba,
    dataLength: SECTOR,
    isDir: true,
    fileIdBytes: new Uint8Array([0x00]),
  });
  pvd.set(rootRecordPvd, 156);
  sectors.set(16, pvd);

  let nextDescSec = 17;

  // Sector 17: Joliet SVD
  const jolietRootLba = 24;
  if (includeJoliet) {
    const svd = new Uint8Array(SECTOR);
    const svdDv = new DataView(svd.buffer);
    svd[0] = 2;
    writeAscii(svd, 1, 'CD001', 5);
    svd[6] = 1;
    const labelU16 = encodeUtf16BE('Joliet Volume ✓');
    svd.set(labelU16, 40);
    writeBothEndian32(svdDv, 80, 40);
    // Joliet Level 3 escape sequence: 25 2F 45
    svd[88] = 0x25;
    svd[89] = 0x2f;
    svd[90] = 0x45;
    writeBothEndian16(svdDv, 120, 1);
    writeBothEndian16(svdDv, 124, 1);
    writeBothEndian16(svdDv, 128, SECTOR);
    svd.set(
      buildIsoDirRecord({
        extentLBA: jolietRootLba,
        dataLength: SECTOR,
        isDir: true,
        fileIdBytes: new Uint8Array([0x00]),
      }),
      156
    );
    sectors.set(nextDescSec++, svd);
  }

  // Terminator descriptor
  const term = new Uint8Array(SECTOR);
  term[0] = 255;
  writeAscii(term, 1, 'CD001', 5);
  term[6] = 1;
  sectors.set(nextDescSec++, term);

  // File contents
  const helloBytes = new TextEncoder().encode('Hello from ISO9660 + RockRidge/Joliet!');
  const helloSec = new Uint8Array(SECTOR);
  helloSec.set(helloBytes, 0);
  sectors.set(28, helloSec);

  const nestedBytes = new TextEncoder().encode('Nested file payload content 1234567890');
  const nestedSec = new Uint8Array(SECTOR);
  nestedSec.set(nestedBytes, 0);
  sectors.set(29, nestedSec);

  // Rock Ridge SP + NM helpers
  const spEntry = new Uint8Array([0x53, 0x50, 7, 1, 0xbe, 0xef, 0]);
  const makeNm = (str) => {
    const nb = new TextEncoder().encode(str);
    const out = new Uint8Array(5 + nb.length);
    out[0] = 0x4e; // N
    out[1] = 0x4d; // M
    out[2] = out.length;
    out[3] = 1;
    out[4] = 0;
    out.set(nb, 5);
    return out;
  };

  // Root directory (Primary / Rock Ridge) at sector 20, subdir at sector 21
  const subDirLba = 21;
  const pvdRootRecords = [
    buildIsoDirRecord({
      extentLBA: rootDirLba,
      dataLength: SECTOR,
      isDir: true,
      fileIdBytes: new Uint8Array([0x00]),
      sysUseBytes: includeRockRidge ? spEntry : new Uint8Array(0),
    }),
    buildIsoDirRecord({
      extentLBA: rootDirLba,
      dataLength: SECTOR,
      isDir: true,
      fileIdBytes: new Uint8Array([0x01]),
    }),
    buildIsoDirRecord({
      extentLBA: subDirLba,
      dataLength: SECTOR,
      isDir: true,
      fileIdBytes: new TextEncoder().encode('DOCS'),
      sysUseBytes: includeRockRidge ? makeNm('Documents Folder') : new Uint8Array(0),
    }),
    buildIsoDirRecord({
      extentLBA: 28,
      dataLength: helloBytes.length,
      fileIdBytes: new TextEncoder().encode('HELLO.TXT;1'),
      sysUseBytes: includeRockRidge ? makeNm('hello-world-unicode-✓.txt') : new Uint8Array(0),
    }),
  ];

  if (includeMultiExtent) {
    // Multi-extent file spanning 2 sectors (part1 at LBA 30, part2 at LBA 31)
    const p1 = new Uint8Array(SECTOR).fill(0x41); // 'A'
    const p2 = new Uint8Array(SECTOR);
    p2.fill(0x42, 0, 128); // 'B' x 128
    sectors.set(30, p1);
    sectors.set(31, p2);

    pvdRootRecords.push(
      buildIsoDirRecord({
        extentLBA: 30,
        dataLength: SECTOR,
        isMultiExtent: true,
        fileIdBytes: new TextEncoder().encode('BIG.BIN;1'),
        sysUseBytes: includeRockRidge ? makeNm('multi-extent.bin') : new Uint8Array(0),
      }),
      buildIsoDirRecord({
        extentLBA: 31,
        dataLength: 128,
        isMultiExtent: false,
        fileIdBytes: new TextEncoder().encode('BIG.BIN;1'),
        sysUseBytes: includeRockRidge ? makeNm('multi-extent.bin') : new Uint8Array(0),
      })
    );
  }

  sectors.set(rootDirLba, packRecordsIntoSector(pvdRootRecords));

  // Subdir at sector 21
  sectors.set(
    subDirLba,
    packRecordsIntoSector([
      buildIsoDirRecord({ extentLBA: subDirLba, dataLength: SECTOR, isDir: true, fileIdBytes: new Uint8Array([0x00]) }),
      buildIsoDirRecord({ extentLBA: rootDirLba, dataLength: SECTOR, isDir: true, fileIdBytes: new Uint8Array([0x01]) }),
      buildIsoDirRecord({
        extentLBA: 29,
        dataLength: nestedBytes.length,
        fileIdBytes: new TextEncoder().encode('README.MD;1'),
        sysUseBytes: includeRockRidge ? makeNm('Nested Readme.md') : new Uint8Array(0),
      }),
    ])
  );

  // Joliet directory tree at sector 24 & 25
  if (includeJoliet) {
    const jolietSubLba = 25;
    sectors.set(
      jolietRootLba,
      packRecordsIntoSector([
        buildIsoDirRecord({ extentLBA: jolietRootLba, dataLength: SECTOR, isDir: true, fileIdBytes: new Uint8Array([0x00]) }),
        buildIsoDirRecord({ extentLBA: jolietRootLba, dataLength: SECTOR, isDir: true, fileIdBytes: new Uint8Array([0x01]) }),
        buildIsoDirRecord({
          extentLBA: jolietSubLba,
          dataLength: SECTOR,
          isDir: true,
          fileIdBytes: encodeUtf16BE('Joliet Docs'),
        }),
        buildIsoDirRecord({
          extentLBA: 28,
          dataLength: helloBytes.length,
          fileIdBytes: encodeUtf16BE('Joliet Hello.txt;1'),
        }),
      ])
    );
    sectors.set(
      jolietSubLba,
      packRecordsIntoSector([
        buildIsoDirRecord({ extentLBA: jolietSubLba, dataLength: SECTOR, isDir: true, fileIdBytes: new Uint8Array([0x00]) }),
        buildIsoDirRecord({ extentLBA: jolietRootLba, dataLength: SECTOR, isDir: true, fileIdBytes: new Uint8Array([0x01]) }),
        buildIsoDirRecord({
          extentLBA: 29,
          dataLength: nestedBytes.length,
          fileIdBytes: encodeUtf16BE('Nested Joliet.md;1'),
        }),
      ])
    );
  }

  // Raw buffer of 35 sectors (71,680 bytes)
  const totalSectors = 35;
  const img = new Uint8Array(totalSectors * SECTOR);
  for (const [sec, data] of sectors.entries()) {
    img.set(data, sec * SECTOR);
  }
  return img;
}

/**
 * Build a minimal compliant UDF 1.02 (ECMA-167) image in memory with inline & extent files.
 */
export function buildSyntheticUdfImage() {
  const totalSectors = 300;
  const img = new Uint8Array(totalSectors * SECTOR);

  const writeTag = (buf, offset, tagId, tagLoc) => {
    const dv = new DataView(buf.buffer, buf.byteOffset + offset, 16);
    dv.setUint16(0, tagId, true);
    dv.setUint16(2, 2, true);
    dv.setUint32(12, tagLoc, true);
  };

  const writeDString = (buf, offset, fieldLen, str) => {
    const utf8 = new TextEncoder().encode(str);
    buf[offset] = 8;
    const copyLen = Math.min(utf8.length, fieldLen - 2);
    buf.set(utf8.subarray(0, copyLen), offset + 1);
    buf[offset + fieldLen - 1] = copyLen + 1;
  };

  const writeLongAd = (buf, offset, len, lbn, partRefNum = 0) => {
    const dv = new DataView(buf.buffer, buf.byteOffset + offset, 16);
    dv.setUint32(0, len >>> 0, true);
    dv.setUint32(4, lbn >>> 0, true);
    dv.setUint16(8, partRefNum, true);
  };

  // Volume Recognition Sequence at sectors 16..18
  for (const [sec, sig] of [[16, 'BEA01'], [17, 'NSR02'], [18, 'TEA01']]) {
    const off = sec * SECTOR;
    img[off] = 0;
    writeAscii(img, off + 1, sig, 5);
    img[off + 6] = 1;
  }

  // AVDP at sector 256 -> MVDS at sector 32 (len 4 sectors)
  {
    const off = 256 * SECTOR;
    writeTag(img, off, 2, 256);
    const dv = new DataView(img.buffer, off);
    dv.setUint32(16, 4 * SECTOR, true); // MVDS length
    dv.setUint32(20, 32, true); // MVDS location
  }

  // MVDS: sector 32 PVD (tag 1), sector 33 Partition (tag 5, starts at sector 64), sector 34 LVD (tag 6), sector 35 Terminating (tag 8)
  {
    const off = 32 * SECTOR;
    writeTag(img, off, 1, 32);
    writeDString(img, off + 24, 32, 'UDF_TEST_DISC');
  }
  {
    const off = 33 * SECTOR;
    writeTag(img, off, 5, 33);
    const dv = new DataView(img.buffer, off);
    dv.setUint16(22, 0, true); // partition number 0
    dv.setUint32(188, 64, true); // partitionStartingLocation = sector 64
    dv.setUint32(192, 180, true); // length
  }
  {
    const off = 34 * SECTOR;
    writeTag(img, off, 6, 34);
    const dv = new DataView(img.buffer, off);
    writeDString(img, off + 84, 128, 'UDF_LOGICAL_VOL');
    dv.setUint32(212, SECTOR, true); // logical block size
    writeLongAd(img, off + 248, SECTOR, 0, 0); // FSD at partition lbn 0
    dv.setUint32(264, 6, true); // mapTableLength
    dv.setUint32(268, 1, true); // numberOfPartitionMaps
    img[off + 440] = 1; // Type 1 map
    img[off + 441] = 6;
    dv.setUint16(off + 444, 0, true); // partitionNumber 0
  }
  {
    const off = 35 * SECTOR;
    writeTag(img, off, 8, 35);
  }

  const partBase = 64 * SECTOR;

  // Partition LBN 0: File Set Descriptor (tag 256) -> Root ICB at LBN 1
  {
    const off = partBase + 0 * SECTOR;
    writeTag(img, off, 256, 0);
    writeLongAd(img, off + 400, SECTOR, 1, 0);
  }

  const makeFid = (name, lbn, isDir, isParent = false) => {
    const idBytes = name ? new TextEncoder().encode(name) : new Uint8Array(0);
    const cs0 = idBytes.length > 0 ? Uint8Array.from([8, ...idBytes]) : new Uint8Array(0);
    const totalLen = Math.ceil((38 + cs0.length) / 4) * 4;
    const fid = new Uint8Array(totalLen);
    writeTag(fid, 0, 257, 0);
    const dv = new DataView(fid.buffer);
    dv.setUint16(16, 1, true);
    let chars = 0;
    if (isDir) chars |= 0x02;
    if (isParent) chars |= 0x08;
    fid[18] = chars;
    fid[19] = cs0.length;
    writeLongAd(fid, 20, SECTOR, lbn, 0);
    dv.setUint16(36, 0, true);
    if (cs0.length > 0) fid.set(cs0, 38);
    return fid;
  };

  // Partition LBN 1: Root Directory File Entry (tag 261), data at LBN 2
  const rootFids = [
    makeFid('', 1, true, true),
    makeFid('udf-inline.txt', 3, false),
    makeFid('udf-extent.bin', 4, false),
  ];
  const rootDataLen = rootFids.reduce((s, f) => s + f.length, 0);
  {
    const off = partBase + 1 * SECTOR;
    writeTag(img, off, 261, 1);
    const dv = new DataView(img.buffer, off);
    img[off + 27] = 4; // directory
    dv.setUint16(34, 0, true); // short AD
    dv.setBigUint64(56, BigInt(rootDataLen), true);
    dv.setUint32(172, 8, true);
    dv.setUint32(176, rootDataLen, true);
    dv.setUint32(180, 2, true); // extent at LBN 2
  }
  {
    let cursor = partBase + 2 * SECTOR;
    for (const f of rootFids) {
      img.set(f, cursor);
      cursor += f.length;
    }
  }

  // Partition LBN 3: Inline File Entry (`udf-inline.txt`)
  const inlineText = new TextEncoder().encode('UDF inline payload works!');
  {
    const off = partBase + 3 * SECTOR;
    writeTag(img, off, 261, 3);
    const dv = new DataView(img.buffer, off);
    img[off + 27] = 5; // regular file
    dv.setUint16(34, 3, true); // AD type 3 = inline!
    dv.setBigUint64(56, BigInt(inlineText.length), true);
    dv.setUint32(172, inlineText.length, true);
    img.set(inlineText, off + 176);
  }

  // Partition LBN 4: Extent File Entry (`udf-extent.bin`) -> data at LBN 5
  const extData = new TextEncoder().encode('UDF external extent data payload!');
  {
    const off = partBase + 4 * SECTOR;
    writeTag(img, off, 261, 4);
    const dv = new DataView(img.buffer, off);
    img[off + 27] = 5;
    dv.setUint16(34, 0, true); // short AD
    dv.setBigUint64(56, BigInt(extData.length), true);
    dv.setUint32(172, 8, true);
    dv.setUint32(176, extData.length, true);
    dv.setUint32(180, 5, true); // LBN 5
  }
  {
    img.set(extData, partBase + 5 * SECTOR);
  }

  return img;
}
