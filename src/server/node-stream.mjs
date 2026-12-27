import fs from 'node:fs/promises';
import zlib from 'node:zlib';
import { crc32 as fallbackCrc32 } from '../shared/crc32.js';

/**
 * Use Node's native hardware-accelerated zlib.crc32 when available.
 * @param {Uint8Array} data
 * @param {number} [prev=0]
 * @returns {number}
 */
export function fastNodeCrc32(data, prev = 0) {
  if (typeof zlib.crc32 === 'function') {
    return zlib.crc32(data, prev) >>> 0;
  }
  return fallbackCrc32(data, prev);
}

/**
 * Create a random-access reader over a local file on disk (up to 100 GB+ with ~0 RAM).
 * @param {string} filePath
 */
export async function createNodeFileReader(filePath) {
  const fh = await fs.open(filePath, 'r');
  const stats = await fh.stat();
  const size = stats.size;

  return {
    size,
    async read(offset, length) {
      if (offset >= size || length <= 0) return new Uint8Array(0);
      const toRead = Math.min(length, size - offset);
      const buf = Buffer.allocUnsafe(toRead);
      let total = 0;
      while (total < toRead) {
        const { bytesRead } = await fh.read(buf, total, toRead - total, offset + total);
        if (bytesRead === 0) break;
        total += bytesRead;
      }
      return new Uint8Array(buf.buffer, buf.byteOffset, total);
    },
    async close() {
      await fh.close();
    },
  };
}

/**
 * Create a backpressure-aware raw Deflate stream adapter for StreamingZip64Writer.
 * @param {(chunk: Uint8Array) => Promise<void>} onCompressedChunk
 */
export function createNodeDeflator(onCompressedChunk) {
  const deflate = zlib.createDeflateRaw({ level: 6 });
  let writeQueue = Promise.resolve();
  let streamErr = null;
  let endedResolve;
  let endedReject;

  const endedPromise = new Promise((resolve, reject) => {
    endedResolve = resolve;
    endedReject = reject;
  });

  deflate.on('data', (chunk) => {
    deflate.pause();
    const copy = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    writeQueue = writeQueue
      .then(() => onCompressedChunk(copy))
      .then(() => {
        if (!deflate.destroyed) deflate.resume();
      })
      .catch((err) => {
        streamErr = err;
        deflate.destroy(err);
      });
  });

  deflate.on('error', (err) => {
    streamErr = err;
    endedReject(err);
  });

  deflate.on('end', () => {
    writeQueue.then(() => {
      if (streamErr) endedReject(streamErr);
      else endedResolve();
    }, endedReject);
  });

  return {
    async push(chunk) {
      if (streamErr) throw streamErr;
      if (!deflate.write(chunk)) {
        await new Promise((resolve, reject) => {
          const onDrain = () => {
            cleanup();
            resolve();
          };
          const onErr = (err) => {
            cleanup();
            reject(err);
          };
          const cleanup = () => {
            deflate.off('drain', onDrain);
            deflate.off('error', onErr);
          };
          deflate.once('drain', onDrain);
          deflate.once('error', onErr);
        });
      }
    },
    async finish() {
      if (streamErr) throw streamErr;
      deflate.end();
      await endedPromise;
    },
  };
}

/**
 * Coalesce small ZIP header/data writes into 4 MiB blocks before flushing to destination.
 * @param {(chunk: Uint8Array) => Promise<void>} writeFn
 * @param {number} [bufferSize=4194304]
 */
export function createBufferedSink(writeFn, bufferSize = 4 * 1024 * 1024) {
  let buffer = new Uint8Array(bufferSize);
  let used = 0;

  return {
    async write(chunk) {
      if (chunk.length === 0) return;
      if (used + chunk.length <= buffer.length) {
        buffer.set(chunk, used);
        used += chunk.length;
        if (used === buffer.length) {
          await writeFn(buffer);
          buffer = new Uint8Array(bufferSize);
          used = 0;
        }
        return;
      }

      if (used > 0) {
        await writeFn(buffer.subarray(0, used));
        used = 0;
      }

      if (chunk.length >= buffer.length) {
        await writeFn(chunk);
      } else {
        buffer.set(chunk, 0);
        used = chunk.length;
      }
    },
    async flush() {
      if (used > 0) {
        await writeFn(buffer.subarray(0, used));
        used = 0;
      }
    },
  };
}

/**
 * Create a ZIP64 sink writing directly to a Node Writable (e.g., HTTP response or fs.WriteStream).
 * @param {import('node:stream').Writable} writable
 */
export function createNodeStreamZipSink(writable) {
  const buffered = createBufferedSink(async (chunk) => {
    if (writable.destroyed) {
      throw new Error('Destination stream closed.');
    }
    if (!writable.write(chunk)) {
      await new Promise((resolve, reject) => {
        const onDrain = () => {
          cleanup();
          resolve();
        };
        const onErr = (err) => {
          cleanup();
          reject(err);
        };
        const onClose = () => {
          cleanup();
          reject(new Error('Destination stream closed prematurely.'));
        };
        const cleanup = () => {
          writable.off('drain', onDrain);
          writable.off('error', onErr);
          writable.off('close', onClose);
        };
        writable.once('drain', onDrain);
        writable.once('error', onErr);
        writable.once('close', onClose);
      });
    }
  });

  return {
    write: buffered.write,
    flush: buffered.flush,
    createDeflator: createNodeDeflator,
    crc32: fastNodeCrc32,
  };
}
