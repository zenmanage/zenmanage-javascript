import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { FlagManager } from '../src/flag-manager';
import { RuleEngine } from '../src/rule-engine';
import { InMemoryCache } from '../src/cache';
import { Context, Attribute } from '../src/context';
import { DefaultsCollection } from '../src/defaults-collection';
import type { ApiClient } from '../src/api-client';
import type { Cache } from '../src/cache';
import type { FlagData } from '../src/types';
import { createMockLogger, createCacheWithFlags, buildFlag } from './test-utils';

/**
 * withContext() and withDefaults() copy a manager, and a server makes one copy
 * per request. The copies must share the rules of the manager they came from:
 * the parsed flags, when they expire and any reload in progress. Otherwise
 * every request reads the cache and parses the whole payload again.
 */

const TTL_SECONDS = 60;
const RETRY_SECONDS = 30;

function stringFlag(key: string, value: string, rules: FlagData['rules'] = []): FlagData {
  return buildFlag({
    key,
    type: 'string',
    target: {
      version: 'tar_test',
      expired_at: null,
      published_at: '2026-02-20T00:00:00+00:00',
      scheduled_at: null,
      value: { version: 'val_test', value: { string: value } },
    },
    rules,
  });
}

function createApi(initial: string) {
  const served = { value: initial, failing: false };
  const apiClient = {
    getRules: vi.fn(async () => {
      if (served.failing) {
        throw new Error('network error');
      }

      return { version: '2026-02-24', flags: [stringFlag('a', served.value)] };
    }),
    reportUsage: vi.fn(async () => {}),
  } as unknown as ApiClient;

  return { served, apiClient };
}

/** A cache that answers after a tick, so callers overlap while it is read. */
function createSlowEmptyCache(): Cache {
  return {
    get: vi.fn(async () => {
      await Promise.resolve();
      return null;
    }),
    set: vi.fn(async () => {}),
    has: vi.fn(async () => false),
    delete: vi.fn(async () => {}),
    clear: vi.fn(async () => {}),
  };
}

function createManager(apiClient: ApiClient, cache: Cache = new InMemoryCache()) {
  return new FlagManager(apiClient, cache, new RuleEngine(), TTL_SECONDS, createMockLogger());
}

describe('FlagManager copies share the rules', () => {
  let now: number;

  function advance(seconds: number): void {
    now += seconds * 1000;
    vi.setSystemTime(now);
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    now = new Date('2026-10-10T12:00:00Z').getTime();
    vi.setSystemTime(now);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('reading and parsing the rules', () => {
    it('reads the cache once for copies made before the rules were loaded', async () => {
      const cache = createCacheWithFlags([stringFlag('a', 'v1')]);
      const apiClient = createApi('unused').apiClient;
      const manager = createManager(apiClient, cache);
      const parse = vi.spyOn(JSON, 'parse');

      for (let i = 0; i < 100; i++) {
        const copy = manager.withContext(Context.single('user', `user-${i}`));
        expect((await copy.single('a')).asString()).toBe('v1');
      }

      expect(cache.get).toHaveBeenCalledTimes(1);
      expect(parse).toHaveBeenCalledTimes(1);
      expect(apiClient.getRules).not.toHaveBeenCalled();
      parse.mockRestore();
    });

    it('shares the rules between a copy of a copy and the original', async () => {
      const cache = createCacheWithFlags([stringFlag('a', 'v1')]);
      const manager = createManager(createApi('unused').apiClient, cache);

      const copy = manager
        .withContext(Context.single('user', 'a'))
        .withDefaults(new DefaultsCollection());
      await copy.single('a');
      await manager.single('a');

      expect(cache.get).toHaveBeenCalledTimes(1);
    });

    it('does not read the cache again for a copy made after the original loaded', async () => {
      const cache = createCacheWithFlags([stringFlag('a', 'v1')]);
      const manager = createManager(createApi('unused').apiClient, cache);
      await manager.single('a');

      await manager.withContext(Context.single('user', 'a')).single('a');
      await manager.withDefaults(new DefaultsCollection()).single('a');

      expect(cache.get).toHaveBeenCalledTimes(1);
    });
  });

  describe('keeping each copy separate', () => {
    it('evaluates each copy against its own context', async () => {
      const rule = {
        clauses: [{ attribute: 'country', operator: 'equal', value: 'US' }],
        value: { value: { string: 'us-value' } },
      };
      const cache = createCacheWithFlags([stringFlag('a', 'base', [rule])]);
      const manager = createManager(createApi('unused').apiClient, cache);

      const us = Context.single('user', 'u1');
      us.addAttribute(new Attribute('country', ['US']));
      const ca = Context.single('user', 'u2');
      ca.addAttribute(new Attribute('country', ['CA']));

      const usCopy = manager.withContext(us);
      const caCopy = manager.withContext(ca);

      expect((await usCopy.single('a')).asString()).toBe('us-value');
      expect((await caCopy.single('a')).asString()).toBe('base');
      expect((await manager.single('a')).asString()).toBe('base');
      expect((await usCopy.single('a')).asString()).toBe('us-value');
    });

    it('keeps one copy’s defaults out of another', async () => {
      const cache = createCacheWithFlags([stringFlag('a', 'v1')]);
      const manager = createManager(createApi('unused').apiClient, cache);

      const first = manager.withDefaults(DefaultsCollection.fromObject({ missing: 'first' }));
      const second = manager.withDefaults(DefaultsCollection.fromObject({ missing: 'second' }));

      expect((await first.single('missing')).asString()).toBe('first');
      expect((await second.single('missing')).asString()).toBe('second');
      await expect(manager.single('missing')).rejects.toThrow('Flag not found: missing');
    });

    it('does not let evaluating one copy change what another sees', async () => {
      const cache = createCacheWithFlags([stringFlag('a', 'base')]);
      const manager = createManager(createApi('unused').apiClient, cache);
      const first = manager.withContext(Context.single('user', 'one'));
      const second = manager.withContext(Context.single('user', 'two'));

      const fromFirst = await first.single('a');
      const fromSecond = await second.single('a');

      expect(fromFirst).not.toBe(fromSecond);
      expect(fromFirst.asString()).toBe('base');
      expect(fromSecond.asString()).toBe('base');
    });
  });

  describe('when the rules expire', () => {
    it('reloads once for all copies, which then see the new rules', async () => {
      const { served, apiClient } = createApi('v1');
      const manager = createManager(apiClient);
      const copies = Array.from({ length: 5 }, (_, i) =>
        manager.withContext(Context.single('user', `user-${i}`))
      );
      await copies[0].single('a');
      expect(apiClient.getRules).toHaveBeenCalledTimes(1);

      served.value = 'v2';
      advance(TTL_SECONDS + 1);
      const results = await Promise.all(copies.map((copy) => copy.single('a')));

      expect(results.map((flag) => flag.asString())).toEqual(Array(5).fill('v2'));
      expect(apiClient.getRules).toHaveBeenCalledTimes(2);
    });

    it('does not extend the lifetime of rules a copy was made from', async () => {
      const { served, apiClient } = createApi('v1');
      const manager = createManager(apiClient);
      await manager.single('a');
      advance(TTL_SECONDS - 1);

      const copy = manager.withContext(Context.single('user', 'a'));
      served.value = 'v2';
      advance(2);

      expect((await copy.single('a')).asString()).toBe('v2');
    });

    it('lets a copy made mid-reload share it', async () => {
      const { served, apiClient } = createApi('v1');
      const manager = createManager(apiClient);
      await manager.single('a');
      served.value = 'v2';
      advance(TTL_SECONDS + 1);

      const reloading = manager.single('a');
      const copy = manager.withContext(Context.single('user', 'a'));

      expect((await copy.single('a')).asString()).toBe('v2');
      expect((await reloading).asString()).toBe('v2');
      expect(apiClient.getRules).toHaveBeenCalledTimes(2);
    });
  });

  describe('when the cache is empty', () => {
    it('makes one API request for copies that load at the same time', async () => {
      const { apiClient } = createApi('v1');
      const cache = createSlowEmptyCache();
      const manager = createManager(apiClient, cache);

      const results = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          manager.withContext(Context.single('user', `user-${i}`)).single('a')
        )
      );

      expect(results.map((flag) => flag.asString())).toEqual(Array(20).fill('v1'));
      expect(apiClient.getRules).toHaveBeenCalledTimes(1);
      expect(cache.get).toHaveBeenCalledTimes(1);
    });
  });

  describe('when a reload fails', () => {
    it('gives a copy the rules the source had', async () => {
      const { served, apiClient } = createApi('v1');
      const manager = createManager(apiClient);
      await manager.single('a');
      served.failing = true;
      advance(TTL_SECONDS + 1);

      const copy = manager.withContext(Context.single('user', 'a'));

      expect((await copy.single('a', 'fallback')).asString()).toBe('v1');
    });

    it('makes one failed attempt for copies that load at the same time, then pauses for all', async () => {
      const { served, apiClient } = createApi('v1');
      served.failing = true;
      const manager = createManager(apiClient, createSlowEmptyCache());

      const first = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          manager.withContext(Context.single('user', `user-${i}`)).single('a', 'fallback')
        )
      );

      expect(first.map((flag) => flag.asString())).toEqual(Array(10).fill('fallback'));
      expect(apiClient.getRules).toHaveBeenCalledTimes(1);

      // Inside the pause no copy goes back to the API
      for (let i = 0; i < 10; i++) {
        await manager.withContext(Context.single('user', `later-${i}`)).single('a', 'fallback');
      }
      expect(apiClient.getRules).toHaveBeenCalledTimes(1);

      // After the pause, the next copy tries once and the rest follow it
      served.failing = false;
      advance(RETRY_SECONDS + 1);
      const after = await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          manager.withContext(Context.single('user', `after-${i}`)).single('a', 'fallback')
        )
      );

      expect(after.map((flag) => flag.asString())).toEqual(Array(5).fill('v1'));
      expect(apiClient.getRules).toHaveBeenCalledTimes(2);
    });
  });

  describe('a reload that finishes after a refresh', () => {
    /** An API whose reads wait until the test lets them answer, oldest first. */
    function createDeferredApi() {
      const pending: Array<{
        resolve: (value: string) => void;
        reject: (error: Error) => void;
      }> = [];
      const apiClient = {
        getRules: vi.fn(
          () =>
            new Promise((resolve, reject) => {
              pending.push({
                resolve: (value: string) =>
                  resolve({ version: '2026-02-24', flags: [stringFlag('a', value)] }),
                reject,
              });
            })
        ),
        reportUsage: vi.fn(async () => {}),
      } as unknown as ApiClient;

      return { pending, apiClient };
    }

    it('does not overwrite the rules the refresh loaded, for any copy', async () => {
      const { pending, apiClient } = createDeferredApi();
      const manager = createManager(apiClient);
      const copy = manager.withContext(Context.single('user', 'one'));

      const first = copy.single('a');
      await vi.waitFor(() => expect(pending).toHaveLength(1));
      advance(TTL_SECONDS + 1);

      // Rules expire while the first load is slow, and a refresh starts after it
      const refreshing = manager.refreshRules();
      await vi.waitFor(() => expect(pending).toHaveLength(2));
      pending[1].resolve('newer');
      await refreshing;

      pending[0].resolve('older');
      await first;

      expect((await manager.single('a')).asString()).toBe('newer');
      expect((await copy.single('a')).asString()).toBe('newer');
    });

    it('does not put the older rules in the cache', async () => {
      const { pending, apiClient } = createDeferredApi();
      const cache = new InMemoryCache();
      const manager = createManager(apiClient, cache);

      const first = manager.single('a');
      await vi.waitFor(() => expect(pending).toHaveLength(1));
      const refreshing = manager.refreshRules();
      await vi.waitFor(() => expect(pending).toHaveLength(2));
      pending[1].resolve('newer');
      await refreshing;
      pending[0].resolve('older');
      await first;

      const cached = JSON.parse((await cache.get('zenmanage_rules_v2')) as string);
      expect(cached.flags[0].target.value.value.string).toBe('newer');
    });

    it('does not bring back rules a failed refresh dropped', async () => {
      const { pending, apiClient } = createDeferredApi();
      const manager = createManager(apiClient);
      const copy = manager.withContext(Context.single('user', 'one'));

      const first = copy.single('a', 'fallback');
      await vi.waitFor(() => expect(pending).toHaveLength(1));
      const refreshing = manager.refreshRules();
      await vi.waitFor(() => expect(pending).toHaveLength(2));
      pending[1].reject(new Error('network error'));
      await expect(refreshing).rejects.toThrow('network error');

      pending[0].resolve('older');
      await first;

      expect((await copy.single('a', 'fallback')).asString()).toBe('fallback');
    });
  });

  describe('refreshRules()', () => {
    it('on a copy, updates the manager it came from and its other copies', async () => {
      const { served, apiClient } = createApi('v1');
      const manager = createManager(apiClient);
      const first = manager.withContext(Context.single('user', 'one'));
      const second = manager.withDefaults(new DefaultsCollection());
      await first.single('a');
      served.value = 'v2';

      await first.refreshRules();

      expect((await manager.single('a')).asString()).toBe('v2');
      expect((await second.single('a')).asString()).toBe('v2');
      expect(apiClient.getRules).toHaveBeenCalledTimes(2);
    });

    it('on the manager, updates its copies', async () => {
      const { served, apiClient } = createApi('v1');
      const manager = createManager(apiClient);
      const copy = manager.withContext(Context.single('user', 'one'));
      await copy.single('a');
      served.value = 'v2';

      await manager.refreshRules();

      expect((await copy.single('a')).asString()).toBe('v2');
    });

    it('that fails on a copy drops the rules for the manager and every copy', async () => {
      const { served, apiClient } = createApi('v1');
      const manager = createManager(apiClient);
      const copy = manager.withContext(Context.single('user', 'one'));
      const other = manager.withContext(Context.single('user', 'two'));
      await copy.single('a');
      served.failing = true;

      await expect(copy.refreshRules()).rejects.toThrow('network error');

      expect((await manager.single('a', 'fallback')).asString()).toBe('fallback');
      expect((await other.single('a', 'fallback')).asString()).toBe('fallback');
    });
  });
});
