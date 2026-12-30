'use strict';

const IS_LE = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

/**
 * Masks a buffer using the given mask.
 *
 * @param {Buffer} source The buffer to mask
 * @param {Buffer} mask The mask to use
 * @param {Buffer} output The buffer where to store the result
 * @param {Number} offset The offset at which to start writing
 * @param {Number} length The number of bytes to mask.
 * @public
 */
const mask = (source, mask, output, offset, length) => {
  if (length >= 64 && (source.byteOffset & 3) === ((output.byteOffset + offset) & 3)) {
    const misalign = (4 - (source.byteOffset & 3)) & 3;
    let i = 0;
    for (; i < misalign; i++) {
      output[offset + i] = source[i] ^ mask[i];
    }
    const k0 = mask[misalign];
    const k1 = mask[(misalign + 1) & 3];
    const k2 = mask[(misalign + 2) & 3];
    const k3 = mask[(misalign + 3) & 3];
    const mask32 = IS_LE
      ? (k0 | (k1 << 8) | (k2 << 16) | (k3 << 24)) >>> 0
      : ((k0 << 24) | (k1 << 16) | (k2 << 8) | k3) >>> 0;
    const words = (length - i) >>> 2;
    const src32 = new Uint32Array(source.buffer, source.byteOffset + i, words);
    const dst32 = new Uint32Array(output.buffer, output.byteOffset + offset + i, words);
    for (let j = 0; j < words; j++) {
      dst32[j] = src32[j] ^ mask32;
    }
    i += words << 2;
    for (; i < length; i++) {
      output[offset + i] = source[i] ^ mask[i & 3];
    }
    return;
  }

  const m0 = mask[0];
  const m1 = mask[1];
  const m2 = mask[2];
  const m3 = mask[3];
  let i = 0;
  const end = length - 3;
  while (i < end) {
    output[offset + i] = source[i] ^ m0;
    output[offset + i + 1] = source[i + 1] ^ m1;
    output[offset + i + 2] = source[i + 2] ^ m2;
    output[offset + i + 3] = source[i + 3] ^ m3;
    i += 4;
  }
  while (i < length) {
    output[offset + i] = source[i] ^ mask[i & 3];
    i++;
  }
};

/**
 * Unmasks a buffer using the given mask.
 *
 * @param {Buffer} buffer The buffer to unmask
 * @param {Buffer} mask The mask to use
 * @public
 */
const unmask = (buffer, mask) => {
  const length = buffer.length;
  if (length >= 64) {
    const misalign = (4 - (buffer.byteOffset & 3)) & 3;
    let i = 0;
    for (; i < misalign; i++) {
      buffer[i] ^= mask[i];
    }
    const k0 = mask[misalign];
    const k1 = mask[(misalign + 1) & 3];
    const k2 = mask[(misalign + 2) & 3];
    const k3 = mask[(misalign + 3) & 3];
    const mask32 = IS_LE
      ? (k0 | (k1 << 8) | (k2 << 16) | (k3 << 24)) >>> 0
      : ((k0 << 24) | (k1 << 16) | (k2 << 8) | k3) >>> 0;
    const words = (length - i) >>> 2;
    const u32 = new Uint32Array(buffer.buffer, buffer.byteOffset + i, words);
    for (let j = 0; j < words; j++) {
      u32[j] ^= mask32;
    }
    i += words << 2;
    for (; i < length; i++) {
      buffer[i] ^= mask[i & 3];
    }
    return;
  }

  const m0 = mask[0];
  const m1 = mask[1];
  const m2 = mask[2];
  const m3 = mask[3];
  let i = 0;
  const end = length - 3;
  while (i < end) {
    buffer[i] ^= m0;
    buffer[i + 1] ^= m1;
    buffer[i + 2] ^= m2;
    buffer[i + 3] ^= m3;
    i += 4;
  }
  while (i < length) {
    buffer[i] ^= mask[i & 3];
    i++;
  }
};

module.exports = { mask: mask, unmask: unmask };