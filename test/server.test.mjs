import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { MAX_ISO_SIZE_BYTES } from '../src/shared/constants.js';
import { createAppServer } from '../src/server/server.mjs';
import { buildSyntheticIso9660 } from './fixtures.mjs';

const execFileAsync = promisify(execFile);

test('HTTP Server enforces 100 GB limit and streams ISO -> ZIP64 end-to-end', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'iso2zip-srv-'));
  const server = createAppServer({ tempRoot: tmpDir });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Health check reports 100 GiB limit
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.maxFileSizeBytes, MAX_ISO_SIZE_BYTES);

    // 2. Rejects job exceeding 100 GB with HTTP 413
    const overRes = await fetch(`${baseUrl}/api/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileName: 'huge.iso', fileSize: MAX_ISO_SIZE_BYTES + 1 }),
    });
    assert.equal(overRes.status, 413);
    const overErr = await overRes.json();
    assert.equal(overErr.code, 'FILE_TOO_LARGE');

    // 3. Full chunked upload -> inspect -> prepare -> streaming ZIP download -> bsdtar verify
    const isoBytes = buildSyntheticIso9660({ includeRockRidge: true, includeMultiExtent: true });

    const createRes = await fetch(`${baseUrl}/api/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileName: 'ubuntu-mini.iso', fileSize: isoBytes.length }),
    });
    assert.equal(createRes.status, 201);
    const { jobId } = await createRes.json();

    // Upload in 2 chunks to verify chunked offset assembly
    const mid = Math.floor(isoBytes.length / 2);
    const put1 = await fetch(`${baseUrl}/api/jobs/${jobId}/chunk?offset=0`, {
      method: 'PUT',
      body: isoBytes.subarray(0, mid),
    });
    assert.equal(put1.status, 200);

    const put2 = await fetch(`${baseUrl}/api/jobs/${jobId}/chunk?offset=${mid}`, {
      method: 'PUT',
      body: isoBytes.subarray(mid),
    });
    assert.equal(put2.status, 200);

    const inspRes = await fetch(`${baseUrl}/api/jobs/${jobId}/inspect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filesystemPreference: 'auto' }),
    });
    assert.equal(inspRes.status, 200);
    const inspected = await inspRes.json();
    assert.equal(inspected.filesystem, 'ISO 9660 + Rock Ridge');
    assert.ok(inspected.entries.some((e) => e.path === 'hello-world-unicode-✓.txt'));

    const prepRes = await fetch(`${baseUrl}/api/jobs/${jobId}/prepare`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        outputName: 'ubuntu-mini.zip',
        compressionMode: 'auto',
        wrapInRootFolder: 'iso-root',
      }),
    });
    assert.equal(prepRes.status, 200);

    const dlRes = await fetch(`${baseUrl}/api/jobs/${jobId}/download`);
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.headers.get('content-type'), 'application/zip');
    const zipBuf = Buffer.from(await dlRes.arrayBuffer());

    const zipFile = path.join(tmpDir, 'downloaded.zip');
    const extractDir = path.join(tmpDir, 'extracted');
    await fs.writeFile(zipFile, zipBuf);
    await fs.mkdir(extractDir, { recursive: true });
    await execFileAsync('powershell.exe', [
      '-NoProfile',
      '-Command',
      `Expand-Archive -LiteralPath '${zipFile.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
    ]);

    const hello = await fs.readFile(path.join(extractDir, 'iso-root', 'hello-world-unicode-✓.txt'), 'utf8');
    assert.equal(hello, 'Hello from ISO9660 + RockRidge/Joliet!');

    // 4. Delete job cleans up temp file
    const delRes = await fetch(`${baseUrl}/api/jobs/${jobId}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    assert.equal(server.getJobCount(), 0);
  } finally {
    await server.cleanupAllJobs();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
