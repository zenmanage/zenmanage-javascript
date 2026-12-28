import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { FlagManager } from '../src/flag-manager';
import { RuleEngine } from '../src/rule-engine';
import { InMemoryCache } from '../src/cache';
import { Context } from '../src/context';
import { DefaultsCollection } from '../src/defaults-collection';
import { FetchRulesError } from '../src/errors';
import type { ApiClient } from '../src/api-client';
import type { Cache } from '../src/cache';
import type { Logger, RulesResponse } from '../src/types';
import { createMockLogger, createEmptyCache, buildStringFlag } from './test-utils';

/**
 * ZEN-1761: what a failed rules load leaves behind, on a manager and on every copy of it:
 * the rules it had, a wait before the next load, and one warning. There is never more than
 * one load at a time.
 */

const TTL_SECONDS = 3600;
const RETRY_SECONDS = 30;

const failure = () => new FetchRulesError('API answered 500', 500);

function setup({
  cacheTtl = TTL_SECONDS,
  cache = new InMemoryCache(),
}: { cacheTtl?: number; cache?: Cache } = {}) {
  const state = { value: 'v1', failing: false };
  const apiClient = {
    getRules: vi.fn(async () => {
      if (state.failing) {
        throw failure();
      }

      return { version: '1', flags: [buildStringFlag('a', state.value)] };
    }),
    reportUsage: vi.fn(async () => {}),
  } as unknown as ApiClient;
  const logger = createMockLogger();
  const manager = new FlagManager(apiClient, cache, new RuleEngine(), cacheTtl, logger);

  return { state, apiClient, logger, manager };
}

/** An API that answers a rules request when the test says so. */
function setupHeld() {
  type Request = { answer: (value: string) => void; fail: () => void };
  const requests: Request[] = [];
  const open = { now: 0, most: 0 };
  const apiClient = {
    getRules: vi.fn(
      () =>
        new Promise<RulesResponse>((resolve, reject) => {
          open.most = Math.max(open.most, ++open.now);
          const request: Request = {
            answer: (value) => {
              end();
              resolve({ version: '1', flags: [buildStringFlag('a', value)] });
            },
            fail: () => {
              end();
              reject(failure());
            },
          };
          const end = () => {
            open.now--;
          };
          requests.push(request);
        })
    ),
    reportUsage: vi.fn(async () => {}),
  } as unknown as ApiClient;
  const logger = createMockLogger();
  const cache = new InMemoryCache();
  const manager = new FlagManager(apiClient, cache, new RuleEngine(), TTL_SECONDS, logger);
  /** Lets everything that can go on without the API do so. */
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  return { requests, open, cache, manager, settle };
}

/** The manager, a copy with a context, one with defaults, and a copy of a copy. */
function withCopies(manager: FlagManager): FlagManager[] {
  const copy = manager.withContext(Context.single('user', 'user-1'));
  return [
    manager,
    copy,
    manager.withDefaults(DefaultsCollection.fromObject({ other: 'x' })),
    copy.withDefaults(DefaultsCollection.fromObject({ other: 'y' })),
  ];
}

const valueOf = async (manager: FlagManager) => (await manager.single('a', 'default')).getValue();

const messagesOf = (logger: Logger, level: 'warn' | 'error') => vi.mocked(logger[level]).mock.calls;

let now: number;

function advance(seconds: number): void {
  now += seconds * 1000;
  vi.setSystemTime(now);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  now = new Date('2026-12-27T12:00:00Z').getTime();
  vi.setSystemTime(now);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('A failed refreshRules()', () => {
  describe.each([
    ['the manager', 0],
    ['a copy', 1],
    ['a copy of a copy', 3],
  ])('on %s', (_title, index) => {
    it('throws the error and keeps the rules for the manager and every copy', async () => {
      const { state, manager } = setup();
      const managers = withCopies(manager);
      await manager.all();
      state.failing = true;
      state.value = 'v2';

      const error = await managers[index].refreshRules().catch((thrown) => thrown);

      expect(error).toBeInstanceOf(FetchRulesError);
      expect(error.statusCode).toBe(500);
      for (const each of [...managers, ...withCopies(manager)]) {
        expect(await valueOf(each)).toBe('v1');
        expect((await each.all()).map((flag) => flag.getKey())).toEqual(['a']);
        expect(each.getLoadError()).toBe(error);
      }
    });

    it('serves the defaults when there were no rules', async () => {
      const { state, apiClient, manager } = setup();
      const managers = withCopies(manager);
      state.failing = true;

      const error = await managers[index].refreshRules().catch((thrown) => thrown);

      expect(error).toBeInstanceOf(FetchRulesError);
      for (const each of managers) {
        expect(await valueOf(each)).toBe('default');
        expect(each.getLoadError()).toBe(error);
      }
      expect(apiClient.getRules).toHaveBeenCalledTimes(1);
    });
  });

  it('starts the wait again during a wait, with no rules', async () => {
    const { state, apiClient, manager } = setup();
    const [, copy] = withCopies(manager);
    state.failing = true;
    await valueOf(manager);
    advance(RETRY_SECONDS - 5);
    await expect(copy.refreshRules()).rejects.toThrow('API answered 500');
    expect(apiClient.getRules).toHaveBeenCalledTimes(2);

    // The first wait would have ended here
    advance(RETRY_SECONDS - 1);
    expect(await valueOf(manager)).toBe('default');
    expect(apiClient.getRules).toHaveBeenCalledTimes(2);

    state.failing = false;
    advance(2);
    expect(await valueOf(manager)).toBe('v1');
    expect(apiClient.getRules).toHaveBeenCalledTimes(3);
  });

  it('starts the wait with rules, after which the SDK asks the API and not the cache', async () => {
    const { state, apiClient, manager } = setup();
    const [, copy] = withCopies(manager);
    await valueOf(manager);
    state.failing = true;
    await expect(copy.refreshRules()).rejects.toThrow('API answered 500');
    expect(apiClient.getRules).toHaveBeenCalledTimes(2);

    state.failing = false;
    state.value = 'v2';
    advance(RETRY_SECONDS - 1);
    expect(await valueOf(manager)).toBe('v1');
    expect(apiClient.getRules).toHaveBeenCalledTimes(2);

    // The cache still holds v1, which the caller asked to replace
    advance(2);
    expect(await valueOf(manager)).toBe('v2');
    expect(apiClient.getRules).toHaveBeenCalledTimes(3);
    expect(manager.getLoadError()).toBeNull();
  });

  it('keeps asking the API, and keeps the rules, for as long as it fails', async () => {
    const { state, apiClient, manager } = setup();
    await valueOf(manager);
    state.failing = true;
    await expect(manager.refreshRules()).rejects.toThrow('API answered 500');

    for (let load = 3; load <= 5; load++) {
      advance(RETRY_SECONDS + 1);
      expect(await valueOf(manager)).toBe('v1');
      expect(apiClient.getRules).toHaveBeenCalledTimes(load);
      expect(manager.getLoadError()).not.toBeNull();
    }
  });

  it('goes back to reading the cache once a load has worked', async () => {
    const cache = new InMemoryCache();
    const { state, apiClient, manager } = setup({ cache });
    await valueOf(manager);
    state.failing = true;
    await expect(manager.refreshRules()).rejects.toThrow('API answered 500');
    state.failing = false;
    await manager.refreshRules();
    expect(apiClient.getRules).toHaveBeenCalledTimes(3);

    advance(TTL_SECONDS + 1);
    await cache.set(
      'zenmanage_rules_v2',
      JSON.stringify({ version: '1', flags: [buildStringFlag('a', 'cached')] }),
      TTL_SECONDS
    );

    expect(await valueOf(manager)).toBe('cached');
    expect(apiClient.getRules).toHaveBeenCalledTimes(3);
  });

  it('with no rules, still starts from a saved cache after the wait', async () => {
    const cache = new InMemoryCache();
    const { state, apiClient, manager } = setup({ cache });
    state.failing = true;
    await expect(manager.refreshRules()).rejects.toThrow('API answered 500');
    await cache.set(
      'zenmanage_rules_v2',
      JSON.stringify({ version: '1', flags: [buildStringFlag('a', 'cached')] }),
      TTL_SECONDS
    );

    advance(RETRY_SECONDS + 1);

    expect(await valueOf(manager)).toBe('cached');
    expect(apiClient.getRules).toHaveBeenCalledTimes(1);
  });
});

describe('The length of the wait after a failed load', () => {
  it.each([
    ['30 seconds', TTL_SECONDS, 29, 31],
    ['cacheTtl, when that is shorter', 10, 9, 11],
  ])('is %s', async (_title, cacheTtl, during, after) => {
    const { state, apiClient, manager } = setup({ cacheTtl });
    state.failing = true;
    const start = now;
    await valueOf(manager);
    expect(apiClient.getRules).toHaveBeenCalledTimes(1);

    now = start;
    advance(during);
    await valueOf(manager);
    expect(apiClient.getRules).toHaveBeenCalledTimes(1);

    now = start;
    advance(after);
    await valueOf(manager);
    await valueOf(manager);
    expect(apiClient.getRules).toHaveBeenCalledTimes(2);
  });
});

describe('One load at a time', () => {
  it('starts a refresh called during a first load when that load has ended', async () => {
    const { requests, open, cache, manager, settle } = setupHeld();
    const [, copy] = withCopies(manager);

    const reading = valueOf(manager);
    await settle();
    const refreshing = copy.refreshRules();
    await settle();
    expect(requests).toHaveLength(1);

    requests[0].answer('older');
    expect(await reading).toBe('older');
    await settle();
    expect(requests).toHaveLength(2);

    requests[1].answer('newer');
    await refreshing;

    expect(await valueOf(manager)).toBe('newer');
    expect(await valueOf(copy)).toBe('newer');
    expect(await cache.get('zenmanage_rules_v2')).toContain('newer');
    expect(open.most).toBe(1);
  });

  it('starts a refresh called during a reload when that reload has ended', async () => {
    const { requests, open, manager, settle } = setupHeld();
    const first = valueOf(manager);
    await settle();
    requests[0].answer('v1');
    await first;
    advance(TTL_SECONDS + 1);

    const reading = valueOf(manager);
    await settle();
    const refreshing = manager.refreshRules();
    await settle();
    expect(requests).toHaveLength(2);
    requests[1].answer('v2');
    expect(await reading).toBe('v2');
    await settle();
    requests[2].answer('v3');
    await refreshing;

    expect(await valueOf(manager)).toBe('v3');
    expect(open.most).toBe(1);
  });

  it('runs a refresh even when the load before it failed', async () => {
    const { requests, manager, settle } = setupHeld();

    const reading = valueOf(manager);
    await settle();
    const refreshing = manager.refreshRules();
    requests[0].fail();
    expect(await reading).toBe('default');
    await settle();
    requests[1].answer('v1');

    await expect(refreshing).resolves.toBeUndefined();
    expect(await valueOf(manager)).toBe('v1');
    expect(manager.getLoadError()).toBeNull();
  });

  it('keeps the rules of the load before it when the refresh fails', async () => {
    const { requests, manager, settle } = setupHeld();

    const reading = valueOf(manager);
    await settle();
    const refreshing = manager.refreshRules().catch((error) => error);
    requests[0].answer('v1');
    await reading;
    await settle();
    requests[1].fail();

    expect(await refreshing).toBeInstanceOf(FetchRulesError);
    expect(await valueOf(manager)).toBe('v1');
    expect(manager.getLoadError()).toBe(await refreshing);
  });

  it('shares one more load between the refreshes called during a refresh', async () => {
    const { requests, open, manager, settle } = setupHeld();
    const managers = withCopies(manager);

    const first = manager.refreshRules();
    const later = managers.map((each) => each.refreshRules());
    await settle();
    expect(requests).toHaveLength(1);

    requests[0].answer('before the change');
    await first;
    await settle();
    // Requested after each of these calls, so it holds what changed before them
    expect(requests).toHaveLength(2);
    requests[1].answer('after the change');
    await Promise.all(later);

    expect(requests).toHaveLength(2);
    expect(open.most).toBe(1);
    for (const each of managers) {
      expect(await valueOf(each)).toBe('after the change');
    }
  });

  it('gives the refreshes that share a load the same error', async () => {
    const { requests, manager, settle } = setupHeld();

    const first = manager.refreshRules();
    const later = [manager, manager].map((each) => each.refreshRules().catch((error) => error));
    requests[0].answer('v1');
    await first;
    await settle();
    requests[1].fail();
    const errors = await Promise.all(later);

    expect(errors[0]).toBeInstanceOf(FetchRulesError);
    expect(errors[1]).toBe(errors[0]);
    expect(await valueOf(manager)).toBe('v1');
  });

  it('starts another load for a refresh called once the shared one is under way', async () => {
    const { requests, open, manager, settle } = setupHeld();

    const calls = [manager.refreshRules(), manager.refreshRules()];
    requests[0].answer('v1');
    await settle();
    expect(requests).toHaveLength(2);
    calls.push(manager.refreshRules());
    requests[1].answer('v2');
    await settle();
    expect(requests).toHaveLength(3);
    requests[2].answer('v3');
    await Promise.all(calls);

    expect(await valueOf(manager)).toBe('v3');
    expect(open.most).toBe(1);
  });

  it.each([
    ['an evaluation', (manager: FlagManager) => valueOf(manager)],
    ['another refresh', (manager: FlagManager) => manager.refreshRules()],
  ])('starts no load beside a waiting refresh for %s', async (_title, call) => {
    const { requests, open, manager, settle } = setupHeld();
    const reading = valueOf(manager);
    await settle();
    const calls: Promise<unknown>[] = [manager.refreshRules()];
    requests[0].fail();

    // The load before the refresh ends over a few microtasks. Call in each of them, with the wait
    // of the failed load over, so that nothing but the refresh keeps another load from starting.
    for (let tick = 0; tick < 20; tick++) {
      await Promise.resolve();
      advance(RETRY_SECONDS + 1);
      calls.push(call(manager));
    }

    expect(open.most).toBe(1);

    while (open.now > 0) {
      requests[requests.length - 1].answer('v1');
      await settle();
    }

    await Promise.all([reading, ...calls]);
    expect(open.most).toBe(1);
  });

  it('lets evaluations wait for a refresh when there are no rules', async () => {
    const { requests, manager, settle } = setupHeld();
    const managers = withCopies(manager);

    const refreshing = manager.refreshRules();
    const reading = Promise.all([...managers, ...managers].map(valueOf));
    await settle();
    expect(requests).toHaveLength(1);
    requests[0].answer('v1');
    await refreshing;

    expect(await reading).toEqual(Array(8).fill('v1'));
    expect(requests).toHaveLength(1);
  });

  it('serves the defaults at once during the wait, while a refresh is running', async () => {
    const { requests, manager, settle } = setupHeld();
    const first = valueOf(manager);
    await settle();
    requests[0].fail();
    await first;

    // The refresh may well fail like the load before it, so no evaluation waits for it
    const refreshing = manager.refreshRules();
    expect(await valueOf(manager)).toBe('default');
    requests[1].answer('v1');
    await refreshing;

    expect(await valueOf(manager)).toBe('v1');
    expect(requests).toHaveLength(2);
  });

  it('serves the rules in memory during a refresh, until it brings new ones', async () => {
    const { requests, manager, settle } = setupHeld();
    const first = valueOf(manager);
    await settle();
    requests[0].answer('v1');
    await first;

    const refreshing = manager.refreshRules();
    expect(await valueOf(manager)).toBe('v1');
    requests[1].answer('v2');
    await refreshing;

    expect(await valueOf(manager)).toBe('v2');
    expect(requests).toHaveLength(2);
  });

  it('lets evaluations that find the rules expired wait for a refresh that is running', async () => {
    const { requests, open, manager, settle } = setupHeld();
    const first = valueOf(manager);
    await settle();
    requests[0].answer('v1');
    await first;

    const refreshing = manager.refreshRules();
    advance(TTL_SECONDS + 1);
    const reading = Promise.all(withCopies(manager).map(valueOf));
    await settle();
    expect(requests).toHaveLength(2);
    requests[1].answer('v2');
    await refreshing;

    expect(await reading).toEqual(['v2', 'v2', 'v2', 'v2']);
    expect(open.most).toBe(1);
  });
});

describe('One warning for each failed load', () => {
  const DEFAULTS_SERVED = 'Failed to load rules, falling back to configured defaults';
  const RULES_KEPT = 'Failed to load rules, keeping the rules already in memory';
  const inTurn = async (managers: FlagManager[]) => {
    for (const each of managers) {
      await valueOf(each);
    }
  };
  const atOnce = (managers: FlagManager[]) =>
    Promise.all([...managers, ...managers, ...managers].map(valueOf));

  it.each([
    ['three evaluations in turn', (managers: FlagManager[]) => inTurn(managers.slice(0, 3))],
    ['twelve evaluations at once', atOnce],
    [
      'twelve at once and four in turn',
      async (managers: FlagManager[]) => {
        await atOnce(managers);
        await inTurn(managers);
      },
    ],
  ])('is logged for %s, with and without rules', async (_title, evaluate) => {
    const { state, apiClient, logger, manager } = setup({ cache: createEmptyCache() });
    const managers = withCopies(manager);
    state.failing = true;

    await evaluate(managers);
    expect(messagesOf(logger, 'warn')).toEqual([[DEFAULTS_SERVED, { error: 'API answered 500' }]]);

    // The next load works, and the one after it fails with rules to serve
    state.failing = false;
    advance(RETRY_SECONDS + 1);
    await evaluate(managers);
    state.failing = true;
    advance(TTL_SECONDS + 1);
    await evaluate(managers);

    expect(apiClient.getRules).toHaveBeenCalledTimes(3);
    expect(messagesOf(logger, 'warn').slice(1)).toEqual([
      [RULES_KEPT, { error: 'API answered 500' }],
    ]);
    expect(messagesOf(logger, 'error')).toEqual([]);
  });

  it('is logged for a failed refresh, with and without rules', async () => {
    const { state, logger, manager } = setup();
    state.failing = true;
    await expect(manager.refreshRules()).rejects.toThrow();
    await atOnce(withCopies(manager));
    state.failing = false;
    await manager.refreshRules();
    state.failing = true;
    await expect(manager.refreshRules()).rejects.toThrow();
    await atOnce(withCopies(manager));

    expect(messagesOf(logger, 'warn').map(([message]) => message)).toEqual([
      DEFAULTS_SERVED,
      RULES_KEPT,
    ]);
    expect(messagesOf(logger, 'error')).toEqual([]);
  });

  it('is logged again for the next failed load', async () => {
    const { state, logger, manager } = setup();
    state.failing = true;
    await valueOf(manager);
    advance(RETRY_SECONDS + 1);
    await atOnce(withCopies(manager));

    expect(messagesOf(logger, 'warn')).toHaveLength(2);
  });
});
