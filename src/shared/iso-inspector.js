import { validateIsoSize, ZIP32_MAX_ENTRIES, ZIP32_MAX_UINT32 } from './constants.js';
import { probeIso9660, parseIso9660Tree } from './iso9660.js';
import { probeUdf, parseUdfTree } from './udf.js';

/**
 * Inspect an ISO image and extract the optimal filesystem tree (or a caller-requested view).
 * Validates the 100 GB maximum limit first.
 *
 * @param {{ size: number, read: (offset: number, length: number) => Promise<Uint8Array> }} reader
 * @param {{ filesystemPreference?: 'auto' | 'udf' | 'rockridge' | 'joliet' | 'iso9660' }} [options]
 */
export async function inspectIsoImage(reader, options = {}) {
  const sizeCheck = validateIsoSize(reader.size);
  if (!sizeCheck.ok) {
    const err = new Error(sizeCheck.message);
    err.code = sizeCheck.code;
    throw err;
  }

  const [isoProbe, udfProbe] = await Promise.all([
    probeIso9660(reader).catch(() => null),
    probeUdf(reader).catch(() => null),
  ]);

  if (!isoProbe && !udfProbe) {
    const err = new Error(
      'Unrecognized image format: neither ISO 9660 (CD001) nor UDF (BEA01/NSR02/NSR03/AVDP) descriptors were found.'
    );
    err.code = 'INVALID_ISO';
    throw err;
  }

  const availableViews = [];
  if (udfProbe) {
    availableViews.push({ id: 'udf', label: udfProbe.filesystem });
  }
  if (isoProbe?.hasRockRidge) {
    availableViews.push({ id: 'rockridge', label: 'ISO 9660 + Rock Ridge' });
  }
  if (isoProbe?.jolietInfo) {
    availableViews.push({ id: 'joliet', label: `ISO 9660 + Joliet (Level ${isoProbe.jolietLevel})` });
  }
  if (isoProbe?.primaryInfo) {
    availableViews.push({ id: 'iso9660', label: 'ISO 9660 (Base)' });
  }

  const pref = options.filesystemPreference || 'auto';
  let parsedTree = null;
  let activeView = pref;

  if (pref === 'udf' && udfProbe) {
    parsedTree = await parseUdfTree(reader, udfProbe);
  } else if ((pref === 'rockridge' || pref === 'joliet' || pref === 'iso9660') && isoProbe) {
    parsedTree = await parseIso9660Tree(reader, isoProbe, { mode: pref });
  } else if (udfProbe && isoProbe) {
    // Auto-select between UDF and ISO 9660:
    // Windows & Blu-ray UDF-Bridge ISOs put a tiny README.TXT in ISO 9660 and the real files in UDF.
    // Hybrid ISOs with Rock Ridge or Joliet might match either, so compare cleanly!
    let udfTree = null;
    try {
      udfTree = await parseUdfTree(reader, udfProbe);
    } catch {
      udfTree = null;
    }

    if (udfTree && udfTree.entries.length > 0) {
      const isoTree = await parseIso9660Tree(reader, isoProbe, { mode: 'auto' });
      const udfBytes = udfTree.entries.reduce((sum, e) => sum + e.size, 0);
      const isoBytes = isoTree.entries.reduce((sum, e) => sum + e.size, 0);

      // Prefer UDF if ISO 9660 looks like a bridge stub OR UDF holds larger/more complete files (>4GB support)
      if (udfBytes > isoBytes || udfTree.entries.length > isoTree.entries.length) {
        parsedTree = udfTree;
        activeView = 'udf';
      } else {
        parsedTree = isoTree;
        activeView = isoProbe.hasRockRidge ? 'rockridge' : isoProbe.jolietInfo ? 'joliet' : 'iso9660';
      }
    } else {
      parsedTree = await parseIso9660Tree(reader, isoProbe, { mode: 'auto' });
      activeView = isoProbe.hasRockRidge ? 'rockridge' : isoProbe.jolietInfo ? 'joliet' : 'iso9660';
    }
  } else if (udfProbe) {
    parsedTree = await parseUdfTree(reader, udfProbe);
    activeView = 'udf';
  } else {
    parsedTree = await parseIso9660Tree(reader, isoProbe, { mode: 'auto' });
    activeView = isoProbe.hasRockRidge ? 'rockridge' : isoProbe.jolietInfo ? 'joliet' : 'iso9660';
  }

  let fileCount = 0;
  let folderCount = 0;
  let totalUncompressedBytes = 0;
  let largestFileBytes = 0;

  for (const entry of parsedTree.entries) {
    if (entry.isDirectory) {
      folderCount++;
    } else {
      fileCount++;
      totalUncompressedBytes += entry.size;
      if (entry.size > largestFileBytes) {
        largestFileBytes = entry.size;
      }
    }
  }

  const requiresZip64 =
    parsedTree.entries.length >= ZIP32_MAX_ENTRIES ||
    totalUncompressedBytes >= ZIP32_MAX_UINT32 ||
    largestFileBytes >= ZIP32_MAX_UINT32 ||
    reader.size >= ZIP32_MAX_UINT32;

  return {
    isoSizeBytes: reader.size,
    filesystem: parsedTree.filesystem,
    activeView,
    availableViews,
    volumeLabel: parsedTree.volumeLabel,
    blockSize: parsedTree.blockSize,
    fileCount,
    folderCount,
    totalUncompressedBytes,
    largestFileBytes,
    requiresZip64,
    entries: parsedTree.entries,
  };
}
