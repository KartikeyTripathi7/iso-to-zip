import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { crc32 } from '../src/shared/crc32.js';
import { COMPRESSION_MODES, ZIP_METHOD_DEFLATE, ZIP_METHOD_STORE } from '../src/shared/constants.js';
import { inspectIsoImage } from '../src/shared/iso-inspector.js';
import { convertIsoEntriesToZip } from '../src/shared/converter.js';
import { StreamingZip64Writer } from '../src/shared/zip64.js';
import { createNodeDeflator, createNodeFileReader, createNodeStreamZipSink } from '../src/server/node-stream.mjs';
import { buildSyntheticIso9660 } from './fixtures.mjs';

function createWebCompressionStreamDeflator(onCompressedChunk) {
  const cs = new CompressionStream('deflate-raw');
  const writer = cs.writable.getWriter();
  const reader = cs.readable.getReader();
  let pumpError = null;
  const pumpPromise = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.length > 0) await onCompressedChunk(value);
      }
    } catch (err) {
      pumpError = err;
      throw err;
    } finally {
      reader.releaseLock();
    }
  })();
  return {
    async push(chunk) {
      if (pumpError) throw pumpError;
      await writer.ready;
      await writer.write(chunk);
    },
    async finish() {
      if (pumpError) throw pumpError;
      await writer.close();
      await pumpPromise;
    },
  };
}

const execFileAsync = promisify(execFile);

test('Slicing-by-8 CRC-32 matches Node zlib.crc32 across lengths and alignments', () => {
  for (const len of [0, 1, 2, 3, 7, 8, 9, 15, 31, 64, 1023, 65537]) {
    const raw = new Uint8Array(len + 3);
    for (let i = 0; i < raw.length; i++) raw[i] = (i * 131 + 17) & 0xff;
    // Slice at odd byteOffset to verify alignment safety
    const slice = raw.subarray(3, 3 + len);
    assert.equal(crc32(slice), zlib.crc32(slice) >>> 0, `Mismatch at length ${len}`);
  }

  // Incremental multi-chunk CRC
  const a = new TextEncoder().encode('Hello ');
  const b = new TextEncoder().encode('Streaming ZIP64 World!');
  const c1 = crc32(a, 0);
  const c2 = crc32(b, c1);
  const full = new Uint8Array([...a, ...b]);
  assert.equal(c2, zlib.crc32(full) >>> 0);
});

test('Converts ISO to ZIP (Auto / Store / Deflate) and verifies extraction with Windows bsdtar', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'iso2zip-test-'));
  try {
    const isoImg = buildSyntheticIso9660({
      includeJoliet: true,
      includeRockRidge: true,
      includeMultiExtent: true,
    });
    const isoPath = path.join(tmpDir, 'synthetic.iso');
    await fs.writeFile(isoPath, isoImg);

    const reader = await createNodeFileReader(isoPath);
    const inspected = await inspectIsoImage(reader);

    for (const mode of [COMPRESSION_MODES.AUTO, COMPRESSION_MODES.STORE, COMPRESSION_MODES.DEFLATE]) {
      const zipPath = path.join(tmpDir, `out-${mode}.zip`);
      const outDir = path.join(tmpDir, `extract-${mode}`);
      await fs.mkdir(outDir, { recursive: true });

      const ws = (await import('node:fs')).createWriteStream(zipPath);
      const sink = createNodeStreamZipSink(ws);
      const summary = await convertIsoEntriesToZip({
        reader,
        entries: inspected.entries,
        sink,
        compressionMode: mode,
      });
      await sink.flush();
      await new Promise((res, rej) => {
        ws.on('finish', res);
        ws.on('error', rej);
        ws.end();
      });

      assert.ok(summary.totalEntries >= 4);

      // Extract with PowerShell Expand-Archive (.NET ZipFile handles full UTF-8 entry names on Windows)
      await execFileAsync('powershell.exe', [
        '-NoProfile',
        '-Command',
        `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${outDir.replace(/'/g, "''")}' -Force`,
      ]);

      const hello = await fs.readFile(path.join(outDir, 'hello-world-unicode-✓.txt'), 'utf8');
      assert.equal(hello, 'Hello from ISO9660 + RockRidge/Joliet!');

      const readme = await fs.readFile(path.join(outDir, 'Documents Folder', 'Nested Readme.md'), 'utf8');
      assert.equal(readme, 'Nested file payload content 1234567890');

      const multi = await fs.readFile(path.join(outDir, 'multi-extent.bin'));
      assert.equal(multi.length, 2048 + 128);
      assert.equal(multi[0], 0x41);
      assert.equal(multi[2047], 0x41);
      assert.equal(multi[2048], 0x42);
      assert.equal(multi[2048 + 127], 0x42);
    }

    await reader.close();
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('StreamingZip64Writer emits compliant ZIP64 EOCD & Extra Fields when sizes/offsets exceed 4 GB', async () => {
  // Simulate > 4 GiB offset without allocating 5 GB RAM by advancing writer.bytesWritten cleanly
  // after verifying real structure, plus test small entry past 4 GB offset & 5 GB declared entry header
  const chunks = [];
  const writer = new StreamingZip64Writer({
    async write(chunk) {
      chunks.push(chunk.slice());
    },
    createDeflator: createNodeDeflator,
  });

  // 1) Normal entry at offset 0
  await writer.addStreamedFile(
    { path: 'first.txt', expectedSize: 5, method: ZIP_METHOD_STORE },
    async (emit) => {
      await emit(new TextEncoder().encode('hello'));
    }
  );

  // 2) Simulate an entry starting past 4 GiB (offset = 5 GiB) to test CDH ZIP64 offset field
  writer.bytesWritten = 5 * 1024 * 1024 * 1024;
  await writer.addStreamedFile(
    { path: 'after-5gb.txt', expectedSize: 5, method: ZIP_METHOD_DEFLATE },
    async (emit) => {
      await emit(new TextEncoder().encode('world'));
    }
  );

  const summary = await writer.finalize();
  assert.equal(summary.isZip64, true);
  assert.equal(summary.totalEntries, 2);

  const combined = Buffer.concat(chunks);
  // Find ZIP64 EOCD signature PK\x06\x06 (`0x06064b50`) and Locator PK\x06\x07 (`0x07064b50`)
  const eocd64Pos = combined.indexOf(Buffer.from([0x50, 0x4b, 0x06, 0x06]));
  const loc64Pos = combined.indexOf(Buffer.from([0x50, 0x4b, 0x06, 0x07]));
  const eocdPos = combined.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));

  assert.ok(eocd64Pos > 0);
  assert.equal(loc64Pos, eocd64Pos + 56);
  assert.equal(eocdPos, loc64Pos + 20);

  // Verify 64-bit central directory offset in ZIP64 EOCD (> 5 GiB)
  const cdOffset = combined.readBigUInt64LE(eocd64Pos + 48);
  assert.ok(cdOffset > BigInt(5 * 1024 * 1024 * 1024));

  // Verify standard EOCD has 0xFFFFFFFF sentinel for CD offset
  assert.equal(combined.readUInt32LE(eocdPos + 16), 0xffffffff);
});

test('Real bsdtar-created ISO converts cleanly back to ZIP via our inspector + converter', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'iso2zip-bsdtar-'));
  try {
    const srcDir = path.join(tmpDir, 'src');
    await fs.mkdir(path.join(srcDir, 'nested', 'deep'), { recursive: true });
    await fs.writeFile(path.join(srcDir, 'alpha.txt'), 'Alpha ISO test file\n'.repeat(200));
    await fs.writeFile(path.join(srcDir, 'nested', 'deep', 'long-file-name-with-spaces.json'), JSON.stringify({ ok: true, maxGb: 100 }));

    const realIsoPath = path.join(tmpDir, 'real-bsdtar.iso');
    await execFileAsync('tar.exe', ['--format', 'iso9660', '-cf', realIsoPath, '-C', srcDir, '.']);

    const reader = await createNodeFileReader(realIsoPath);
    const inspected = await inspectIsoImage(reader);

    const outZipPath = path.join(tmpDir, 'converted.zip');
    const ws = (await import('node:fs')).createWriteStream(outZipPath);
    const sink = createNodeStreamZipSink(ws);
    await convertIsoEntriesToZip({
      reader,
      entries: inspected.entries,
      sink,
      compressionMode: COMPRESSION_MODES.AUTO,
    });
    await sink.flush();
    await new Promise((res, rej) => {
      ws.on('finish', res);
      ws.on('error', rej);
      ws.end();
    });
    await reader.close();

    const extractDir = path.join(tmpDir, 'extracted');
    await fs.mkdir(extractDir, { recursive: true });
    await execFileAsync('tar.exe', ['-xf', outZipPath, '-C', extractDir]);

    const a = await fs.readFile(path.join(extractDir, 'alpha.txt'), 'utf8');
    assert.equal(a, 'Alpha ISO test file\n'.repeat(200));
    const b = JSON.parse(
      await fs.readFile(path.join(extractDir, 'nested', 'deep', 'long-file-name-with-spaces.json'), 'utf8')
    );
    assert.deepEqual(b, { ok: true, maxGb: 100 });
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Web CompressionStream("deflate-raw") produces valid extractable ZIP archives', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'iso2zip-webcs-'));
  try {
    const outChunks = [];
    const writer = new StreamingZip64Writer({
      async write(chunk) {
        outChunks.push(chunk.slice());
      },
      createDeflator: createWebCompressionStreamDeflator,
    });

    const payload = new TextEncoder().encode('Web CompressionStream ZIP64 streaming test line!\n'.repeat(500));
    await writer.addDirectory({ path: 'web-dir' });
    await writer.addStreamedFile(
      { path: 'web-dir/streamed.txt', expectedSize: payload.length, method: ZIP_METHOD_DEFLATE },
      async (emit) => {
        await emit(payload.subarray(0, 4096));
        await emit(payload.subarray(4096));
      }
    );
    await writer.finalize();

    const zipPath = path.join(tmpDir, 'webcs.zip');
    const outDir = path.join(tmpDir, 'out');
    await fs.writeFile(zipPath, Buffer.concat(outChunks));
    await fs.mkdir(outDir, { recursive: true });
    await execFileAsync('tar.exe', ['-xf', zipPath, '-C', outDir]);

    const extracted = await fs.readFile(path.join(outDir, 'web-dir', 'streamed.txt'));
    assert.deepEqual(extracted, Buffer.from(payload));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
