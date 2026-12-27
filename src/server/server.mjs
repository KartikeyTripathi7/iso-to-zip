import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  COMPRESSION_MODES,
  MAX_ISO_SIZE_BYTES,
  MAX_ISO_SIZE_LABEL,
  SERVER_MAX_UPLOAD_CHUNK_BYTES,
  formatBytes,
  validateIsoSize,
} from '../shared/constants.js';
import { inspectIsoImage } from '../shared/iso-inspector.js';
import { convertIsoEntriesToZip } from '../shared/converter.js';
import { createNodeFileReader, createNodeStreamZipSink } from './node-stream.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');
const SHARED_DIR = path.resolve(__dirname, '../shared');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error('JSON request body too large.');
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}

function safeStaticResolve(baseDir, relPath) {
  const decoded = decodeURIComponent(relPath);
  const normalized = path.posix.normalize(decoded).replace(/^(\.\.[/\\])+/, '');
  const fullPath = path.resolve(baseDir, '.' + (normalized.startsWith('/') ? normalized : '/' + normalized));
  if (!fullPath.startsWith(baseDir + path.sep) && fullPath !== baseDir) {
    return null;
  }
  return fullPath;
}

function encodeContentDispositionFilename(fileName) {
  const clean = String(fileName || 'archive.zip').replace(/["\r\n\\]/g, '_');
  const asciiFallback = clean.replace(/[^\x20-\x7e]/g, '_');
  const encoded = encodeURIComponent(clean).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

/**
 * Create the ISO-to-ZIP HTTP application server.
 * @param {{ tempRoot?: string, jobTtlMs?: number }} [options]
 */
export function createAppServer(options = {}) {
  const tempRoot = options.tempRoot || path.join(os.tmpdir(), 'iso-to-zip-jobs');
  const jobTtlMs = options.jobTtlMs ?? 2 * 60 * 60 * 1000;
  const jobs = new Map();

  async function ensureTempRoot() {
    await fs.mkdir(tempRoot, { recursive: true });
  }

  async function cleanupJob(jobId) {
    const job = jobs.get(jobId);
    if (!job) return;
    jobs.delete(jobId);
    try {
      if (job.fh) {
        await job.fh.close().catch(() => {});
        job.fh = null;
      }
      await fs.rm(job.tempFilePath, { force: true });
    } catch {
      // Ignore cleanup failures
    }
  }

  async function cleanupAllJobs() {
    const ids = Array.from(jobs.keys());
    await Promise.all(ids.map((id) => cleanupJob(id)));
  }

  const pruneInterval = setInterval(() => {
    const now = Date.now();
    for (const [id, job] of jobs.entries()) {
      if (!job.activeStreams && now - job.lastAccessAt > jobTtlMs) {
        void cleanupJob(id);
      }
    }
  }, 5 * 60 * 1000);
  pruneInterval.unref();

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = reqUrl.pathname;

      // Health endpoint
      if (req.method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, {
          ok: true,
          maxFileSizeBytes: MAX_ISO_SIZE_BYTES,
          maxFileSizeLabel: MAX_ISO_SIZE_LABEL,
          maxUploadChunkBytes: SERVER_MAX_UPLOAD_CHUNK_BYTES,
          serverStreaming: true,
        });
      }

      // Create server conversion job (validates 100 GB limit before upload begins)
      if (req.method === 'POST' && pathname === '/api/jobs') {
        const body = await readJsonBody(req);
        const fileSize = Number(body.fileSize);
        const sizeCheck = validateIsoSize(fileSize);
        if (!sizeCheck.ok) {
          const status = sizeCheck.code === 'FILE_TOO_LARGE' ? 413 : 400;
          return sendJson(res, status, { error: sizeCheck.message, code: sizeCheck.code });
        }

        await ensureTempRoot();
        const jobId = crypto.randomUUID();
        const tempFilePath = path.join(tempRoot, `${jobId}.iso`);
        const fh = await fs.open(tempFilePath, 'w+');
        const originalName = path.basename(String(body.fileName || 'image.iso'));
        const defaultZipName = originalName.replace(/\.iso$/i, '') + '.zip';

        jobs.set(jobId, {
          id: jobId,
          fileName: originalName,
          expectedSize: fileSize,
          uploadedBytes: 0,
          tempFilePath,
          fh,
          createdAt: Date.now(),
          lastAccessAt: Date.now(),
          activeStreams: 0,
          inspection: null,
          config: {
            outputName: defaultZipName,
            compressionMode: COMPRESSION_MODES.AUTO,
            wrapInRootFolder: null,
            selectedPaths: null,
            filesystemPreference: 'auto',
            preserveSymlinks: true,
          },
        });

        return sendJson(res, 201, {
          jobId,
          maxFileSizeBytes: MAX_ISO_SIZE_BYTES,
          maxChunkBytes: SERVER_MAX_UPLOAD_CHUNK_BYTES,
        });
      }

      // Job routes: /api/jobs/:id/...
      const jobMatch = pathname.match(/^\/api\/jobs\/([0-9a-fA-F-]+)(?:\/([a-z-]+))?$/);
      if (jobMatch) {
        const jobId = jobMatch[1];
        const action = jobMatch[2] || '';
        const job = jobs.get(jobId);

        if (!job) {
          return sendJson(res, 404, { error: 'Conversion job not found or expired.' });
        }
        job.lastAccessAt = Date.now();

        // DELETE /api/jobs/:id
        if (req.method === 'DELETE' && !action) {
          await cleanupJob(jobId);
          return sendJson(res, 200, { deleted: true });
        }

        // PUT /api/jobs/:id/chunk?offset=...
        if (req.method === 'PUT' && action === 'chunk') {
          const offset = Number(reqUrl.searchParams.get('offset') || '0');
          if (!Number.isInteger(offset) || offset < 0 || offset >= MAX_ISO_SIZE_BYTES) {
            return sendJson(res, 400, { error: 'Invalid chunk offset.' });
          }

          const contentLengthHeader = req.headers['content-length'];
          if (contentLengthHeader !== undefined) {
            const declaredLen = Number(contentLengthHeader);
            if (!Number.isFinite(declaredLen) || offset + declaredLen > MAX_ISO_SIZE_BYTES || offset + declaredLen > job.expectedSize) {
              await cleanupJob(jobId);
              return sendJson(res, 413, {
                error: `Upload exceeds maximum allowed size (${MAX_ISO_SIZE_LABEL}).`,
                code: 'FILE_TOO_LARGE',
              });
            }
          }

          if (!job.fh) {
            job.fh = await fs.open(job.tempFilePath, 'r+');
          }

          let cursor = offset;
          let chunkBytes = 0;

          try {
            for await (const chunk of req) {
              chunkBytes += chunk.length;
              if (cursor + chunk.length > MAX_ISO_SIZE_BYTES || cursor + chunk.length > job.expectedSize) {
                await cleanupJob(jobId);
                return sendJson(res, 413, {
                  error: `Streamed upload exceeded ${MAX_ISO_SIZE_LABEL} limit or declared size.`,
                  code: 'FILE_TOO_LARGE',
                });
              }
              await job.fh.write(chunk, 0, chunk.length, cursor);
              cursor += chunk.length;
            }
            job.uploadedBytes = Math.max(job.uploadedBytes, cursor);
            return sendJson(res, 200, {
              receivedBytes: chunkBytes,
              uploadedBytes: job.uploadedBytes,
              expectedSize: job.expectedSize,
            });
          } catch (err) {
            return sendJson(res, 500, { error: err.message || 'Chunk write failed.' });
          }
        }

        // POST /api/jobs/:id/inspect
        if (req.method === 'POST' && action === 'inspect') {
          if (job.fh) {
            await job.fh.close().catch(() => {});
            job.fh = null;
          }
          const body = await readJsonBody(req).catch(() => ({}));
          const fsPref = body.filesystemPreference || 'auto';
          const reader = await createNodeFileReader(job.tempFilePath);
          try {
            const inspected = await inspectIsoImage(reader, { filesystemPreference: fsPref });
            job.inspection = inspected;
            job.config.filesystemPreference = fsPref;

            return sendJson(res, 200, {
              isoSizeBytes: inspected.isoSizeBytes,
              filesystem: inspected.filesystem,
              activeView: inspected.activeView,
              availableViews: inspected.availableViews,
              volumeLabel: inspected.volumeLabel,
              blockSize: inspected.blockSize,
              fileCount: inspected.fileCount,
              folderCount: inspected.folderCount,
              totalUncompressedBytes: inspected.totalUncompressedBytes,
              largestFileBytes: inspected.largestFileBytes,
              requiresZip64: inspected.requiresZip64,
              entries: inspected.entries.map((e) => ({
                path: e.path,
                name: e.name,
                isDirectory: e.isDirectory,
                isSymlink: e.isSymlink,
                size: e.size,
                mtime: e.mtime instanceof Date ? e.mtime.toISOString() : null,
              })),
            });
          } catch (err) {
            const status = err.code === 'FILE_TOO_LARGE' ? 413 : 400;
            return sendJson(res, status, { error: err.message, code: err.code || 'INSPECT_FAILED' });
          } finally {
            await reader.close();
          }
        }

        // POST /api/jobs/:id/prepare
        if (req.method === 'POST' && action === 'prepare') {
          const body = await readJsonBody(req, 64 * 1024 * 1024);
          job.config = {
            outputName: String(body.outputName || job.config.outputName || 'archive.zip'),
            compressionMode: body.compressionMode || COMPRESSION_MODES.AUTO,
            wrapInRootFolder: body.wrapInRootFolder || null,
            selectedPaths: Array.isArray(body.selectedPaths) ? new Set(body.selectedPaths) : null,
            filesystemPreference: body.filesystemPreference || job.config.filesystemPreference || 'auto',
            preserveSymlinks: body.preserveSymlinks !== false,
          };
          return sendJson(res, 200, { ready: true, downloadUrl: `/api/jobs/${jobId}/download` });
        }

        // GET /api/jobs/:id/download
        if (req.method === 'GET' && action === 'download') {
          if (job.fh) {
            await job.fh.close().catch(() => {});
            job.fh = null;
          }
          job.activeStreams++;
          const reader = await createNodeFileReader(job.tempFilePath);
          const ac = new AbortController();
          const onClose = () => ac.abort();
          req.on('close', onClose);
          res.on('close', onClose);

          try {
            const fsPref = reqUrl.searchParams.get('fs') || job.config.filesystemPreference || 'auto';
            const mode = reqUrl.searchParams.get('mode') || job.config.compressionMode || COMPRESSION_MODES.AUTO;
            const outName = reqUrl.searchParams.get('name') || job.config.outputName || 'archive.zip';
            const inspected =
              job.inspection && job.inspection.activeView === fsPref
                ? job.inspection
                : await inspectIsoImage(reader, { filesystemPreference: fsPref });

            res.writeHead(200, {
              'Content-Type': 'application/zip',
              'Content-Disposition': encodeContentDispositionFilename(outName.endsWith('.zip') ? outName : `${outName}.zip`),
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff',
            });

            const sink = createNodeStreamZipSink(res);
            await convertIsoEntriesToZip({
              reader,
              entries: inspected.entries,
              sink,
              compressionMode: mode,
              wrapInRootFolder: job.config.wrapInRootFolder,
              selectedPaths: job.config.selectedPaths,
              preserveSymlinks: job.config.preserveSymlinks,
              signal: ac.signal,
            });
            await sink.flush();
            res.end();
          } catch (err) {
            if (!res.headersSent) {
              const status = err.code === 'FILE_TOO_LARGE' ? 413 : 500;
              sendJson(res, status, { error: err.message });
            } else {
              res.destroy();
            }
          } finally {
            req.off('close', onClose);
            res.off('close', onClose);
            job.activeStreams--;
            await reader.close();
          }
          return;
        }

        return sendJson(res, 404, { error: 'Unknown job endpoint.' });
      }

      // Serve shared modules at /shared/* and public frontend at /*
      if (req.method === 'GET' || req.method === 'HEAD') {
        let targetFile = null;
        if (pathname.startsWith('/shared/')) {
          targetFile = safeStaticResolve(SHARED_DIR, pathname.slice('/shared'.length));
        } else {
          const cleanPath = pathname === '/' ? '/index.html' : pathname;
          targetFile = safeStaticResolve(PUBLIC_DIR, cleanPath);
        }

        if (!targetFile) {
          return sendJson(res, 403, { error: 'Forbidden' });
        }

        let stat;
        try {
          stat = await fs.stat(targetFile);
        } catch {
          return sendJson(res, 404, { error: 'Not found' });
        }

        if (!stat.isFile()) {
          return sendJson(res, 404, { error: 'Not found' });
        }

        const ext = path.extname(targetFile).toLowerCase();
        const mime = MIME_TYPES[ext] || 'application/octet-stream';
        res.writeHead(200, {
          'Content-Type': mime,
          'Content-Length': stat.size,
          'Cache-Control': 'no-cache',
        });
        if (req.method === 'HEAD') {
          return res.end();
        }
        const fh = await fs.open(targetFile, 'r');
        const stream = fh.createReadStream();
        stream.on('close', () => void fh.close().catch(() => {}));
        stream.pipe(res);
        return;
      }

      return sendJson(res, 405, { error: 'Method not allowed.' });
    } catch (err) {
      const status = err.statusCode || 500;
      if (!res.headersSent) {
        sendJson(res, status, { error: err.message || 'Internal server error.' });
      } else {
        res.destroy();
      }
    }
  });

  server.cleanupAllJobs = cleanupAllJobs;
  server.getJobCount = () => jobs.size;
  return server;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '127.0.0.1';
  const appServer = createAppServer();

  const shutdown = async () => {
    await appServer.cleanupAllJobs();
    appServer.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  appServer.listen(port, host, () => {
    console.log(`ISO-to-ZIP64 converter listening on http://${host}:${port} (Max input: ${MAX_ISO_SIZE_LABEL} / ${formatBytes(MAX_ISO_SIZE_BYTES)})`);
  });
}
