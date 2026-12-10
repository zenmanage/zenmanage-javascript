import { describe, it, expect, vi } from 'vitest';
import { FlagManager } from '../src/flag-manager';
import { RuleEngine } from '../src/rule-engine';
import { DefaultsCollection } from '../src/defaults-collection';
import type { ApiClient } from '../src/api-client';
import type { Cache } from '../src/cache';
import { createMockLogger, buildFlag } from './test-utils';

/**
 * The cache only saves an API request. A cache that can't be read counts as
 * an empty one, and a cache that can't be written to doesn't fail the load.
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

describe('FlagManager when a refresh overlaps a cache read that then fails', () => {
  function stringFlag(value: string) {
    return buildFlag({
      key: 'a',
      type: 'string',
      target: {
        version: 'tar_test',
        expired_at: null,
        published_at: '2026-02-20T00:00:00+00:00',
        scheduled_at: null,
        value: { version: 'val_test', value: { string: value } },
      },
    });
  }

  it('keeps the rules of the later API request, which are the newest', async () => {
    let rejectRead!: (error: Error) => void;
    const cache = createCache({
      get: vi.fn(
        () =>
          new Promise<string | null>((_, reject) => {
            rejectRead = reject;
          })
      ),
    });
    const served = ['from-refresh', 'from-reload'];
    const apiClient = {
      getRules: vi.fn(async () => ({
        version: '2026-02-24',
        flags: [stringFlag(served.shift()!)],
      })),
      reportUsage: vi.fn(async () => {}),
    } as unknown as ApiClient;
    const { manager } = createManager(apiClient, cache);

    const reload = manager.all();
    await vi.waitFor(() => expect(cache.get).toHaveBeenCalledTimes(1));
    await manager.refreshRules();
    expect((await manager.single('a')).getValue()).toBe('from-refresh');

    rejectRead(new Error('storage down'));
    await reload;

    // The reload asked the API after the refresh did, so its answer is the newer one
    expect(apiClient.getRules).toHaveBeenCalledTimes(2);
    expect((await manager.single('a')).getValue()).toBe('from-reload');
    expect(manager.getLoadError()).toBeNull();
  });
});
