import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { FlagManager } from '../src/flag-manager';
import { RuleEngine } from '../src/rule-engine';
import { InMemoryCache } from '../src/cache';
import { FileSystemCache } from '../src/cache/filesystem-cache';
import { Context, Attribute } from '../src/context';
import { isInBucket } from '../src/rollout';
import type { ApiClient } from '../src/api-client';
import type { Cache } from '../src/cache';
import type { FlagData, Logger, Rule, RulesResponse } from '../src/types';
import { createMockLogger, buildFlag } from './test-utils';

const SALT = '0123456789abcdef0123456789abcdef';
const TTL_SECONDS = 60;
const marker = { algorithm: 'sha256', salt: SALT };

const digest = (identifier: string, salt = SALT): string =>
  createHash('sha256').update(`${salt}:${identifier}`, 'utf8').digest('hex');

const target = (text: string) => ({ value: { value: { string: text } } });

/** A rule in the shape the rules file has */
function rule(
  selector: string,
  comparer: string,
  values: Array<{ identifier: string; type: string | null } | string>,
  subtype: string | null = null
): Rule {
  const criteria = { selector, selector_subtype: subtype, comparer, values };

  return { criteria, value: { value: { string: 'match' } } } as unknown as Rule;
}

function flag(key: string, rules: Rule[]): FlagData {
  return buildFlag({ key, type: 'string', target: target('fallback'), rules });
}

const listed = (identifier: string, type: string | null = null) => ({ identifier, type });

/** One flag per identifier selector and comparer, listing `alice` */
function identifierFlags(as: (identifier: string) => string): FlagData[] {
  return ['context', 'segment'].flatMap((selector) =>
    ['equal', 'notequal', 'in', 'notin'].map((comparer) =>
      flag(`${selector}-${comparer}`, [rule(selector, comparer, [listed(as('alice'))])])
    )
  );
}

const ALICE = {
  'context-equal': 'match',
  'context-notequal': 'fallback',
  'context-in': 'match',
  'context-notin': 'fallback',
  'segment-equal': 'match',
  'segment-notequal': 'fallback',
  'segment-in': 'match',
  'segment-notin': 'fallback',
};

const BOB = Object.fromEntries(
  Object.entries(ALICE).map(([key, value]) => [key, value === 'match' ? 'fallback' : 'match'])
);

const NOTHING_MATCHES = Object.fromEntries(Object.keys(ALICE).map((key) => [key, 'fallback']));

function createApi(initial: RulesResponse) {
  const served = { file: initial };
  const apiClient = {
    getRules: vi.fn(async () => served.file),
    reportUsage: vi.fn(async () => {}),
  } as unknown as ApiClient;

  return { served, apiClient };
}

function createManager(
  apiClient: ApiClient,
  cache: Cache = new InMemoryCache(),
  logger: Logger = createMockLogger()
): FlagManager {
  return new FlagManager(apiClient, cache, new RuleEngine(), TTL_SECONDS, logger);
}

const file = (flags: FlagData[], identifierHash?: unknown): RulesResponse =>
  ({
    version: '2026-02-24',
    ...(identifierHash === undefined ? {} : { identifier_hash: identifierHash }),
    flags,
  }) as RulesResponse;

async function served(manager: FlagManager, context?: Context): Promise<Record<string, string>> {
  const scoped = context === undefined ? manager : manager.withContext(context);
  const flags = await scoped.all();

  return Object.fromEntries(flags.map((item) => [item.getKey(), item.asString()]));
}

const alice = Context.single('user', 'alice');
const bob = Context.single('user', 'bob');

describe('hashed identifiers', () => {
  let now: number;

  function advance(seconds: number): void {
    now += seconds * 1000;
    vi.setSystemTime(now);
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    now = Date.parse('2026-12-15T00:00:00Z');
    vi.setSystemTime(now);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('matches context and segment rules that list digests', async () => {
    const { apiClient } = createApi(file(identifierFlags(digest), marker));
    const manager = createManager(apiClient);

    expect(await served(manager, alice)).toEqual(ALICE);
    expect(await served(manager, bob)).toEqual(BOB);
  });

  it('compares raw identifiers when the file has no marker', async () => {
    const { apiClient } = createApi(file(identifierFlags((id) => id)));
    const manager = createManager(apiClient);

    expect(await served(manager, alice)).toEqual(ALICE);
    expect(await served(manager, bob)).toEqual(BOB);
  });

  it('keeps the type filter of an entry', async () => {
    const rules = [rule('context', 'in', [listed(digest('alice'), 'user')])];
    const { apiClient } = createApi(file([flag('typed', rules)], marker));
    const manager = createManager(apiClient);

    expect(await served(manager, alice)).toEqual({ typed: 'match' });
    expect(await served(manager, Context.single('team', 'alice'))).toEqual({ typed: 'fallback' });
  });

  it.each([
    ['no context', undefined],
    ['no identifier', new Context('user')],
    ['an empty identifier', new Context('user', undefined, '')],
  ])('matches no identifier rule with %s', async (_, context) => {
    // The digest of an empty string matches only if it is hashed
    const flags = [
      ...identifierFlags(digest),
      flag('empty', [rule('context', 'equal', [digest('')])]),
    ];
    const { apiClient } = createApi(file(flags, marker));
    const manager = createManager(apiClient);

    expect(await served(manager, context)).toEqual({ ...NOTHING_MATCHES, empty: 'fallback' });
  });

  it('leaves attribute rules on raw values', async () => {
    const rules = [rule('attribute', 'equal', ['US'], 'country')];
    const { apiClient } = createApi(file([flag('country', rules)], marker));
    const context = new Context('user', undefined, 'alice', [new Attribute('country', ['US'])]);

    expect(await served(createManager(apiClient), context)).toEqual({ country: 'match' });
  });

  it('buckets a rollout on the raw identifier', async () => {
    const rollout = { target: target('in'), rules: [], percentage: 50, salt: 'rollout-salt' };
    // In the rollout by identifier and out of it by digest, so the two can be told apart
    const identifier = Array.from({ length: 1000 }, (_, i) => `user-${i}`).find(
      (id) => isInBucket('rollout-salt', id, 50) && !isInBucket('rollout-salt', digest(id), 50)
    ) as string;
    const flags = [{ ...flag('rolling', []), rollout: { ...rollout, status: 'active' } }];
    const { apiClient } = createApi(file(flags, marker));

    expect(await served(createManager(apiClient), Context.single('user', identifier))).toEqual({
      rolling: 'in',
    });
  });

  it.each([
    ['an unknown algorithm', { algorithm: 'sha512', salt: SALT }],
    ['no salt', { algorithm: 'sha256' }],
    ['an empty salt', { algorithm: 'sha256', salt: '' }],
  ])('matches no identifier rule and warns once for %s', async (_, unusable) => {
    const flags = [
      ...identifierFlags(digest),
      flag('country', [rule('attribute', 'equal', ['US'], 'country')]),
    ];
    const { apiClient } = createApi(file(flags, unusable));
    const logger = createMockLogger();
    const manager = createManager(apiClient, new InMemoryCache(), logger);
    const context = new Context('user', undefined, 'alice', [new Attribute('country', ['US'])]);
    const expected = { ...NOTHING_MATCHES, country: 'match' };

    expect(await served(manager, context)).toEqual(expected);
    // A later reload of the same kind of file stays quiet
    advance(TTL_SECONDS + 1);
    expect(await served(manager, context)).toEqual(expected);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('takes the marker of whichever file is loaded', async () => {
    const otherSalt = 'f'.repeat(32);
    const { served: api, apiClient } = createApi(file(identifierFlags(digest), marker));
    const manager = createManager(apiClient);
    const copy = manager.withContext(alice);
    expect(await served(copy)).toEqual(ALICE);

    // A rotated salt: the same identifier has a new digest
    api.file = file(
      identifierFlags((id) => digest(id, otherSalt)),
      { algorithm: 'sha256', salt: otherSalt }
    );
    await manager.refreshRules();
    expect(await served(copy)).toEqual(ALICE);

    // No marker any more: back to raw comparison
    api.file = file(identifierFlags((id) => id));
    await manager.refreshRules();
    expect(await served(copy)).toEqual(ALICE);
  });

  it('keeps the marker with the flags in a cache another client reads', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'zenmanage-hashed-'));

    try {
      for (const cache of [new InMemoryCache(), new FileSystemCache(directory)]) {
        const writer = createApi(file(identifierFlags(digest), marker));
        await served(createManager(writer.apiClient, cache), alice);

        const reader = createApi(file([]));
        expect(await served(createManager(reader.apiClient, cache), alice)).toEqual(ALICE);
        expect(reader.apiClient.getRules).not.toHaveBeenCalled();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('stores rules under a new key and does not read the old one', async () => {
    const cache = new InMemoryCache();
    await cache.set('zenmanage_rules', JSON.stringify(file(identifierFlags((id) => id))));
    const { apiClient } = createApi(file(identifierFlags(digest), marker));

    expect(await served(createManager(apiClient, cache), alice)).toEqual(ALICE);
    expect(apiClient.getRules).toHaveBeenCalledTimes(1);
    expect(await cache.get('zenmanage_rules_v2')).toContain('identifier_hash');
  });
});
