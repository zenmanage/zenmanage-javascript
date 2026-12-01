import { describe, it, expect } from 'vitest';
import { Flag } from '../src/flag';
import type { FlagData } from '../src/types';

describe('Flag', () => {
  describe('constructor and getters', () => {
    it('should create a flag', () => {
      const flag = new Flag('1', 'boolean', 'test-flag', 'Test Flag', {
        value: { value: { boolean: true } },
      });

      expect(flag.getVersion()).toBe('1');
      expect(flag.getType()).toBe('boolean');
      expect(flag.getKey()).toBe('test-flag');
      expect(flag.getName()).toBe('Test Flag');
    });
  });

  describe('isEnabled', () => {
    it('should return true for enabled boolean flag', () => {
      const flag = new Flag('1', 'boolean', 'test', 'Test', {
        value: { value: { boolean: true } },
      });
      expect(flag.isEnabled()).toBe(true);
    });

    it('should return false for disabled boolean flag', () => {
      const flag = new Flag('1', 'boolean', 'test', 'Test', {
        value: { value: { boolean: false } },
      });
      expect(flag.isEnabled()).toBe(false);
    });

    it('should return false for non-boolean flags', () => {
      const stringFlag = new Flag('1', 'string', 'test', 'Test', {
        value: { value: { string: 'value' } },
      });
      expect(stringFlag.isEnabled()).toBe(false);

      const numberFlag = new Flag('1', 'number', 'test', 'Test', {
        value: { value: { number: 42 } },
      });
      expect(numberFlag.isEnabled()).toBe(false);
    });
  });

  describe('cross-type coercion table', () => {
    const boolFlag = (value: boolean) =>
      new Flag('1', 'boolean', 'test', 'Test', { value: { value: { boolean: value } } });
    const stringFlag = (value: string) =>
      new Flag('1', 'string', 'test', 'Test', { value: { value: { string: value } } });
    const numberFlag = (value: number) =>
      new Flag('1', 'number', 'test', 'Test', { value: { value: { number: value } } });
    const jsonFlag = (value: object) =>
      new Flag('1', 'json', 'test', 'Test', { value: { value: { json: value } } } as any);

    describe('asBool', () => {
      it('returns the value of a boolean flag', () => {
        expect(boolFlag(true).asBool()).toBe(true);
        expect(boolFlag(false).asBool()).toBe(false);
      });

      it('returns true for every string flag, including the empty string', () => {
        expect(stringFlag('test').asBool()).toBe(true);
        expect(stringFlag('').asBool()).toBe(true);
        expect(stringFlag('false').asBool()).toBe(true);
      });

      it('returns true for every number flag, including 0', () => {
        expect(numberFlag(42).asBool()).toBe(true);
        expect(numberFlag(0).asBool()).toBe(true);
        expect(numberFlag(-1).asBool()).toBe(true);
      });

      it('returns true for a json value regardless of content', () => {
        expect(jsonFlag({ mode: 'light' }).asBool()).toBe(true);
        expect(jsonFlag([]).asBool()).toBe(true);
        expect(jsonFlag({}).asBool()).toBe(true);
      });

      it('returns false when the value has no recognized wrapper', () => {
        const flag = new Flag('1', 'string', 'test', 'Test', { value: { value: {} } } as any);
        expect(flag.asBool()).toBe(false);
      });
    });

    describe('asString', () => {
      it('returns the value of a string flag', () => {
        expect(stringFlag('hello').asString()).toBe('hello');
        expect(stringFlag('').asString()).toBe('');
      });

      it('returns an empty string for a boolean flag', () => {
        expect(boolFlag(true).asString()).toBe('');
        expect(boolFlag(false).asString()).toBe('');
      });

      it('returns an empty string for a number flag', () => {
        expect(numberFlag(42).asString()).toBe('');
        expect(numberFlag(0).asString()).toBe('');
      });

      it('returns an empty string for a json value instead of stringifying it', () => {
        expect(jsonFlag({ mode: 'light' }).asString()).toBe('');
      });

      it('returns an empty string when the value has no recognized wrapper', () => {
        const flag = new Flag('1', 'string', 'test', 'Test', { value: { value: {} } } as any);
        expect(flag.asString()).toBe('');
      });
    });

    describe('asNumber', () => {
      it('returns the value of a number flag', () => {
        expect(numberFlag(42).asNumber()).toBe(42);
        expect(numberFlag(3.14).asNumber()).toBe(3.14);
        expect(numberFlag(-7).asNumber()).toBe(-7);
        expect(numberFlag(0).asNumber()).toBe(0);
      });

      it('returns 0 for a string flag, even when it holds a number', () => {
        expect(stringFlag('42').asNumber()).toBe(0);
        expect(stringFlag('3.14').asNumber()).toBe(0);
        expect(stringFlag('12px').asNumber()).toBe(0);
        expect(stringFlag('invalid').asNumber()).toBe(0);
      });

      it('returns 0 for a boolean flag', () => {
        expect(boolFlag(true).asNumber()).toBe(0);
        expect(boolFlag(false).asNumber()).toBe(0);
      });

      it('returns 0 for a json value', () => {
        expect(jsonFlag({ count: 42 }).asNumber()).toBe(0);
      });
    });

    describe('isEnabled and asJson are unchanged', () => {
      it('isEnabled is true only for a boolean flag set to true', () => {
        expect(boolFlag(true).isEnabled()).toBe(true);
        expect(boolFlag(false).isEnabled()).toBe(false);
        expect(numberFlag(1).isEnabled()).toBe(false);
        expect(stringFlag('on').isEnabled()).toBe(false);
      });

      it('asJson returns {} for a non-json flag', () => {
        expect(boolFlag(true).asJson()).toEqual({});
        expect(stringFlag('{"a":1}').asJson()).toEqual({});
        expect(numberFlag(1).asJson()).toEqual({});
      });
    });
  });

  describe('asJson', () => {
    it('should return the decoded object value', () => {
      const flag = new Flag('1', 'json', 'test', 'Test', {
        value: { value: { json: { mode: 'light', accent: '#4f46e5' } } },
      });
      expect(flag.asJson()).toEqual({ mode: 'light', accent: '#4f46e5' });
    });

    it('should return the decoded array value', () => {
      const flag = new Flag('1', 'json', 'test', 'Test', {
        value: { value: { json: [1, 2, 3] } },
      });
      expect(flag.asJson()).toEqual([1, 2, 3]);
    });

    it('should return an empty object for non-json flags', () => {
      const boolFlag = new Flag('1', 'boolean', 'test', 'Test', {
        value: { value: { boolean: true } },
      });
      expect(boolFlag.asJson()).toEqual({});

      const stringFlag = new Flag('1', 'string', 'test', 'Test', {
        value: { value: { string: 'hello' } },
      });
      expect(stringFlag.asJson()).toEqual({});
    });

    it('should return an empty object for a bare JSON scalar', () => {
      const flag = new Flag('1', 'json', 'test', 'Test', {
        value: { value: { json: 5 as unknown as Record<string, unknown> } },
      });
      expect(flag.asJson()).toEqual({});
    });
  });

  describe('getValue', () => {
    it('should return the raw value for boolean', () => {
      const flag = new Flag('1', 'boolean', 'test', 'Test', {
        value: { value: { boolean: true } },
      });
      expect(flag.getValue()).toBe(true);
    });

    it('should return the raw value for string', () => {
      const flag = new Flag('1', 'string', 'test', 'Test', {
        value: { value: { string: 'hello' } },
      });
      expect(flag.getValue()).toBe('hello');
    });

    it('should return the raw value for number', () => {
      const flag = new Flag('1', 'number', 'test', 'Test', { value: { value: { number: 42 } } });
      expect(flag.getValue()).toBe(42);
    });

    it('should return the raw value for json', () => {
      const flag = new Flag('1', 'json', 'test', 'Test', {
        value: { value: { json: { mode: 'light' } } },
      });
      expect(flag.getValue()).toEqual({ mode: 'light' });
    });
  });

  describe('fromObject', () => {
    it('should create flag from object', () => {
      const data: FlagData = {
        version: '1',
        type: 'boolean',
        key: 'test-flag',
        name: 'Test Flag',
        target: { value: { value: { boolean: true } } },
        rules: [],
      };

      const flag = Flag.fromObject(data);
      expect(flag.getKey()).toBe('test-flag');
      expect(flag.getName()).toBe('Test Flag');
      expect(flag.isEnabled()).toBe(true);
    });

    it('should handle missing rules', () => {
      const data: FlagData = {
        version: '1',
        type: 'string',
        key: 'test-flag',
        name: 'Test Flag',
        target: { value: { value: { string: 'value' } } },
      };

      const flag = Flag.fromObject(data);
      expect(flag.getRules()).toEqual([]);
    });
  });

  describe('toJSON', () => {
    it('should serialize to JSON', () => {
      const flag = new Flag(
        '1',
        'boolean',
        'test-flag',
        'Test Flag',
        { value: { value: { boolean: true } } },
        []
      );

      const json = flag.toJSON();
      expect(json).toEqual({
        version: '1',
        type: 'boolean',
        key: 'test-flag',
        name: 'Test Flag',
        target: { value: { value: { boolean: true } } },
        rules: [],
      });
    });
  });
});
