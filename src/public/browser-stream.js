import { crc32 } from '/shared/crc32.js';

/**
 * Create a random-access reader backed by a browser `File` object via `File.slice()`.
 * Reads byte ranges directly from disk without loading the 100 GB file into RAM.
 * @param {File} file
 */
export function createBrowserFileReader(file) {
  return {
    size: file.size,
    async read(offset, length) {
      if (offset >= file.size || length <= 0) return new Uint8Array(0);
      const end = Math.min(file.size, offset + length);
      const buf = await file.slice(offset, end).arrayBuffer();
      return new Uint8Array(buf);
    },
  };
}

/**
 * Create a raw Deflate stream adapter using the browser's native `CompressionStream('deflate-raw')`.
 * Concurrent reader/writer pumping prevents backpressure deadlocks on multi-GB files.
 * @param {(chunk: Uint8Array) => Promise<void>} onCompressedChunk
 */
export function createBrowserDeflator(onCompressedChunk) {
  if (typeof CompressionStream === 'undefined') {
    throw new Error('CompressionStream is not supported in this browser; please use Store mode or Server Streaming.');
  }

  const cs = new CompressionStream('deflate-raw');
  const writer = cs.writable.getWriter();
  const reader = cs.readable.getReader();
  let pumpError = null;

  const pumpPromise = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.length > 0) {
          await onCompressedChunk(value);
        }
      }
    } catch (err) {
      pumpError = err;
      await writer.abort(err).catch(() => {});
      throw err;
    } finally {
      reader.releaseLock();
    }
  })();

  return {
    async push(chunk) {
      if (pumpError) throw pumpError;
      await writer.ready;
      if (pumpError) throw pumpError;
      await writer.write(chunk);
    },
    async finish() {
      if (pumpError) throw pumpError;
      await writer.close();
      await pumpPromise;
    },
  };
}

/**
 * Coalesce small ZIP metadata writes into 4 MiB chunks for fast FileSystemWritableFileStream I/O.
 * @param {(chunk: Uint8Array) => Promise<void>} writeFn
 * @param {number} [bufferSize=4194304]
 */
function createCoalescingSink(writeFn, bufferSize = 4 * 1024 * 1024) {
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
 * Build a ZIP64 sink writing directly to a FileSystemWritableFileStream (handles up to 100 GB).
 * @param {FileSystemWritableFileStream} writableStream
 */
export function createDirectDiskZipSink(writableStream) {
  const coalesced = createCoalescingSink(async (chunk) => {
    await writableStream.write(chunk);
  });

  return {
    write: coalesced.write,
    flush: coalesced.flush,
    createDeflator: createBrowserDeflator,
    crc32,
  };
}

/**
 * Build a ZIP64 sink collecting chunks into an in-memory Blob (for outputs <= 1.5 GiB).
 */
export function createBlobZipSink() {
  const parts = [];
  const coalesced = createCoalescingSink(async (chunk) => {
    parts.push(chunk.slice());
  });

  return {
    write: coalesced.write,
    flush: coalesced.flush,
    createDeflator: createBrowserDeflator,
    crc32,
    toBlob() {
      return new Blob(parts, { type: 'application/zip' });
    },
  };
}
