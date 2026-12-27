import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_ISO_SIZE_BYTES, validateIsoSize } from '../src/shared/constants.js';
import { inspectIsoImage } from '../src/shared/iso-inspector.js';
import {
  buildSyntheticIso9660,
  buildSyntheticUdfImage,
  createSparseIsoReader,
} from './fixtures.mjs';

function bufferReader(buf) {
  return {
    size: buf.length,
    async read(offset, length) {
      return buf.subarray(offset, Math.min(buf.length, offset + length));
    },
  };
}

test('100 GB maximum limit boundary validation', () => {
  const exactMax = validateIsoSize(MAX_ISO_SIZE_BYTES);
  assert.equal(exactMax.ok, true);

  const decimal100Gb = validateIsoSize(100_000_000_000);
  assert.equal(decimal100Gb.ok, true);

  const oneByteOver = validateIsoSize(MAX_ISO_SIZE_BYTES + 1);
  assert.equal(oneByteOver.ok, false);
  assert.equal(oneByteOver.code, 'FILE_TOO_LARGE');

  const tooSmall = validateIsoSize(1024);
  assert.equal(tooSmall.ok, false);
  assert.equal(tooSmall.code, 'FILE_TOO_SMALL');
});

test('inspectIsoImage rejects non-ISO files clearly', async () => {
  const junk = new Uint8Array(64 * 1024).fill(0x55);
  await assert.rejects(
    () => inspectIsoImage(bufferReader(junk)),
    (err) => err.code === 'INVALID_ISO'
  );
});

test('ISO 9660 + Rock Ridge + Multi-Extent + Joliet view switching', async () => {
  const img = buildSyntheticIso9660({
    includeJoliet: true,
    includeRockRidge: true,
    includeMultiExtent: true,
  });

  // Auto mode selects Rock Ridge
  const rr = await inspectIsoImage(bufferReader(img), { filesystemPreference: 'auto' });
  assert.equal(rr.filesystem, 'ISO 9660 + Rock Ridge');
  assert.equal(rr.volumeLabel, 'TEST_ISO_VOL');
  assert.ok(rr.availableViews.some((v) => v.id === 'joliet'));
  assert.ok(rr.availableViews.some((v) => v.id === 'rockridge'));

  const paths = rr.entries.map((e) => e.path);
  assert.ok(paths.includes('Documents Folder'));
  assert.ok(paths.includes('Documents Folder/Nested Readme.md'));
  assert.ok(paths.includes('hello-world-unicode-✓.txt'));

  // Multi-extent file assembled cleanly
  const multi = rr.entries.find((e) => e.path === 'multi-extent.bin');
  assert.ok(multi);
  assert.equal(multi.size, 2048 + 128);
  assert.equal(multi.extents.length, 2);

  // Explicit Joliet mode
  const joliet = await inspectIsoImage(bufferReader(img), { filesystemPreference: 'joliet' });
  assert.equal(joliet.filesystem, 'ISO 9660 + Joliet (Level 3)');
  assert.equal(joliet.volumeLabel, 'Joliet Volume ✓');
  const jPaths = joliet.entries.map((e) => e.path);
  assert.ok(jPaths.includes('Joliet Docs/Nested Joliet.md'));
  assert.ok(jPaths.includes('Joliet Hello.txt'));
});

test('UDF (ECMA-167) parses inline and extent files accurately', async () => {
  const udfImg = buildSyntheticUdfImage();
  const inspected = await inspectIsoImage(bufferReader(udfImg));

  assert.match(inspected.filesystem, /UDF/);
  assert.equal(inspected.volumeLabel, 'UDF_LOGICAL_VOL');
  assert.equal(inspected.fileCount, 2);

  const inlineEntry = inspected.entries.find((e) => e.path === 'udf-inline.txt');
  assert.ok(inlineEntry);
  assert.equal(new TextDecoder().decode(inlineEntry.inlineData), 'UDF inline payload works!');

  const extEntry = inspected.entries.find((e) => e.path === 'udf-extent.bin');
  assert.ok(extEntry);
  assert.equal(extEntry.size, 33);
  const readBack = await bufferReader(udfImg).read(extEntry.extents[0].offset, extEntry.extents[0].length);
  assert.equal(new TextDecoder().decode(readBack), 'UDF external extent data payload!');
});

test('Supports inspecting virtual 95 GB ISO within 100 GB limit and rejects 105 GB ISO', async () => {
  const baseImg = buildSyntheticIso9660({ includeJoliet: false, includeRockRidge: true });
  const sectors = new Map();
  for (let s = 0; s < Math.floor(baseImg.length / 2048); s++) {
    sectors.set(s, baseImg.subarray(s * 2048, (s + 1) * 2048));
  }

  const size95Gb = 95 * 1024 * 1024 * 1024;
  const sparse95Gb = createSparseIsoReader(size95Gb, sectors);
  const ok95 = await inspectIsoImage(sparse95Gb);
  assert.equal(ok95.isoSizeBytes, size95Gb);
  assert.equal(ok95.requiresZip64, true);

  const size105Gb = 105 * 1024 * 1024 * 1024;
  const sparse105Gb = createSparseIsoReader(size105Gb, sectors);
  await assert.rejects(
    () => inspectIsoImage(sparse105Gb),
    (err) => err.code === 'FILE_TOO_LARGE'
  );
});
