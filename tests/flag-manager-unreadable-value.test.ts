import { describe, it, expect } from 'vitest';
import { FlagManager } from '../src/flag-manager';
import { Flag } from '../src/flag';
import { Context } from '../src/context';
import { RuleEngine } from '../src/rule-engine';
import { DefaultsCollection } from '../src/defaults-collection';
import { EvaluationError } from '../src/errors';
import type { FlagData, FlagType, RolloutData, Rule } from '../src/types';
import {
  createMockLogger,
  createCacheWithFlags,
  createMockApiClient,
  buildFlag,
} from './test-utils';

/**
 * A flag of a known type whose chosen value the SDK can't read is missing. The value is
 * checked after the rollout and the rules have chosen it: `single()` serves the default and
 * `all()` leaves the flag out for a context that is served such a value, and every other
 * context is served as before.
 */

type Wrapper = Record<string, unknown>;

const ODD: Wrapper = { duration: 'PT5S' };

/** What a value can hold that a string flag can't read. */
const unreadable: Array<[string, Wrapper]> = [
  ['an unknown wrapper', ODD],
  ['a value of another type', { boolean: true }],
  ['a wrapper of the wrong shape', { string: 7 }],
  ['a null wrapper', { string: null }],
];

function value(wrapper: Wrapper): { version: string; value: Wrapper } {
  return { version: '1', value: wrapper };
}

function target(wrapper: Wrapper) {
  return { version: '1', value: value(wrapper) } as FlagData['target'];
}

function ruleFor(wrapper: Wrapper, who = 'alice'): Rule {
  return {
    version: '1',
    criteria: { attribute: 'context', operator: 'equal', value: who },
    value: value(wrapper),
  } as Rule;
}

function rolloutOf(wrapper: Wrapper, percentage = 100, rules: Rule[] = []): RolloutData {
  return {
    target: target(wrapper),
    rules,
    percentage,
    salt: 'salt',
    status: 'active',
  };
}

function stringFlag(overrides: Partial<FlagData> = {}, key = 'odd'): FlagData {
  return buildFlag({
    type: 'string',
    key,
    target: target({ string: 'base' }),
    ...overrides,
  });
}

const GOOD = stringFlag({ target: target({ string: 'live' }) }, 'good');

function managerFor(flags: FlagData[], who?: string, defaults?: DefaultsCollection) {
  const apiClient = createMockApiClient();
  const logger = createMockLogger();
  let manager = new FlagManager(
    apiClient,
    createCacheWithFlags(flags),
    new RuleEngine(),
    3600,
    logger
  );
  if (who) {
    manager = manager.withContext(new Context('user', undefined, who));
  }
  if (defaults) {
    manager = manager.withDefaults(defaults);
  }
  return { manager, apiClient, logger };
}

const keys = async (manager: FlagManager) => (await manager.all()).map((f) => f.getKey());

describe('FlagManager with a value the SDK can not read', () => {
  describe.each(unreadable)('base value is %s', (_name, wrapper) => {
    const flags = [stringFlag({ target: target(wrapper) }), GOOD];

    it('serves the default and leaves the flag out of all()', async () => {
      const { manager } = managerFor(flags, 'bob');

      expect((await manager.single('odd', 'fallback')).asString()).toBe('fallback');
      expect((await manager.single('good')).asString()).toBe('live');
      expect(await keys(manager)).toEqual(['good']);
      await expect(manager.single('odd')).rejects.toThrow(EvaluationError);
    });

    it('reports usage with the default, as for any missing flag', async () => {
      const { manager, apiClient } = managerFor(flags, 'bob');

      await manager.single('odd', 'fallback');

      expect(apiClient.reportUsage).toHaveBeenCalledWith('odd', expect.anything(), 'fallback');
    });
  });

  it('serves a default from the collection', async () => {
    const defaults = DefaultsCollection.fromObject({ odd: 'from-collection' });
    const { manager } = managerFor([stringFlag({ target: target(ODD) })], 'bob', defaults);

    expect((await manager.single('odd')).asString()).toBe('from-collection');
  });

  describe.each(unreadable)('value of a matching rule is %s', (_name, wrapper) => {
    const rules = [ruleFor(wrapper), ruleFor({ string: 'second' })];
    const flags = [stringFlag({ rules })];

    it('is missing for the context that matches, without falling through', async () => {
      const { manager } = managerFor(flags, 'alice');

      expect((await manager.single('odd', 'fallback')).asString()).toBe('fallback');
      expect(await keys(manager)).toEqual([]);
    });

    it('is served as before to every other context', async () => {
      const { manager } = managerFor(flags, 'bob');

      expect((await manager.single('odd', 'fallback')).asString()).toBe('base');
      expect(await keys(manager)).toEqual(['odd']);
    });
  });

  describe.each(unreadable)('rollout value is %s', (_name, wrapper) => {
    it('is missing inside the rollout', async () => {
      const { manager } = managerFor([stringFlag({ rollout: rolloutOf(wrapper, 100) })], 'alice');

      expect((await manager.single('odd', 'fallback')).asString()).toBe('fallback');
      expect(await keys(manager)).toEqual([]);
    });

    it('keeps the base value outside the rollout', async () => {
      const { manager } = managerFor([stringFlag({ rollout: rolloutOf(wrapper, 0) })], 'alice');

      expect((await manager.single('odd', 'fallback')).asString()).toBe('base');
      expect(await keys(manager)).toEqual(['odd']);
    });
  });

  it('is missing when a rule of the rollout matches an unreadable value', async () => {
    const rollout = rolloutOf({ string: 'rolled' }, 100, [ruleFor(ODD)]);
    const flags = [stringFlag({ rollout })];

    expect((await managerFor(flags, 'alice').manager.single('odd', 'fb')).asString()).toBe('fb');
    expect((await managerFor(flags, 'bob').manager.single('odd', 'fb')).asString()).toBe('rolled');
  });

  it('serves a readable rule over an unreadable base value', async () => {
    const flags = [stringFlag({ target: target(ODD), rules: [ruleFor({ string: 'ruled' })] })];

    expect((await managerFor(flags, 'alice').manager.single('odd', 'fb')).asString()).toBe('ruled');
    expect((await managerFor(flags, 'bob').manager.single('odd', 'fb')).asString()).toBe('fb');
  });

  it('serves a readable rollout over an unreadable base value', async () => {
    const flags = [stringFlag({ target: target(ODD), rollout: rolloutOf({ string: 'rolled' }) })];

    expect((await managerFor(flags, 'alice').manager.single('odd', 'fb')).asString()).toBe(
      'rolled'
    );
    // Without an identifier a context is never inside the rollout
    expect((await managerFor(flags).manager.single('odd', 'fb')).asString()).toBe('fb');
  });

  describe('is checked against the type of the flag', () => {
    const wrongFor: Array<[FlagType, Wrapper]> = [
      ['boolean', { string: 'yes' }],
      ['boolean', { boolean: 'true' }],
      ['number', { string: '1' }],
      ['number', { number: '1' }],
      ['number', { number: true }],
      ['json', { string: 'x' }],
      ['json', { json: 5 }],
      ['json', { json: 'text' }],
      ['json', { json: true }],
      ['json', { json: null }],
    ];

    it.each(wrongFor)('%s flag with %j is missing', async (type, wrapper) => {
      const flags = [stringFlag({ type, target: target(wrapper) }), GOOD];
      const { manager } = managerFor(flags, 'bob');

      expect(await keys(manager)).toEqual(['good']);
      expect((await manager.single('odd', 'fallback')).asString()).toBe('fallback');
    });

    const rightFor: Array<[FlagType, Wrapper]> = [
      ['boolean', { boolean: false }],
      ['string', { string: '' }],
      ['number', { number: 0 }],
      ['number', { number: 1.5 }],
      ['json', { json: {} }],
      ['json', { json: [] }],
      ['json', { json: { a: 1 } }],
    ];

    it.each(rightFor)('%s flag with a falsy or empty %j is still served', async (type, wrapper) => {
      const { manager } = managerFor([stringFlag({ type, target: target(wrapper) })], 'bob');

      expect(await keys(manager)).toEqual(['odd']);
    });
  });

  it('reports usage without a default for a flag it serves', async () => {
    const { manager, apiClient } = managerFor([stringFlag()], 'bob');

    await manager.single('odd');

    expect(apiClient.reportUsage).toHaveBeenCalledWith('odd', expect.anything(), undefined);
  });

  it('logs the flag key at debug level', async () => {
    const { manager, logger } = managerFor([stringFlag({ target: target(ODD) })], 'bob');

    await manager.single('odd', 'fallback');

    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining("can't read"), {
      key: 'odd',
    });
  });
});

describe('Flag.hasReadableValue()', () => {
  const build = (type: FlagType, raw: unknown) =>
    new Flag('1', type, 'k', 'k', { value: { value: raw } } as FlagData['target']);

  it('is true for a value of the flag type', () => {
    expect(build('string', { string: 'x' }).hasReadableValue()).toBe(true);
  });

  it('is false for a value that is not an object', () => {
    expect(build('string', 'plain').hasReadableValue()).toBe(false);
    expect(build('string', null).hasReadableValue()).toBe(false);
    expect(build('string', {}).hasReadableValue()).toBe(false);
  });

  it('is false for a wrapper of another type', () => {
    expect(build('boolean', { string: 'x' }).hasReadableValue()).toBe(false);
  });

  it('is false for a flag type this release does not know', () => {
    expect(build('duration' as FlagType, { duration: 'PT5S' }).hasReadableValue()).toBe(false);
  });

  it('is false when the target has no value at all', () => {
    const flag = new Flag('1', 'string', 'k', 'k', {} as FlagData['target']);

    expect(flag.hasReadableValue()).toBe(false);
  });
});
