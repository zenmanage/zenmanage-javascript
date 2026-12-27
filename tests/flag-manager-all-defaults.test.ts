import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { FlagManager } from '../src/flag-manager';
import { RuleEngine } from '../src/rule-engine';
import { Context } from '../src/context';
import { DefaultsCollection } from '../src/defaults-collection';
import { FetchRulesError } from '../src/errors';
import type { ApiClient } from '../src/api-client';
import type { Flag } from '../src/flag';
import type { FlagData } from '../src/types';
import { createMockLogger, createEmptyCache, buildFlag } from './test-utils';

/**
 * ZEN-2547: with no rules to answer from, because they could not be loaded,
 * all() serves the manager's DefaultsCollection, as single() does. Once there
 * are rules, all() lists only what they hold.
 */

const TTL_SECONDS = 60;
const RETRY_SECONDS = 30;

const DEFAULTS = {
  'bool-on': true,
  'bool-off': false,
  mode: 'fallback',
  empty: '',
  limit: 25,
  zero: 0,
  theme: { mode: 'light', sizes: [1, 2] },
  steps: [10, 50, 100],
};

const describeFlag = (flag: Flag) => [flag.getKey(), flag.getType(), flag.getValue()];
const keysOf = (flags: Flag[]) => flags.map((flag) => flag.getKey());

function setup(flags: FlagData[] = [buildFlag({ key: 'live' })]) {
  const state = { failing: false, flags };
  const apiClient = {
    getRules: vi.fn(async () => {
      if (state.failing) {
        throw new FetchRulesError('API answered 500');
      }

      return { version: '2026-02-24', flags: state.flags };
    }),
    reportUsage: vi.fn(async () => {}),
  } as unknown as ApiClient;
  const manager = new FlagManager(
    apiClient,
    createEmptyCache(),
    new RuleEngine(),
    TTL_SECONDS,
    createMockLogger()
  );

  return { state, apiClient, manager };
}

function setupFailing() {
  const context = setup();
  context.state.failing = true;
  return context;
}

describe('FlagManager.all() and the defaults collection', () => {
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

  describe('when the first load fails', () => {
    it('returns one flag for each entry, with its type and value', async () => {
      const manager = setupFailing().manager.withDefaults(DefaultsCollection.fromObject(DEFAULTS));

      expect((await manager.all()).map(describeFlag)).toEqual([
        ['bool-on', 'boolean', true],
        ['bool-off', 'boolean', false],
        ['mode', 'string', 'fallback'],
        ['empty', 'string', ''],
        ['limit', 'number', 25],
        ['zero', 'number', 0],
        ['theme', 'json', { mode: 'light', sizes: [1, 2] }],
        ['steps', 'json', [10, 50, 100]],
      ]);
    });

    it('returns the flag single() serves for each key', async () => {
      const manager = setupFailing().manager.withDefaults(DefaultsCollection.fromObject(DEFAULTS));

      const all = await manager.all();
      const singles = await Promise.all(Object.keys(DEFAULTS).map((key) => manager.single(key)));

      expect(all).toHaveLength(singles.length);
      expect(all).toEqual(singles);
    });

    it('skips an entry set to undefined, which single() does not serve either', async () => {
      const defaults = DefaultsCollection.fromObject({ mode: 'fallback' });
      defaults.set('unset', undefined as unknown as string);
      const manager = setupFailing().manager.withDefaults(defaults);

      expect(keysOf(await manager.all())).toEqual(['mode']);
      await expect(manager.single('unset')).rejects.toThrow('Flag not found');
    });

    it('returns an empty list with no collection, or an empty one', async () => {
      const { manager } = setupFailing();

      await expect(manager.all()).resolves.toEqual([]);
      await expect(manager.withDefaults(new DefaultsCollection()).all()).resolves.toEqual([]);
    });

    it('copies a JSON default, so changing the returned value leaves the collection alone', async () => {
      const manager = setupFailing().manager.withDefaults(
        DefaultsCollection.fromObject({ steps: [1, 2] })
      );

      const [flag] = await manager.all();
      (flag.asJson() as number[]).push(3);

      expect((await manager.all()).map((f) => f.asJson())).toEqual([[1, 2]]);
    });

    it('still says why the load failed', async () => {
      const manager = setupFailing().manager.withDefaults(DefaultsCollection.fromObject(DEFAULTS));

      await manager.all();

      expect(manager.getLoadError()).toBeInstanceOf(FetchRulesError);
    });

    it('sends no usage report', async () => {
      const { apiClient, manager } = setupFailing();

      await manager.withDefaults(DefaultsCollection.fromObject(DEFAULTS)).all();

      expect(apiClient.reportUsage).not.toHaveBeenCalled();
    });

    it('gives reads that share the failed load the same answer', async () => {
      const { apiClient, manager } = setupFailing();
      const copy = manager.withDefaults(DefaultsCollection.fromObject({ mode: 'fallback' }));

      const reads = await Promise.all([copy.all(), copy.all(), manager.all()]);

      expect(reads.map(keysOf)).toEqual([['mode'], ['mode'], []]);
      expect(apiClient.getRules).toHaveBeenCalledTimes(1);
    });
  });

  describe('while the SDK waits after a failed load', () => {
    it('returns the same defaults without asking the API again', async () => {
      const { apiClient, manager } = setupFailing();
      const copy = manager.withDefaults(DefaultsCollection.fromObject(DEFAULTS));
      const first = await copy.all();

      advance(RETRY_SECONDS - 1);

      expect(await copy.all()).toEqual(first);
      expect(apiClient.getRules).toHaveBeenCalledTimes(1);
    });

    it('returns them again when the next attempt fails too', async () => {
      const { apiClient, manager } = setupFailing();
      const copy = manager.withDefaults(DefaultsCollection.fromObject(DEFAULTS));
      const first = await copy.all();

      advance(RETRY_SECONDS + 1);

      expect(await copy.all()).toEqual(first);
      expect(apiClient.getRules).toHaveBeenCalledTimes(2);
    });
  });

  describe('for copies', () => {
    it('uses the collection of the copy it is called on', async () => {
      const { manager } = setupFailing();
      const a = manager.withDefaults(DefaultsCollection.fromObject({ a: 1 }));
      const b = a.withDefaults(DefaultsCollection.fromObject({ b: 2 }));

      expect((await a.all()).map(describeFlag)).toEqual([['a', 'number', 1]]);
      expect((await b.all()).map(describeFlag)).toEqual([['b', 'number', 2]]);
      expect(await manager.all()).toEqual([]);
    });

    it('keeps the collection in a copy with another context', async () => {
      const { manager } = setupFailing();
      const copy = manager
        .withDefaults(DefaultsCollection.fromObject({ a: 1 }))
        .withContext(Context.single('user', 'user-1'));

      expect((await copy.all()).map(describeFlag)).toEqual([['a', 'number', 1]]);
    });

    it('serves the defaults of a copy made after the load failed', async () => {
      const { apiClient, manager } = setupFailing();
      await manager.all();

      const copy = manager.withDefaults(DefaultsCollection.fromObject({ a: 1 }));

      expect(keysOf(await copy.all())).toEqual(['a']);
      expect(apiClient.getRules).toHaveBeenCalledTimes(1);
    });
  });

  describe('when there are rules', () => {
    it('lists only the flags they hold, not the defaults they lack', async () => {
      const manager = setup().manager.withDefaults(
        DefaultsCollection.fromObject({ live: true, extra: true })
      );

      expect((await manager.all()).map(describeFlag)).toEqual([['live', 'boolean', false]]);
    });

    it('returns an empty list for rules with no flags', async () => {
      const manager = setup([]).manager.withDefaults(DefaultsCollection.fromObject(DEFAULTS));

      await expect(manager.all()).resolves.toEqual([]);
      expect(manager.getLoadError()).toBeNull();
    });

    it.each<[string, FlagData]>([
      [
        'has an unknown type',
        buildFlag({ key: 'odd', type: 'duration' as unknown as FlagData['type'] }),
      ],
      [
        'has no value',
        buildFlag({ key: 'odd', target: [] as unknown as FlagData['target'], rules: [] }),
      ],
      [
        'has a value the SDK cannot read',
        buildFlag({
          key: 'odd',
          type: 'string',
          target: {
            version: 't',
            value: { version: 'v', value: { duration: 'PT5S' } },
          } as unknown as FlagData['target'],
        }),
      ],
    ])('leaves out a flag that %s, default or not', async (_title, odd) => {
      const manager = setup([buildFlag({ key: 'live' }), odd]).manager.withDefaults(
        DefaultsCollection.fromObject({ odd: 'fallback' })
      );

      expect(keysOf(await manager.all())).toEqual(['live']);
      expect((await manager.single('odd')).asString()).toBe('fallback');
    });

    it('keeps listing the old flags when a reload fails', async () => {
      const { state, manager } = setup();
      const copy = manager.withDefaults(DefaultsCollection.fromObject({ live: true, extra: true }));
      await copy.all();

      state.failing = true;
      advance(TTL_SECONDS + 1);

      expect((await copy.all()).map(describeFlag)).toEqual([['live', 'boolean', false]]);
      expect(copy.getLoadError()).not.toBeNull();
      // And while it waits to try again
      expect(keysOf(await copy.all())).toEqual(['live']);
    });

    it('keeps an empty list when a reload fails after rules with no flags', async () => {
      const { state, manager } = setup([]);
      const copy = manager.withDefaults(DefaultsCollection.fromObject(DEFAULTS));
      await copy.all();

      state.failing = true;
      advance(TTL_SECONDS + 1);

      expect(await copy.all()).toEqual([]);
      expect(copy.getLoadError()).not.toBeNull();
    });
  });

  describe('after a failed refreshRules(), which drops the rules', () => {
    it('serves what single() serves: the defaults, without asking the API again', async () => {
      const { state, apiClient, manager } = setup();
      const copy = manager.withDefaults(DefaultsCollection.fromObject({ live: true, extra: 'x' }));
      await copy.all();

      state.failing = true;
      await expect(copy.refreshRules()).rejects.toThrow('API answered 500');

      expect((await copy.all()).map(describeFlag)).toEqual([
        ['live', 'boolean', true],
        ['extra', 'string', 'x'],
      ]);
      expect((await copy.single('live')).getValue()).toBe(true);
      expect(await manager.all()).toEqual([]);
      expect(apiClient.getRules).toHaveBeenCalledTimes(2);
    });

    it('serves them when the first load is a refreshRules()', async () => {
      const { apiClient, manager } = setupFailing();
      const copy = manager.withDefaults(DefaultsCollection.fromObject({ a: 1 }));

      await expect(copy.refreshRules()).rejects.toThrow('API answered 500');

      expect(keysOf(await copy.all())).toEqual(['a']);
      expect(apiClient.getRules).toHaveBeenCalledTimes(1);
    });
  });

  describe('once a load succeeds', () => {
    it('lists the live flags and none of the defaults', async () => {
      const { state, manager } = setupFailing();
      const copy = manager.withDefaults(DefaultsCollection.fromObject({ live: true, extra: true }));
      expect(keysOf(await copy.all())).toEqual(['live', 'extra']);

      state.failing = false;
      advance(RETRY_SECONDS + 1);

      expect((await copy.all()).map(describeFlag)).toEqual([['live', 'boolean', false]]);
      expect(copy.getLoadError()).toBeNull();
    });

    it('does the same after refreshRules()', async () => {
      const { state, manager } = setupFailing();
      const copy = manager.withDefaults(DefaultsCollection.fromObject({ live: true, extra: true }));
      await copy.all();

      state.failing = false;
      await manager.refreshRules();

      expect((await copy.all()).map(describeFlag)).toEqual([['live', 'boolean', false]]);
    });

    it('returns an empty list when the rules that load hold no flags', async () => {
      const { state, manager } = setupFailing();
      const copy = manager.withDefaults(DefaultsCollection.fromObject(DEFAULTS));
      await copy.all();

      state.failing = false;
      state.flags = [];
      advance(RETRY_SECONDS + 1);

      expect(await copy.all()).toEqual([]);
    });
  });
});
