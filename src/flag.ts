import type {
  FlagData,
  FlagType,
  FlagValue,
  JsonValue,
  Rule,
  FlagTarget,
  RolloutData,
} from './types';

/**
 * Represents a feature flag with its metadata, rules, and target value
 */
export class Flag {
  constructor(
    private readonly version: string,
    private readonly type: FlagType,
    private readonly key: string,
    private readonly name: string,
    private readonly target: FlagTarget,
    private readonly rules: Rule[] = [],
    private readonly rollout?: RolloutData
  ) {}

  getVersion(): string {
    return this.version;
  }

  getType(): FlagType {
    return this.type;
  }

  getKey(): string {
    return this.key;
  }

  getName(): string {
    return this.name;
  }

  getTarget(): FlagTarget {
    return this.target;
  }

  getRules(): Rule[] {
    return this.rules;
  }

  getRollout(): RolloutData | undefined {
    return this.rollout;
  }

  /**
   * Whether the flag holds a value of its own type to serve.
   *
   * A value in a wrapper this release doesn't know (`{ duration: 'PT5S' }` in a string
   * flag), a value of another type, and a json value that isn't an object or an array are
   * not readable. The accessors below don't check this: the flag manager does, after the
   * rollout and the rules have chosen the value.
   */
  hasReadableValue(): boolean {
    // Typed as loosely as a rules file can be damaged: a rule with no value, say, gives a target with none
    const target: { value?: { value?: unknown } } = this.target;
    const value = target.value?.value;
    if (typeof value !== 'object' || value === null) {
      return false;
    }

    const wrapper = value as Record<string, unknown>;
    switch (this.type) {
      case 'boolean':
        return typeof wrapper.boolean === 'boolean';
      case 'string':
        return typeof wrapper.string === 'string';
      case 'number':
        return typeof wrapper.number === 'number';
      case 'json':
        return typeof wrapper.json === 'object' && wrapper.json !== null;
      default:
        return false;
    }
  }

  /**
   * Check if this flag is of type boolean and is enabled (true)
   */
  isEnabled(): boolean {
    if (this.type !== 'boolean') {
      return false;
    }

    const value = this.target.value.value;
    if ('boolean' in value) {
      return Boolean(value.boolean);
    }

    return Boolean(value);
  }

  /**
   * Get the flag value as a boolean.
   *
   * A boolean flag returns its value. Every other flag type returns `true`,
   * so a string or number flag is never read as "off" because its value is
   * `""` or `0`. A value with no recognized wrapper returns `false`.
   */
  asBool(): boolean {
    const value = this.target.value.value;
    if ('boolean' in value) {
      return Boolean(value.boolean);
    }
    return 'string' in value || 'number' in value || 'json' in value;
  }

  /**
   * Get the flag value as a string.
   *
   * Only a string flag returns its value. Every other flag type returns `""`.
   */
  asString(): string {
    const value = this.target.value.value;
    if ('string' in value) {
      return String(value.string);
    }
    return '';
  }

  /**
   * Get the flag value as a number.
   *
   * Only a number flag returns its value. Every other flag type returns `0`,
   * including a string that holds a number.
   */
  asNumber(): number {
    const value = this.target.value.value;
    if ('number' in value) {
      return Number(value.number);
    }
    return 0;
  }

  /**
   * Get the flag value as decoded JSON (an object or array).
   *
   * Returns an empty object for a non-json flag, or for a json flag whose
   * decoded value isn't itself an object/array (e.g. a bare JSON scalar) —
   * the same safe-zero-value fallback the other accessors use for their types.
   */
  asJson(): JsonValue {
    const value = this.target.value.value;
    if ('json' in value && value.json !== null && typeof value.json === 'object') {
      return value.json;
    }
    return {};
  }

  /**
   * Get the raw flag value
   */
  getValue(): FlagValue {
    const value = this.target.value.value;
    if ('boolean' in value) return value.boolean as boolean;
    if ('string' in value) return value.string as string;
    if ('number' in value) return value.number as number;
    if ('json' in value) return value.json as JsonValue;
    // Fallback: return the first value found or empty string
    const firstValue = Object.values(value)[0];
    return firstValue !== undefined ? firstValue : '';
  }

  /**
   * Create a Flag from API data
   */
  static fromObject(data: FlagData): Flag {
    return new Flag(
      data.version,
      data.type,
      data.key,
      data.name,
      data.target,
      data.rules || [],
      data.rollout
    );
  }

  toJSON(): FlagData {
    const data: FlagData = {
      version: this.version,
      type: this.type,
      key: this.key,
      name: this.name,
      target: this.target,
      rules: this.rules,
    };

    if (this.rollout) {
      data.rollout = this.rollout;
    }

    return data;
  }
}
