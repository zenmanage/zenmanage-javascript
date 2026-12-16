/**
 * SHA-256 (FIPS 180-4) of a string's UTF-8 bytes, for matching hashed identifiers.
 *
 * Written out here because evaluation is synchronous: `crypto.subtle` is asynchronous and
 * missing in some React Native engines, and `node:crypto` isn't there in a browser.
 */

import { utf8Bytes } from './rollout';

/** Round constants: the fractional parts of the cube roots of the first 64 primes. */
const ROUND_CONSTANTS = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotateRight(word: number, bits: number): number {
  return (word >>> bits) | (word << (32 - bits));
}

/** The message followed by its padding, as whole 64-byte blocks. */
function pad(input: string): DataView {
  const bytes = utf8Bytes(input);
  // One byte for the 0x80 marker and eight for the length, rounded up to a block
  const length = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(length);
  padded.set(bytes);
  padded[bytes.length] = 0x80;

  const view = new DataView(padded.buffer);
  const bitLength = bytes.length * 8;
  view.setUint32(length - 8, Math.floor(bitLength / 0x100000000));
  view.setUint32(length - 4, bitLength >>> 0);

  return view;
}

/**
 * @returns The digest as 64 lowercase hex characters
 */
export function sha256Hex(input: string): string {
  const message = pad(input);
  // The initial hash: the fractional parts of the square roots of the first 8 primes
  let hash = Uint32Array.of(
    0x6a09e667,
    0xbb67ae85,
    0x3c6ef372,
    0xa54ff53a,
    0x510e527f,
    0x9b05688c,
    0x1f83d9ab,
    0x5be0cd19
  );
  // The 64 words of the message schedule. A DataView keeps the low 32 bits of what it stores.
  const schedule = new DataView(new ArrayBuffer(256));
  const scheduled = (round: number): number => schedule.getUint32(round * 4);

  for (let block = 0; block < message.byteLength; block += 64) {
    for (let i = 0; i < 16; i++) {
      schedule.setUint32(i * 4, message.getUint32(block + i * 4));
    }

    for (let i = 16; i < 64; i++) {
      const early = scheduled(i - 15);
      const late = scheduled(i - 2);
      const s0 = rotateRight(early, 7) ^ rotateRight(early, 18) ^ (early >>> 3);
      const s1 = rotateRight(late, 17) ^ rotateRight(late, 19) ^ (late >>> 10);
      schedule.setUint32(i * 4, scheduled(i - 16) + s0 + scheduled(i - 7) + s1);
    }

    let [a, b, c, d, e, f, g, h] = hash;

    ROUND_CONSTANTS.forEach((constant, i) => {
      const sum1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25);
      const choice = (e & f) ^ (~e & g);
      const first = (h + sum1 + choice + constant + scheduled(i)) >>> 0;
      const sum0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);

      h = g;
      g = f;
      f = e;
      e = (d + first) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (first + sum0 + majority) >>> 0;
    });

    const [h0, h1, h2, h3, h4, h5, h6, h7] = hash;
    hash = Uint32Array.of(h0 + a, h1 + b, h2 + c, h3 + d, h4 + e, h5 + f, h6 + g, h7 + h);
  }

  return Array.from(hash, (word) => word.toString(16).padStart(8, '0')).join('');
}
