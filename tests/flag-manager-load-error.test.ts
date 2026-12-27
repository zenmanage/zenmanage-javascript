import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { FlagManager } from '../src/flag-manager';
import { RuleEngine } from '../src/rule-engine';
import { InMemoryCache } from '../src/cache';
import { Context } from '../src/context';
import { DefaultsCollection } from '../src/defaults-collection';
import { FetchRulesError } from '../src/errors';
import type { ApiClient } from '../src/api-client';
import type { Cache } from '../src/cache';
import { createMockLogger, createEmptyCache, buildFlag } from './test-utils';

/**
 * A failed rules load is not thrown by all() and single(): they serve the
 * caller's defaults. getLoadError() is how a caller (a framework wrapper)
 * tells that from an environment with no flags.
 */

const TTL_SECONDS = 60;
const RETRY_SECONDS = 30;

function createApi() {
  const state = { failure: null as Error | null };
  const apiClient = {
    getRules: vi.fn(async () => {
      if (state.failure) {
        throw state.failure;
      }

      return { version: '2026-02-24', flags: [buildFlag({ key: 'a' })] };
    }),
    reportUsage: vi.fn(async () => {}),
  } as unknown as ApiClient;

  return { state, apiClient };
}

function createManager(apiClient: ApiClient, cache: Cache = createEmptyCache()) {
  return new FlagManager(apiClient, cache, new RuleEngine(), TTL_SECONDS, createMockLogger());
}

describe('FlagManager.getLoadError()', () => {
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

  it('is null before any load', () => {
    const manager = createManager(createApi().apiClient);

    expect(manager.getLoadError()).toBeNull();
  });

  it('is null after a successful load', async () => {
    const manager = createManager(createApi().apiClient);

    await manager.all();

    expect(manager.getLoadError()).toBeNull();
  });

  it('holds the error of a failed load while all() still serves the defaults', async () => {
    const { state, apiClient } = createApi();
    const failure = new FetchRulesError('API answered 500');
    state.failure = failure;
    const manager = createManager(apiClient);

    await expect(manager.all()).resolves.toEqual([]);
    await expect(manager.single('missing', 'fallback')).resolves.toMatchObject({});

    expect(manager.getLoadError()).toBe(failure);
  });

  it('holds the error when single() with a default is the first read', async () => {
    const { state, apiClient } = createApi();
    state.failure = new FetchRulesError('API answered 500');
    const manager = createManager(apiClient);

    const flag = await manager.single('missing', true);

    expect(flag.asBool()).toBe(true);
    expect(manager.getLoadError()).toBe(state.failure);
  });

  it('wraps a failure that is not an Error', async () => {
    const { state, apiClient } = createApi();
    state.failure = 'boom' as unknown as Error;
    const manager = createManager(apiClient);

    await manager.all();

    expect(manager.getLoadError()).toBeInstanceOf(Error);
    expect(manager.getLoadError()?.message).toBe('boom');
  });

  it('keeps returning the same error object during the pause after a failure', async () => {
    const { state, apiClient } = createApi();
    state.failure = new FetchRulesError('API answered 500');
    const manager = createManager(apiClient);

    await manager.all();
    const first = manager.getLoadError();
    advance(RETRY_SECONDS - 1);
    await manager.all();

    expect(apiClient.getRules).toHaveBeenCalledTimes(1);
    expect(manager.getLoadError()).toBe(first);
  });

  it('is replaced by the error of the next failed attempt', async () => {
    const { state, apiClient } = createApi();
    state.failure = new FetchRulesError('first');
    const manager = createManager(apiClient);
    await manager.all();

    advance(RETRY_SECONDS + 1);
    state.failure = new FetchRulesError('second');
    await manager.all();

    expect(manager.getLoadError()?.message).toBe('second');
  });

  it('clears once a later attempt succeeds', async () => {
    const { state, apiClient } = createApi();
    state.failure = new FetchRulesError('API answered 500');
    const manager = createManager(apiClient);
    await manager.all();
    expect(manager.getLoadError()).not.toBeNull();

    state.failure = null;
    advance(RETRY_SECONDS + 1);
    const flags = await manager.all();

    expect(flags).toHaveLength(1);
    expect(manager.getLoadError()).toBeNull();
  });

  it('clears when the rules come from the cache', async () => {
    const { state, apiClient } = createApi();
    state.failure = new FetchRulesError('API answered 500');
    const cache = new InMemoryCache();
    const manager = createManager(apiClient, cache);
    await manager.all();

    await cache.set(
      'zenmanage_rules_v2',
      JSON.stringify({ version: '2026-02-24', flags: [buildFlag({ key: 'a' })] }),
      TTL_SECONDS
    );
    advance(RETRY_SECONDS + 1);
    await manager.all();

    expect(manager.getLoadError()).toBeNull();
  });

  it('reports a failed reload even though the old rules are still served', async () => {
    const { state, apiClient } = createApi();
    const manager = createManager(apiClient);
    await manager.all();

    state.failure = new FetchRulesError('API answered 500');
    advance(TTL_SECONDS + 1);
    const flags = await manager.all();

    expect(flags).toHaveLength(1);
    expect(manager.getLoadError()).toBe(state.failure);
  });

  it('holds the error of a failed refreshRules() as well as throwing it', async () => {
    const { state, apiClient } = createApi();
    const manager = createManager(apiClient);
    await manager.all();

    state.failure = new FetchRulesError('API answered 500');
    await expect(manager.refreshRules()).rejects.toBe(state.failure);

    expect(manager.getLoadError()).toBe(state.failure);
  });

  it('clears after a successful refreshRules()', async () => {
    const { state, apiClient } = createApi();
    state.failure = new FetchRulesError('API answered 500');
    const manager = createManager(apiClient);
    await manager.all();

    state.failure = null;
    await manager.refreshRules();

    expect(manager.getLoadError()).toBeNull();
  });

  it('is shared with every copy of the manager', async () => {
    const { state, apiClient } = createApi();
    state.failure = new FetchRulesError('API answered 500');
    const manager = createManager(apiClient);
    const copy = manager.withContext(Context.single('user', 'u1'));

    await copy.all();

    expect(copy.getLoadError()).toBe(state.failure);
    expect(manager.getLoadError()).toBe(state.failure);
    expect(manager.withContext(Context.single('user', 'u2')).getLoadError()).toBe(state.failure);
  });
});

describe('FlagManager.getLoadError() with unusual failures and overlapping loads', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-10T12:00:00Z').getTime());
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('records a failure that has no string form, and pauses before the next attempt', async () => {
    const { state, apiClient } = createApi();
    state.failure = Object.create(null);
    const manager = createManager(apiClient);

    await expect(manager.all()).resolves.toEqual([]);
    await manager.all();

    expect(manager.getLoadError()).toBeInstanceOf(Error);
    expect(apiClient.getRules).toHaveBeenCalledTimes(1);
  });

  it('ignores a failure of a slow reload when a refreshRules() that started later has applied', async () => {
    let failSlowLoad!: (error: Error) => void;
    let calls = 0;
    const apiClient = {
      getRules: vi.fn(async () => {
        calls++;

        if (calls === 1) {
          return new Promise<never>((_, reject) => {
            failSlowLoad = reject;
          });
        }

        return { version: '2026-02-24', flags: [buildFlag({ key: 'a' })] };
      }),
      reportUsage: vi.fn(async () => {}),
    } as unknown as ApiClient;
    const manager = createManager(apiClient);

    const slow = manager.all();
    await vi.waitFor(() => expect(apiClient.getRules).toHaveBeenCalledTimes(1));
    await manager.refreshRules();
    failSlowLoad(new FetchRulesError('API answered 500'));
    await slow;

    expect(manager.getLoadError()).toBeNull();
    expect((await manager.all()).map((flag) => flag.getKey())).toEqual(['a']);
  });

  it.each([
    ['the first load fails', false],
    ['the first load fails, after another refreshRules() did', true],
  ])('keeps the rules of a refreshRules() under way when %s', async (_title, refreshFails) => {
    const pending: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
    const apiClient = {
      getRules: vi.fn(
        () =>
          new Promise((resolve, reject) => {
            pending.push({
              resolve: () => resolve({ version: '2026-02-24', flags: [buildFlag({ key: 'a' })] }),
              reject,
            });
          })
      ),
      reportUsage: vi.fn(async () => {}),
    } as unknown as ApiClient;
    const manager = createManager(apiClient);
    const requested = (count: number) =>
      vi.waitFor(() => expect(apiClient.getRules).toHaveBeenCalledTimes(count));

    const first = manager.all();
    await requested(1);

    if (refreshFails) {
      const failing = manager.refreshRules();
      await requested(2);
      pending[1].reject(new FetchRulesError('API answered 500'));
      await expect(failing).rejects.toThrow('API answered 500');
    }

    // Starts after the first load, and is still on its way when that load fails
    const refreshing = manager.refreshRules();
    await requested(refreshFails ? 3 : 2);
    pending[0].reject(new FetchRulesError('API answered 500'));
    await first;
    pending[pending.length - 1].resolve();
    await refreshing;

    expect((await manager.all()).map((flag) => flag.getKey())).toEqual(['a']);
    expect(manager.getLoadError()).toBeNull();
  });

  it.each([
    ['there are no rules yet', false],
    ['rules from an earlier load are held', true],
  ])(
    'keeps the rules of a refreshRules() when a load that started later fails first and %s',
    async (_title, hasRules) => {
      const pending: Array<{ resolve: (key: string) => void; reject: (error: Error) => void }> = [];
      const apiClient = {
        getRules: vi.fn(
          () =>
            new Promise((resolve, reject) => {
              pending.push({
                resolve: (key) => resolve({ version: '2026-02-24', flags: [buildFlag({ key })] }),
                reject,
              });
            })
        ),
        reportUsage: vi.fn(async () => {}),
      } as unknown as ApiClient;
      const manager = createManager(apiClient).withDefaults(
        DefaultsCollection.fromObject({ fallback: true })
      );
      const keys = async () => (await manager.all()).map((flag) => flag.getKey());
      const requested = (count: number) =>
        vi.waitFor(() => expect(apiClient.getRules).toHaveBeenCalledTimes(count));

      if (hasRules) {
        const earlier = manager.all();
        await requested(1);
        pending[0].resolve('old');
        await earlier;
        vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000);
      }

      const before = pending.length;
      const refreshing = manager.refreshRules();
      await requested(before + 1);
      const reading = keys();
      await requested(before + 2);

      // The later load fetched nothing, so the refresh still brings the newest rules there are
      pending[before + 1].reject(new FetchRulesError('API answered 500'));
      expect(await reading).toEqual([hasRules ? 'old' : 'fallback']);
      expect(manager.getLoadError()?.message).toContain('API answered 500');

      pending[before].resolve('new');
      await refreshing;

      expect(await keys()).toEqual(['new']);
      expect(manager.getLoadError()).toBeNull();
    }
  );
});
