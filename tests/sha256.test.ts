import { createHash } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import { sha256Hex } from '../src/sha256';

const reference = (input: string): string =>
  createHash('sha256').update(input, 'utf8').digest('hex');

describe('sha256Hex', () => {
  it.each([
    ['', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
    ['abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
    [
      'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq',
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    ],
  ])('matches the FIPS 180-4 example for %j', (input, digest) => {
    expect(sha256Hex(input)).toBe(digest);
  });

  it('matches Node at every length across the padding and block boundaries', () => {
    for (let length = 0; length <= 200; length++) {
      const input = 'a'.repeat(length);

      expect(sha256Hex(input), `length ${length}`).toBe(reference(input));
    }
  });

  it.each([
    'jürgen-😀',
    'jürgen',
    '日本語のユーザー',
    ' padded ',
    'nul\u0000inside',
    'x'.repeat(10_000),
  ])('matches Node for non-ASCII and unusual text %#', (input) => {
    expect(sha256Hex(input)).toBe(reference(input));
  });

  it('encodes a lone surrogate as U+FFFD, as TextEncoder does', () => {
    expect(sha256Hex('a\ud800b')).toBe(sha256Hex('a�b'));
  });
});
