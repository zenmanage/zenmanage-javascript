import type { Context } from './context';
import { rawIdentifiers, type IdentifierMatcher } from './identifier-hash';
import type { Rule, RuleCondition, RuleContextTarget } from './types';

/**
 * Raw condition shape as delivered by the CDN:
 *   { selector, selector_subtype?, comparer, values: string[] | CdnTarget[] }
 * The rule engine normalises this into the internal RuleCondition format before evaluation.
 */
/** One entry of a CDN `values` array. A `null` entry can't be read. */
type CdnRuleValue = string | { identifier: string; type?: string | null } | null;

interface CdnRuleCondition {
  selector: string;
  selector_subtype?: string | null;
  comparer: string;
  values?: CdnRuleValue[];
}

/**
 * Segment comparers, each with whether it matches the segment's members (true) or everyone
 * else (false).
 */
const SEGMENT_COMPARERS = new Map([
  ['equal', true],
  ['in', true],
  ['notequal', false],
  ['notin', false],
]);

/**
 * Rule engine for evaluating flag rules against context
 */
export class RuleEngine {
  /**
   * Evaluate rules against a context
   * Returns the matching rule or null if no rules match
   *
   * @param matcher - How the rules file lists identifiers, see `identifierMatcher()`. Left
   *   out, they are compared as they are.
   */
  evaluate(
    rules: Rule[],
    context: Context,
    matcher: IdentifierMatcher = rawIdentifiers
  ): Rule | null {
    // Rules are evaluated in order - first match wins
    for (const rule of rules) {
      if (this.evaluateRule(rule, context, matcher)) {
        return rule;
      }
    }

    return null;
  }

  /**
   * Evaluate a single rule against context
   * All clauses must match for the rule to match
   */
  private evaluateRule(rule: Rule, context: Context, matcher: IdentifierMatcher): boolean {
    // Handle both 'clauses' (array) and 'criteria' (single condition)
    if (rule.clauses && rule.clauses.length > 0) {
      // All clauses must match (AND logic)
      return rule.clauses.every((clause) => this.evaluateClause(clause, context, matcher));
    }

    if (rule.criteria) {
      // Single criteria condition
      return this.evaluateClause(rule.criteria, context, matcher);
    }

    // No conditions means rule matches
    return true;
  }

  /**
   * Evaluate a single clause against context
   */
  private evaluateClause(
    rawClause: RuleCondition,
    context: Context,
    matcher: IdentifierMatcher
  ): boolean {
    const clause = this.normalizeCdnClause(rawClause);

    if (clause.attribute === 'context' || clause.attribute === 'segment') {
      return this.evaluateContextClause(clause, context, matcher);
    }

    const attribute = context.getAttribute(clause.attribute);

    if (!attribute) {
      switch (clause.operator) {
        case 'isnull':
        case 'notequal':
        case 'notin':
        case 'notcontains':
        case 'notstartswith':
        case 'notendswith':
          return true;
        default:
          return false;
      }
    }

    const attributeValues = attribute.getValues();
    const attributeClauseValue = this.toAttributeClauseValue(clause.value);

    switch (clause.operator) {
      case 'equal':
        return this.evaluateEquals(attributeValues, attributeClauseValue);

      case 'notequal':
        return !this.evaluateEquals(attributeValues, attributeClauseValue);

      case 'contains':
        return this.evaluateContains(attributeValues, attributeClauseValue);

      case 'notcontains':
        return !this.evaluateContains(attributeValues, attributeClauseValue);

      case 'in':
        return this.evaluateIn(attributeValues, attributeClauseValue);

      case 'notin':
        return !this.evaluateIn(attributeValues, attributeClauseValue);

      case 'startswith':
        return this.evaluateStartsWith(attributeValues, attributeClauseValue);

      case 'notstartswith':
        return !this.evaluateStartsWith(attributeValues, attributeClauseValue);

      case 'endswith':
        return this.evaluateEndsWith(attributeValues, attributeClauseValue);

      case 'notendswith':
        return !this.evaluateEndsWith(attributeValues, attributeClauseValue);

      case 'gt':
        return this.evaluateGreaterThan(attributeValues, attributeClauseValue);

      case 'gte':
        return this.evaluateGreaterThanOrEqual(attributeValues, attributeClauseValue);

      case 'lt':
        return this.evaluateLessThan(attributeValues, attributeClauseValue);

      case 'lte':
        return this.evaluateLessThanOrEqual(attributeValues, attributeClauseValue);

      case 'isnull':
        return attributeValues.every((v) => v === '');

      case 'notnull':
        return attributeValues.some((v) => v !== '');

      default:
        return false;
    }
  }

  /**
   * Normalise a condition that may be in CDN format
   * (selector/selector_subtype/comparer/values) into the internal format
   * (attribute/operator/value). Conditions already in internal format are
   * returned unchanged.
   */
  private normalizeCdnClause(clause: RuleCondition): RuleCondition {
    const raw = clause as unknown as CdnRuleCondition;
    if (raw.selector === undefined) {
      return clause;
    }

    const attribute = raw.selector === 'attribute' ? (raw.selector_subtype ?? '') : raw.selector;

    // Normalise operator: lowercase, strip hyphens/spaces/underscores so that
    // "not_equal" → "notequal", "starts_with" → "startswith", etc.
    const operator = raw.comparer.toLowerCase().replace(/[-_ ]/g, '');

    // A segment keeps an empty list apart from a missing one: only the first is an empty segment.
    const value =
      raw.selector === 'segment' && !raw.values?.length
        ? ((raw.values as string[] | undefined) ?? undefined)
        : this.normalizeCdnValues(raw.values ?? []);

    return { attribute, operator, value };
  }

  /**
   * Convert CDN `values` array into the internal clause value type. The entries are passed
   * through as they are: whatever reads them skips one it can't use, such as `null`.
   */
  private normalizeCdnValues(values: CdnRuleValue[]): string[] | RuleContextTarget[] | undefined {
    return values.length === 0 ? undefined : (values as string[] | RuleContextTarget[]);
  }

  private evaluateContextClause(
    clause: RuleCondition,
    context: Context,
    matcher: IdentifierMatcher
  ): boolean {
    // Whether there is an identifier is decided on the raw one, before any hashing
    const rawIdentifier = context.getIdentifier();
    if (!rawIdentifier) {
      return false;
    }

    // Null when the file's identifiers can't be matched: then no rule on them matches,
    // negated or not
    const identifier = matcher(rawIdentifier);
    if (identifier === null) {
      return false;
    }

    const contextType = context.getType();
    const targets = this.toContextTargets(clause.value);
    const matchingTargets = targets
      .filter((target) => target.type == null || target.type === contextType)
      .map((target) => target.identifier);

    // A segment's values are its member list, so every one of them counts. An empty list is
    // an empty segment, which leaves everyone outside it.
    const matchesMembers =
      clause.attribute === 'segment' ? SEGMENT_COMPARERS.get(clause.operator) : undefined;
    if (matchesMembers !== undefined) {
      // A missing or unreadable member list isn't an empty segment: nothing matches it.
      return (
        this.isMemberList(clause.value, targets) &&
        matchingTargets.includes(identifier) === matchesMembers
      );
    }

    // A rule without targets matches nothing, negated or not. One whose targets are all of
    // other types still has something to compare: `equal` and `in` don't match, so their
    // opposites do.
    if (targets.length === 0) {
      return false;
    }

    const values = [identifier];

    switch (clause.operator) {
      case 'equal':
        return this.evaluateEquals(values, matchingTargets);

      case 'notequal':
        return !this.evaluateEquals(values, matchingTargets);

      case 'in':
        return this.evaluateIn(values, matchingTargets);

      case 'notin':
        return !this.evaluateIn(values, matchingTargets);

      default:
        return false;
    }
  }

  /** Whether every entry of a segment rule's value was read as a member. */
  private isMemberList(clauseValue: RuleCondition['value'], targets: RuleContextTarget[]): boolean {
    if (clauseValue === undefined) {
      return false;
    }

    return targets.length === (Array.isArray(clauseValue) ? clauseValue.length : 1);
  }

  private toContextTargets(
    clauseValue: string | string[] | RuleContextTarget | RuleContextTarget[] | undefined
  ): RuleContextTarget[] {
    if (clauseValue === undefined) {
      return [];
    }

    if (typeof clauseValue === 'string') {
      return [{ identifier: clauseValue, type: null }];
    }

    if (Array.isArray(clauseValue)) {
      const targets: RuleContextTarget[] = [];

      for (const item of clauseValue) {
        if (typeof item === 'string') {
          targets.push({ identifier: item, type: null });
          continue;
        }

        if (item && typeof item.identifier === 'string') {
          targets.push({ identifier: item.identifier, type: item.type ?? null });
        }
      }

      return targets;
    }

    if (typeof clauseValue.identifier === 'string') {
      return [{ identifier: clauseValue.identifier, type: clauseValue.type ?? null }];
    }

    return [];
  }

  private toAttributeClauseValue(
    clauseValue: string | string[] | RuleContextTarget | RuleContextTarget[] | undefined
  ): string | string[] | undefined {
    if (clauseValue === undefined) {
      return undefined;
    }

    if (typeof clauseValue === 'string') {
      return clauseValue;
    }

    if (Array.isArray(clauseValue)) {
      if (clauseValue.every((item) => typeof item === 'string')) {
        return clauseValue;
      }

      return undefined;
    }

    return undefined;
  }

  private evaluateEquals(values: string[], clauseValue: string | string[] | undefined): boolean {
    if (clauseValue === undefined) return false;
    const target = Array.isArray(clauseValue) ? clauseValue[0] : clauseValue;
    return values.some((v) => v === target);
  }

  private evaluateContains(values: string[], clauseValue: string | string[] | undefined): boolean {
    if (clauseValue === undefined) return false;
    const target = Array.isArray(clauseValue) ? clauseValue[0] : clauseValue;
    return values.some((v) => v.includes(target));
  }

  private evaluateIn(values: string[], clauseValue: string | string[] | undefined): boolean {
    if (clauseValue === undefined) return false;
    const targets = Array.isArray(clauseValue) ? clauseValue : [clauseValue];
    return values.some((v) => targets.includes(v));
  }

  private evaluateStartsWith(
    values: string[],
    clauseValue: string | string[] | undefined
  ): boolean {
    if (clauseValue === undefined) return false;
    const target = Array.isArray(clauseValue) ? clauseValue[0] : clauseValue;
    return values.some((v) => v.startsWith(target));
  }

  private evaluateEndsWith(values: string[], clauseValue: string | string[] | undefined): boolean {
    if (clauseValue === undefined) return false;
    const target = Array.isArray(clauseValue) ? clauseValue[0] : clauseValue;
    return values.some((v) => v.endsWith(target));
  }

  private evaluateGreaterThan(
    values: string[],
    clauseValue: string | string[] | undefined
  ): boolean {
    if (clauseValue === undefined) return false;
    const target = Array.isArray(clauseValue) ? clauseValue[0] : clauseValue;
    const targetNum = parseFloat(target);
    if (isNaN(targetNum)) return false;
    return values.some((v) => {
      const num = parseFloat(v);
      return !isNaN(num) && num > targetNum;
    });
  }

  private evaluateGreaterThanOrEqual(
    values: string[],
    clauseValue: string | string[] | undefined
  ): boolean {
    if (clauseValue === undefined) return false;
    const target = Array.isArray(clauseValue) ? clauseValue[0] : clauseValue;
    const targetNum = parseFloat(target);
    if (isNaN(targetNum)) return false;
    return values.some((v) => {
      const num = parseFloat(v);
      return !isNaN(num) && num >= targetNum;
    });
  }

  private evaluateLessThan(values: string[], clauseValue: string | string[] | undefined): boolean {
    if (clauseValue === undefined) return false;
    const target = Array.isArray(clauseValue) ? clauseValue[0] : clauseValue;
    const targetNum = parseFloat(target);
    if (isNaN(targetNum)) return false;
    return values.some((v) => {
      const num = parseFloat(v);
      return !isNaN(num) && num < targetNum;
    });
  }

  private evaluateLessThanOrEqual(
    values: string[],
    clauseValue: string | string[] | undefined
  ): boolean {
    if (clauseValue === undefined) return false;
    const target = Array.isArray(clauseValue) ? clauseValue[0] : clauseValue;
    const targetNum = parseFloat(target);
    if (isNaN(targetNum)) return false;
    return values.some((v) => {
      const num = parseFloat(v);
      return !isNaN(num) && num <= targetNum;
    });
  }
}
