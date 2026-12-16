/**
 * Percentage rollout bucketing algorithm
 *
 * Uses CRC32B (IEEE polynomial) to deterministically assign contexts to buckets.
 * The same (salt, contextIdentifier) pair always produces the same result.
 */

/**
 * CRC32B lookup table (IEEE polynomial 0xEDB88320)
 */
const CRC32_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let crc = i;
    for (let j = 0; j < 8; j++) {
      if (crc & 1) {
        crc = (crc >>> 1) ^ 0xedb88320;
      } else {
        crc = crc >>> 1;
      }
    }
    table[i] = crc >>> 0;
  }
  return table;
})();

/**
 * Encode a string as UTF-8. Written out here because not every runtime the SDK
 * supports has `TextEncoder` (some React Native engines don't). An unpaired
 * surrogate becomes U+FFFD, as it does with `TextEncoder`.
 */
export function utf8Bytes(input: string): number[] {
  const bytes: number[] = [];

  for (let i = 0; i < input.length; i++) {
    let code = input.codePointAt(i) as number;

    if (code > 0xffff) {
      i++; // A surrogate pair takes two string positions
    } else if (code >= 0xd800 && code <= 0xdfff) {
      code = 0xfffd;
    }

    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f)
      );
    }
  }

  return bytes;
}

/**
 * Compute the CRC32B hash of a string's UTF-8 bytes, matching PHP's
 * hash('crc32b', ...) and standard IEEE CRC32 implementations.
 *
 * @returns Unsigned 32-bit integer
 */
export function crc32b(input: string): number {
  let crc = 0xffffffff;
  for (const byte of utf8Bytes(input)) {
    crc = (crc >>> 8) ^ CRC32_TABLE[(crc ^ byte) & 0xff];
  }
  return (crc ^ 0xffffffff) >>> 0; // Ensure unsigned 32-bit
}

/**
 * Determine whether a context identifier falls within a rollout bucket.
 *
 * The algorithm is deterministic: the same salt + identifier always produces
 * the same result. Increasing the percentage only adds new contexts to the
 * bucket — it never removes existing ones (monotonic expansion).
 *
 * @param salt - Random string unique to the rollout, used as the hash seed
 * @param contextIdentifier - The context identifier (e.g., user ID). Null means not in bucket.
 * @param percentage - The rollout percentage (0–100). A value below 0 counts as 0 and one above
 *   100 as 100, so a rules file with an odd percentage still evaluates.
 * @returns Whether the context is in the rollout bucket
 */
export function isInBucket(
  salt: string,
  contextIdentifier: string | null | undefined,
  percentage: number
): boolean {
  if (contextIdentifier == null) {
    return false;
  }

  const hash = crc32b(salt + ':' + contextIdentifier);
  const bucket = hash % 100;

  // Buckets run from 0 to 99, so this already treats 150 as 100 and -50 as 0
  return bucket < percentage;
}
