/**
 * Hashed identifiers. A rules file with an `identifier_hash` marker lists the identifiers of
 * its context and segment rules as digests, so the evaluating context's identifier has to be
 * hashed the same way before it is compared. Rollout bucketing is not affected: it always uses
 * the raw identifier.
 */

import { sha256Hex } from './sha256';

/**
 * Turns a context's identifier into the form the rules file lists identifiers in. Returns null
 * when the file hashes them in a way this SDK can't, so that no context or segment rule matches.
 */
export type IdentifierMatcher = (identifier: string) => string | null;

/** For a rules file without the marker. */
export const rawIdentifiers: IdentifierMatcher = (identifier) => identifier;

/** For a marker with an algorithm this SDK doesn't know, or with no usable salt. */
export const unmatchableIdentifiers: IdentifierMatcher = () => null;

/**
 * The matcher for the `identifier_hash` of a rules file. It takes `unknown` because it reads
 * what is in the file, not what should be. Make one per rules file: it remembers the last
 * digest, which belongs to that file's salt.
 */
export function identifierMatcher(marker: unknown): IdentifierMatcher {
  if (marker === undefined || marker === null) {
    return rawIdentifiers;
  }

  const { algorithm, salt } = marker as { algorithm?: unknown; salt?: unknown };

  if (algorithm !== 'sha256' || typeof salt !== 'string' || salt === '') {
    return unmatchableIdentifiers;
  }

  // One evaluation asks for the same identifier once per rule, so the last one is enough
  let last: { identifier: string; digest: string } | undefined;

  return (identifier) => {
    // A caller without types can pass a number. It is compared as it is, as it is without a marker.
    if (typeof identifier !== 'string') {
      return identifier;
    }

    if (last?.identifier !== identifier) {
      last = { identifier, digest: sha256Hex(`${salt}:${identifier}`) };
    }

    return last.digest;
  };
}
