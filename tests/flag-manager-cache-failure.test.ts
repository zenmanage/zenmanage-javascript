import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { FlagManager } from '../src/flag-manager';
import { RuleEngine } from '../src/rule-engine';
import { DefaultsCollection } from '../src/defaults-collection';
import type { ApiClient } from '../src/api-client';
import type { Cache } from '../src/cache';
import { createMockLogger, buildFlag, buildStringFlag } from './test-utils';

/**
 * The cache only saves an API request. A cache that can't be read counts as
 * an empty one, and a cache that can't be written to doesn't fail the load.
 * One that doesn't answer is given 5 seconds, and then counts as either.
 */

function createApi() {
  return {
    getRules: vi.fn(async () => ({
      version: '2026-02-24',
      flags: [buildFlag({ key: 'a' })],
    })),
    reportUsage: vi.fn(async () => {}),
  } as unknown as ApiClient;
}

function createCache(overrides: Partial<Cache>): Cache {
  return {
    get: vi.fn(async () => null),
    set: vi.fn(async () => {}),
    has: vi.fn(async () => false),
    delete: vi.fn(async () => {}),
    clear: vi.fn(async () => {}),
    ...overrides,
  };
}

function createManager(apiClient: ApiClient, cache: Cache, logger = createMockLogger()) {
  return { manager: new FlagManager(apiClient, cache, new RuleEngine(), 60, logger), logger };
}

describe('FlagManager with a cache that fails', () => {
  it('loads the rules from the API when the cache read rejects', async () => {
    const apiClient = createApi();
    const cache = createCache({
      get: vi.fn(async () => Promise.reject(new Error('storage down'))),
    });
    const { manager } = createManager(apiClient, cache);

    const flag = await manager.single('a', 'fallback');

    expect(apiClient.getRules).toHaveBeenCalledTimes(1);
    expect(flag.getKey()).toBe('a');
    expect(flag.getValue()).not.toBe('fallback');
    expect(manager.getLoadError()).toBeNull();
  });

  it('warns about the failed read', async () => {
    const cache = createCache({
      get: vi.fn(async () => Promise.reject(new Error('storage down'))),
    });
    const { manager, logger } = createManager(createApi(), cache);

    await manager.all();

    expect(logger.warn).toHaveBeenCalledWith(
      'Failed to read cached rules, loading them from the API',
      { error: 'storage down' }
    );
  });

  it('keeps the rules in memory for the cacheTtl while the cache keeps failing', async () => {
    const apiClient = createApi();
    const cache = createCache({
      get: vi.fn(async () => Promise.reject(new Error('storage down'))),
    });
    const { manager } = createManager(apiClient, cache);

    await manager.all();
    await manager.all();
    await manager.single('a');

    expect(apiClient.getRules).toHaveBeenCalledTimes(1);
    expect(cache.get).toHaveBeenCalledTimes(1);
  });

  it('handles a read that rejects with a value that has no string form', async () => {
    const apiClient = createApi();
    const cache = createCache({ get: vi.fn(async () => Promise.reject(Object.create(null))) });
    const { manager } = createManager(apiClient, cache);

    await expect(manager.all()).resolves.toHaveLength(1);
    expect(apiClient.getRules).toHaveBeenCalledTimes(1);
  });

  it('handles a read that throws synchronously', async () => {
    const apiClient = createApi();
    const cache = createCache({
      get: vi.fn(() => {
        throw new Error('storage unavailable');
      }),
    });
    const { manager } = createManager(apiClient, cache);

    await expect(manager.all()).resolves.toHaveLength(1);
  });

  it('serves the default and records the error when the cache read and the API both fail', async () => {
    const failure = new Error('API answered 500');
    const apiClient = {
      getRules: vi.fn(async () => Promise.reject(failure)),
      reportUsage: vi.fn(async () => {}),
    } as unknown as ApiClient;
    const cache = createCache({
      get: vi.fn(async () => Promise.reject(new Error('storage down'))),
    });
    const { manager } = createManager(apiClient, cache);

    const flag = await manager
      .withDefaults(new DefaultsCollection().set('a', 'fallback'))
      .single('a');

    expect(flag.getValue()).toBe('fallback');
    expect(manager.getLoadError()).toBe(failure);
  });

  it("refreshRules() still reads the API when the cache can't be read", async () => {
    const apiClient = createApi();
    const cache = createCache({
      get: vi.fn(async () => Promise.reject(new Error('storage down'))),
    });
    const { manager } = createManager(apiClient, cache);

    await manager.refreshRules();

    expect(apiClient.getRules).toHaveBeenCalledTimes(1);
    expect((await manager.all()).map((flag) => flag.getKey())).toEqual(['a']);
  });

  it('treats a cache write that rejects as a successful load', async () => {
    const apiClient = createApi();
    const cache = createCache({
      set: vi.fn(async () => Promise.reject(new Error('quota exceeded'))),
    });
    const { manager, logger } = createManager(apiClient, cache);

    const flags = await manager.all();

    expect(flags).toHaveLength(1);
    expect(manager.getLoadError()).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith('Failed to cache rules', {
      error: 'quota exceeded',
    });
  });

  it('treats a cache write that throws synchronously as a successful load', async () => {
    const cache = createCache({
      set: vi.fn(() => {
        throw new Error('storage unavailable');
      }),
    });
    const { manager } = createManager(createApi(), cache);

    await expect(manager.all()).resolves.toHaveLength(1);
    expect(manager.getLoadError()).toBeNull();
  });
});

describe('FlagManager when a refresh is called during a cache read that then fails', () => {
  it('ends with the rules of the refresh, which asks the API after the reload did', async () => {
    let rejectRead!: (error: Error) => void;
    const cache = createCache({
      get: vi.fn(
        () =>
          new Promise<string | null>((_, reject) => {
            rejectRead = reject;
          })
      ),
    });
    const served = ['from-reload', 'from-refresh'];
    const apiClient = {
      getRules: vi.fn(async () => ({
        version: '2026-02-24',
        flags: [buildStringFlag('a', served.shift()!)],
      })),
      reportUsage: vi.fn(async () => {}),
    } as unknown as ApiClient;
    const { manager } = createManager(apiClient, cache);

    const reload = manager.single('a');
    await vi.waitFor(() => expect(cache.get).toHaveBeenCalledTimes(1));
    const refreshing = manager.refreshRules();
    rejectRead(new Error('storage down'));

    expect((await reload).getValue()).toBe('from-reload');
    await refreshing;
    expect(apiClient.getRules).toHaveBeenCalledTimes(2);
    expect((await manager.single('a')).getValue()).toBe('from-refresh');
    expect(manager.getLoadError()).toBeNull();
  });
});

describe('FlagManager with a cache that never answers', () => {
  const never = <T>() => new Promise<T>(() => {});

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('loads the rules from the API after 5 seconds when the read stalls', async () => {
    const apiClient = createApi();
    const { manager, logger } = createManager(apiClient, createCache({ get: vi.fn(never<null>) }));

    const reading = manager.all();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(apiClient.getRules).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    await expect(reading).resolves.toHaveLength(1);
    expect(logger.warn).toHaveBeenCalledWith(
      'Failed to read cached rules, loading them from the API',
      { error: 'Cache read timed out after 5 seconds' }
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it('runs a refresh that was called while the read stalled', async () => {
    const apiClient = createApi();
    const { manager } = createManager(apiClient, createCache({ get: vi.fn(never<null>) }));

    const reading = manager.all();
    const refreshing = manager.refreshRules();
    await vi.advanceTimersByTimeAsync(5_000);

    await expect(refreshing).resolves.toBeUndefined();
    await expect(reading).resolves.toHaveLength(1);
    expect(apiClient.getRules).toHaveBeenCalledTimes(2);
  });

  it('ignores what a stalled read answers later', async () => {
    let answer!: (cached: string) => void;
    const cache = createCache({
      get: vi.fn(() => new Promise<string | null>((resolve) => (answer = resolve))),
    });
    const { manager } = createManager(createApi(), cache);

    const reading = manager.all();
    await vi.advanceTimersByTimeAsync(5_000);
    await reading;
    answer(JSON.stringify({ version: '1', flags: [buildStringFlag('old', 'old')] }));
    await vi.advanceTimersByTimeAsync(0);

    expect((await manager.all()).map((flag) => flag.getKey())).toEqual(['a']);
  });

  it.each([
    ['an evaluation', (manager: FlagManager) => manager.all()],
    ['refreshRules()', (manager: FlagManager) => manager.refreshRules()],
  ])('ends a load by %s after 5 seconds when the write stalls', async (_title, load) => {
    const apiClient = createApi();
    const { manager, logger } = createManager(apiClient, createCache({ set: vi.fn(never<void>) }));

    const loading = load(manager);
    await vi.advanceTimersByTimeAsync(5_000);
    await loading;

    await expect(manager.all()).resolves.toHaveLength(1);
    expect(apiClient.getRules).toHaveBeenCalledTimes(1);
    expect(manager.getLoadError()).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith('Failed to cache rules', {
      error: 'Cache write timed out after 5 seconds',
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['answers', {}],
    ['rejects', { get: vi.fn(async () => Promise.reject(new Error('storage down'))) }],
    [
      'throws synchronously',
      {
        get: vi.fn(() => {
          throw new Error('storage unavailable');
        }),
      },
    ],
    // As a cache written in JavaScript can
    ['answers without a promise', { get: vi.fn(() => null), set: vi.fn(() => undefined) }],
  ])('leaves no timer behind when the cache %s', async (_title, overrides) => {
    const cache = createCache(overrides as unknown as Partial<Cache>);
    const { manager, logger } = createManager(createApi(), cache);

    await expect(manager.all()).resolves.toHaveLength(1);

    expect(vi.getTimerCount()).toBe(0);
    expect(logger.warn).not.toHaveBeenCalledWith('Failed to cache rules', expect.anything());
  });
});
