import { describe, it, expect } from 'vitest';
import { RuleEngine } from '../src/rule-engine';
import { Context, Attribute } from '../src/context';
import type { Rule } from '../src/types';

/**
 * A negated rule is the exact opposite of its positive form, whenever there is
 * something to compare. These cases are shared by the Zenmanage SDKs.
 */
describe('RuleEngine negated rules', () => {
  const engine = new RuleEngine();

  const POSITIVE = ['equal', 'in', 'contains', 'startswith', 'endswith'];
  const NEGATED = ['notequal', 'notin', 'notcontains', 'notstartswith', 'notendswith'];

  const matches = (condition: Record<string, unknown>, context: Context): boolean => {
    const rule = { criteria: condition, value: { value: { boolean: true } } } as unknown as Rule;

    return engine.evaluate([rule], context) !== null;
  };

  const attributeRule = (comparer: string, values: string[]): Record<string, unknown> => ({
    selector: 'attribute',
    selector_subtype: 'groups',
    comparer,
    values,
  });

  const contextRule = (comparer: string, values: unknown): Record<string, unknown> => ({
    selector: 'context',
    comparer,
    values,
  });

  const segmentRule = (comparer: string, values: unknown): Record<string, unknown> => ({
    selector: 'segment',
    comparer,
    values,
  });

  const identified = (type: string, identifier?: string): Context =>
    new Context(type, undefined, identifier);

  const unidentified: Array<[string, Context]> = [
    ['no identifier', identified('user')],
    ['a null identifier', identified('user', null as unknown as string)],
    ['an empty identifier', identified('user', '')],
  ];

  describe('attribute rules', () => {
    const context = new Context('user', undefined, 'a', [
      new Attribute('groups', ['staff', 'beta']),
    ]);

    it.each([
      ['in', ['staff'], true],
      ['notin', ['staff'], false],
      ['notin', ['ops'], true],
      ['notin', ['ops', 'beta'], false],
      ['equal', ['staff'], true],
      ['equal', ['beta'], true],
      ['notequal', ['beta'], false],
      ['notequal', ['ops'], true],
      ['contains', ['bet'], true],
      ['notcontains', ['bet'], false],
      ['notcontains', ['ops'], true],
      ['startswith', ['bet'], true],
      ['notstartswith', ['bet'], false],
      ['notstartswith', ['ops'], true],
      ['endswith', ['aff'], true],
      ['notendswith', ['aff'], false],
      ['notendswith', ['ops'], true],
    ])('groups [staff, beta] %s %j matches: %s', (comparer, values, expected) => {
      expect(matches(attributeRule(comparer, values), context)).toBe(expected);
    });

    const withoutValues: Array<[string, Context]> = [
      ['is missing', new Context('user', undefined, 'a')],
      ['has no values', new Context('user', undefined, 'a', [new Attribute('groups', [])])],
    ];

    describe.each(withoutValues)('when the attribute %s', (_name, bare) => {
      it.each(NEGATED)('%s matches', (comparer) => {
        expect(matches(attributeRule(comparer, ['staff']), bare)).toBe(true);
      });

      it.each(POSITIVE)('%s does not match', (comparer) => {
        expect(matches(attributeRule(comparer, ['staff']), bare)).toBe(false);
      });

      it('isnull matches and notnull does not', () => {
        expect(matches(attributeRule('isnull', []), bare)).toBe(true);
        expect(matches(attributeRule('notnull', []), bare)).toBe(false);
      });
    });
  });

  describe('context rules', () => {
    const alice = [{ identifier: 'alice', type: 'user' }];

    describe.each([
      ['user', 'alice', true],
      ['user', 'bob', false],
      ['organization', 'acme', false],
      ['organization', 'alice', false],
    ])('%s %s against targets [user alice]', (type, identifier, listed) => {
      it.each(['equal', 'in'])('%s matches only a listed context', (comparer) => {
        expect(matches(contextRule(comparer, alice), identified(type, identifier))).toBe(listed);
      });

      it.each(['notequal', 'notin', 'not_equal', 'not_in'])('%s is the opposite', (comparer) => {
        expect(matches(contextRule(comparer, alice), identified(type, identifier))).toBe(!listed);
      });
    });

    it.each(['notequal', 'notin'])(
      'matches %s in the internal rule format when no target applies',
      (operator) => {
        const condition = {
          attribute: 'context',
          operator,
          value: { identifier: 'alice', type: 'user' },
        };

        expect(matches(condition, identified('organization', 'alice'))).toBe(true);
      }
    );

    describe.each(unidentified)('a context with %s', (_name, context) => {
      it.each(['equal', 'in', 'notequal', 'notin'])('never matches (%s)', (comparer) => {
        expect(matches(contextRule(comparer, alice), context)).toBe(false);
        // Nor when no target is of its type.
        expect(
          matches(contextRule(comparer, [{ identifier: 'acme', type: 'organization' }]), context)
        ).toBe(false);
      });
    });

    const noTargets: Array<[string, Record<string, unknown>]> = [
      ['empty', { values: [] }],
      ['missing', {}],
      ['null', { values: null }],
      ['without a readable entry', { values: [{}] }],
      ['a null entry', { values: [null] }],
    ];

    describe.each(noTargets)('with a target list that is %s', (_name, condition) => {
      it.each(['equal', 'in', 'notequal', 'notin'])('never matches (%s)', (comparer) => {
        const rule = { selector: 'context', comparer, ...condition };

        expect(matches(rule, identified('user', 'alice'))).toBe(false);
        expect(matches(rule, identified('organization', 'acme'))).toBe(false);
      });
    });

    it.each([
      ['before a string', [null, 'alice']],
      ['after a string', ['alice', null]],
      ['before an object', [null, { identifier: 'alice', type: 'user' }]],
      ['between a string and an object', ['bob', null, { identifier: 'alice', type: 'user' }]],
    ])('reads the other targets with a null entry %s', (_name, targets) => {
      const context = identified('user', 'alice');

      expect(matches(contextRule('in', targets), context)).toBe(true);
      expect(matches(contextRule('notin', targets), context)).toBe(false);
    });

    it.each(['alice', 'bob'])('notin never matches the listed context %s', (identifier) => {
      const targets = [
        { identifier: 'alice', type: 'user' },
        { identifier: 'bob', type: 'user' },
      ];

      expect(matches(contextRule('notin', targets), identified('user', identifier))).toBe(false);
    });

    // equal and notequal read the first target of the context's type; the API sends one.
    it.each(['alice', 'bob', 'carol'])('notequal is the opposite of equal for %s', (identifier) => {
      const targets = [
        { identifier: 'alice', type: 'user' },
        { identifier: 'bob', type: 'user' },
      ];
      const context = identified('user', identifier);

      expect(matches(contextRule('notequal', targets), context)).toBe(
        !matches(contextRule('equal', targets), context)
      );
    });

    it.each(['contains', 'notcontains', 'startswith', 'notstartswith', 'endswith', 'notendswith'])(
      'leaves %s unmatched when no target applies',
      (comparer) => {
        expect(matches(contextRule(comparer, alice), identified('organization', 'acme'))).toBe(
          false
        );
      }
    );
  });

  describe('segment rules', () => {
    const members = [{ identifier: 'alice', type: 'user' }];

    describe.each([
      ['user', 'alice', true],
      ['user', 'bob', false],
      ['organization', 'alice', false],
    ])('%s %s against members [user alice]', (type, identifier, member) => {
      it.each(['equal', 'in'])('%s matches only a member', (comparer) => {
        expect(matches(segmentRule(comparer, members), identified(type, identifier))).toBe(member);
      });

      it.each(['notequal', 'notin'])('%s matches everyone else', (comparer) => {
        expect(matches(segmentRule(comparer, members), identified(type, identifier))).toBe(!member);
      });
    });

    describe.each(unidentified)('a context with %s', (_name, context) => {
      it.each(['equal', 'in', 'notequal', 'notin'])('never matches (%s)', (comparer) => {
        expect(matches(segmentRule(comparer, members), context)).toBe(false);
        expect(matches(segmentRule(comparer, []), context)).toBe(false);
      });
    });

    it.each(['equal', 'in', 'notequal', 'notin'])(
      'never matches a member list with a null entry (%s)',
      (comparer) => {
        const context = identified('user', 'alice');

        expect(matches(segmentRule(comparer, [null]), context)).toBe(false);
        expect(matches(segmentRule(comparer, [...members, null]), context)).toBe(false);
      }
    );
  });
});
