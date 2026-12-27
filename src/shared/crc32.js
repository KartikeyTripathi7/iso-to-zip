/**
 * Fast Slicing-by-8 IEEE 802.3 CRC-32 implementation for browser & Node.
 * Matches standard ZIP / zlib CRC-32 bit-for-bit.
 */

const POLY = 0xedb88320;

const TABLES = (() => {
  const tables = Array.from({ length: 8 }, () => new Uint32Array(256));
  const t0 = tables[0];
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? (POLY ^ (c >>> 1)) >>> 0 : c >>> 1;
    }
    t0[i] = c >>> 0;
  }
  for (let t = 1; t < 8; t++) {
    const prev = tables[t - 1];
    const curr = tables[t];
    for (let i = 0; i < 256; i++) {
      const p = prev[i];
      curr[i] = ((p >>> 8) ^ t0[p & 0xff]) >>> 0;
    }
  }
  return tables;
})();

const [T0, T1, T2, T3, T4, T5, T6, T7] = TABLES;

/**
 * Incrementally update a finalized CRC-32 value with a byte chunk.
 * Pass `0` as initial `previousCrc` for the first chunk.
 * @param {Uint8Array} data
 * @param {number} [previousCrc=0]
 * @returns {number} Unsigned 32-bit CRC-32 value
 */
export function crc32(data, previousCrc = 0) {
  let crc = (previousCrc ^ 0xffffffff) >>> 0;
  const len = data.length;
  let i = 0;

  while (i + 8 <= len) {
    const lo =
      (crc ^
        (data[i] |
          (data[i + 1] << 8) |
          (data[i + 2] << 16) |
          (data[i + 3] << 24))) >>>
      0;
    const hi =
      (data[i + 4] |
        (data[i + 5] << 8) |
        (data[i + 6] << 16) |
        (data[i + 7] << 24)) >>>
      0;

    crc =
      (T7[lo & 0xff] ^
        T6[(lo >>> 8) & 0xff] ^
        T5[(lo >>> 16) & 0xff] ^
        T4[(lo >>> 24) & 0xff] ^
        T3[hi & 0xff] ^
        T2[(hi >>> 8) & 0xff] ^
        T1[(hi >>> 16) & 0xff] ^
        T0[(hi >>> 24) & 0xff]) >>>
      0;
    i += 8;
  }

  while (i < len) {
    crc = ((crc >>> 8) ^ T0[(crc ^ data[i]) & 0xff]) >>> 0;
    i++;
  }

  return (crc ^ 0xffffffff) >>> 0;
}
