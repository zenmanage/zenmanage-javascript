import { describe, it, expect } from 'vitest';
import { FlagManager } from '../src/flag-manager';
import { Context } from '../src/context';
import { RuleEngine } from '../src/rule-engine';
import { EvaluationError } from '../src/errors';
import type { FlagData, RolloutData } from '../src/types';
import {
  createMockLogger,
  createCacheWithFlags,
  createMockApiClient,
  buildFlag,
} from './test-utils';

/**
 * ZEN-2591 and ZEN-2592: a flag with no value to serve is treated as missing,
 * and an odd rollout percentage is clamped. Neither may break the other flags.
 */

/** A flag as it can arrive in a rules file, including shapes the types forbid. */
function flagWithout(key: string, target: unknown, rollout?: RolloutData): FlagData {
  return { ...buildFlag({ key, rollout }), target } as FlagData;
}

function rolloutOf(overrides: Partial<RolloutData> = {}): RolloutData {
  return {
    target: { value: { value: { boolean: true } } },
    rules: [],
    percentage: 50,
    salt: 'test-salt',
    status: 'active',
    ...overrides,
  };
}

function managerFor(flags: FlagData[], identifier?: string): FlagManager {
  const manager = new FlagManager(
    createMockApiClient(),
    createCacheWithFlags(flags),
    new RuleEngine(),
    3600,
    createMockLogger()
  );

  return identifier ? manager.withContext(new Context('user', undefined, identifier)) : manager;
}

const unusableTargets: Array<[string, unknown]> = [
  ['an empty target', []],
  ['no target', undefined],
  ['a null target', null],
  ['a target with no value', { version: 'tar_x' }],
  ['a target with an empty value', { value: { value: [] } }],
];

describe('FlagManager with a flag that has no value', () => {
  describe.each(unusableTargets)('%s', (_, target) => {
    const flags = [flagWithout('broken', target), buildFlag({ key: 'fine' })];

    it('serves the inline default', async () => {
      const flag = await managerFor(flags).single('broken', true);

      expect(flag.isEnabled()).toBe(true);
    });

    it('leaves the flag out of all() and keeps the others', async () => {
      const all = await managerFor(flags).all();

      expect(all.map((flag) => flag.getKey())).toEqual(['fine']);
    });

    it('reports the flag as not found without a default', async () => {
      await expect(managerFor(flags).single('broken')).rejects.toThrow(EvaluationError);
    });
  });

  // The API sends no rules with an empty target, so this is a damaged file. The flag still has
  // no value of its own, so a rule doesn't bring it back for the contexts it matches.
  it.each(['user-0', 'user-2'])('stays missing for %s when the file has a rule', async (id) => {
    const rule = {
      criteria: { attribute: 'context', operator: 'equal', value: 'user-0' },
      value: { value: { boolean: true } },
    };
    const manager = managerFor([{ ...flagWithout('ruled', []), rules: [rule] }], id);

    expect((await manager.single('ruled', false)).isEnabled()).toBe(false);
    expect(await manager.all()).toEqual([]);
  });

  // The API sends this for a flag whose first published value is rolling out
  describe('with an active rollout', () => {
    // user-0 is in bucket 34 and user-2 in bucket 98 of 'test-salt'
    const flags = [flagWithout('new-flag', [], rolloutOf())];

    it('serves the rollout value to a context inside the rollout', async () => {
      const manager = managerFor(flags, 'user-0');

      expect((await manager.single('new-flag', false)).isEnabled()).toBe(true);
      expect((await manager.all()).map((flag) => flag.getKey())).toEqual(['new-flag']);
    });

    it('treats the flag as missing for a context outside the rollout', async () => {
      const manager = managerFor(flags, 'user-2');

      expect((await manager.single('new-flag', false)).isEnabled()).toBe(false);
      expect(await manager.all()).toEqual([]);
    });
  });

  it('ignores a rollout that has no value and serves the base value', async () => {
    const rollout = rolloutOf({ target: [] as unknown as RolloutData['target'], percentage: 100 });
    const manager = managerFor([buildFlag({ key: 'base-only', rollout })], 'user-0');

    expect((await manager.single('base-only', true)).isEnabled()).toBe(false);
  });
});

describe('FlagManager with a rollout percentage outside 0 to 100', () => {
  it.each([
    [150, true],
    [-50, false],
  ])('serves the rules file with a percentage of %i', async (percentage, expected) => {
    const flags = [buildFlag({ key: 'odd', rollout: rolloutOf({ percentage }) })];
    const manager = managerFor(flags, 'user-2');

    expect((await manager.single('odd', false)).isEnabled()).toBe(expected);
    expect((await manager.all()).map((flag) => flag.isEnabled())).toEqual([expected]);
  });
});
