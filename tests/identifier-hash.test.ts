import { describe, it, expect } from 'vitest';
import { identifierMatcher, rawIdentifiers, unmatchableIdentifiers } from '../src/identifier-hash';

const SALT = '0123456789abcdef0123456789abcdef';

describe('identifierMatcher', () => {
  // The examples of the format specification
  it.each([
    ['user-123', '713c00343f48e46d8df004d15f113adefc282f0ee4f911978ac1e5eee565dd63'],
    ['alice@example.com', 'b1e9eb041fcabf4b96691134e65f11b0d6b22a2783af6f57bb588e921671fe2a'],
    ['Alice@example.com', '8604eedc393f685684a24591a7db2341900a115bf77872b0a38d2c4553c359de'],
    ['jürgen-😀', 'bc8f579e2970c047f464d0be6675fda9c079e6ecb9393065b8502fec30ecaa2b'],
    [' user-123', '72e6d1fd45e32ea0a198ddcdf216ffaeddc9c6071e202c4fe746752ecc1f9da4'],
  ])('hashes %j as the specification does', (identifier, digest) => {
    const matcher = identifierMatcher({ algorithm: 'sha256', salt: SALT });

    expect(matcher(identifier)).toBe(digest);
    expect(matcher(identifier)).toBe(digest);
  });

  it('gives each identifier its own digest, however they alternate', () => {
    const matcher = identifierMatcher({ algorithm: 'sha256', salt: SALT });
    const first = matcher('a');
    const second = matcher('b');

    expect(second).not.toBe(first);
    expect(matcher('a')).toBe(first);
  });

  it('uses the salt as text, without decoding it', () => {
    const lower = identifierMatcher({ algorithm: 'sha256', salt: 'ab' });
    const upper = identifierMatcher({ algorithm: 'sha256', salt: 'AB' });

    expect(lower('user-123')).not.toBe(upper('user-123'));
  });

  it('passes a non-string identifier through unhashed', () => {
    const matcher = identifierMatcher({ algorithm: 'sha256', salt: SALT });

    expect(matcher(123 as unknown as string)).toBe(123);
  });

  it.each([undefined, null])('compares raw identifiers when the marker is %j', (marker) => {
    expect(identifierMatcher(marker)).toBe(rawIdentifiers);
    expect(rawIdentifiers('user-123')).toBe('user-123');
  });

  it.each([
    { algorithm: 'sha512', salt: SALT },
    { salt: SALT },
    { algorithm: 'sha256' },
    { algorithm: 'sha256', salt: 12345 },
    { algorithm: 'sha256', salt: '' },
    {},
    'sha256',
    false,
  ])('matches nothing for the marker %j', (marker) => {
    expect(identifierMatcher(marker)).toBe(unmatchableIdentifiers);
    expect(unmatchableIdentifiers('user-123')).toBeNull();
  });
});
