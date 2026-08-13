import { describe, expect, it } from 'vitest';
import { SamplingPolicy, TraceSamplerError } from '../src/index.js';

describe('SamplingPolicy rates', () => {
  it('falls back to the default rate', () => {
    const policy = new SamplingPolicy({ defaultRate: 0.05 });
    expect(policy.rateFor({ route: '/anything', error: false })).toBe(0.05);
  });

  it('applies a route rule', () => {
    const policy = new SamplingPolicy({ defaultRate: 0.01, rules: [{ route: '/checkout', rate: 0.5 }] });
    expect(policy.rateFor({ route: '/checkout', error: false })).toBe(0.5);
    expect(policy.rateFor({ route: '/health', error: false })).toBe(0.01);
  });

  it('applies an error rule to any route', () => {
    const policy = new SamplingPolicy({ defaultRate: 0.01, rules: [{ error: true, rate: 1 }] });
    expect(policy.rateFor({ route: '/health', error: true })).toBe(1);
    expect(policy.rateFor({ route: '/health', error: false })).toBe(0.01);
  });

  it('prefers the more specific rule', () => {
    const policy = new SamplingPolicy({
      defaultRate: 0.01,
      rules: [
        { route: '/checkout', rate: 0.5 },
        { route: '/checkout', error: true, rate: 1 },
      ],
    });
    expect(policy.rateFor({ route: '/checkout', error: true })).toBe(1);
    expect(policy.rateFor({ route: '/checkout', error: false })).toBe(0.5);
  });

  it('treats an absent route as a route no route rule matches', () => {
    const policy = new SamplingPolicy({ defaultRate: 0.02, rules: [{ route: '/checkout', rate: 1 }] });
    expect(policy.rateFor({ route: undefined, error: false })).toBe(0.02);
  });

  it('reports maxRate as the highest rate anything can draw', () => {
    const policy = new SamplingPolicy({
      defaultRate: 0.01,
      rules: [{ route: '/a', rate: 0.3 }, { error: true, route: '/a', rate: 0.9 }],
    });
    expect(policy.maxRate).toBe(0.9);
  });

  it('reports maxRate as the default rate when there are no rules', () => {
    expect(new SamplingPolicy({ defaultRate: 0.25 }).maxRate).toBe(0.25);
  });

  it('accepts a rate of zero as never keep', () => {
    const policy = new SamplingPolicy({ defaultRate: 0, rules: [{ error: true, rate: 1 }] });
    expect(policy.rateFor({ route: '/x', error: false })).toBe(0);
    expect(policy.rateFor({ route: '/x', error: true })).toBe(1);
  });
});

describe('SamplingPolicy configuration guards', () => {
  it('refuses a rate above one', () => {
    expect(() => new SamplingPolicy({ defaultRate: 1.5 })).toThrow(/not a probability in \[0, 1\]/);
  });

  it('refuses a negative rate', () => {
    expect(() => new SamplingPolicy({ defaultRate: 0.1, rules: [{ route: '/a', rate: -0.2 }] })).toThrow(
      /not a probability/,
    );
  });

  it('refuses a NaN rate', () => {
    expect(() => new SamplingPolicy({ defaultRate: Number.NaN })).toThrow(/not a probability/);
  });

  it('names the offending rule in the message', () => {
    expect(() => new SamplingPolicy({ defaultRate: 0.1, rules: [{ route: '/pay', error: true, rate: 4 }] })).toThrow(
      /route \/pay and error true/,
    );
  });

  it('refuses an empty route on a rule', () => {
    expect(() => new SamplingPolicy({ defaultRate: 0.1, rules: [{ route: '', rate: 0.5 }] })).toThrow(
      /A rule has an empty route/,
    );
  });

  it('refuses two rules with the same matcher', () => {
    try {
      new SamplingPolicy({ defaultRate: 0.1, rules: [{ route: '/a', rate: 0.2 }, { route: '/a', rate: 0.2 }] });
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as TraceSamplerError).code).toBe('ambiguousPolicy');
      expect((error as Error).message).toMatch(/depends on array order/);
    }
  });

  it('refuses two equally specific rules that disagree on the rate', () => {
    try {
      new SamplingPolicy({ defaultRate: 0.01, rules: [{ route: '/a', rate: 0.2 }, { error: true, rate: 1 }] });
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as TraceSamplerError).code).toBe('ambiguousPolicy');
      expect((error as Error).message).toMatch(/A trace on route \/a with error true matches 2 rules/);
      expect((error as Error).message).toMatch(/inclusion probability a coin flip/);
    }
  });

  it('accepts the same pair once a rule names both attributes', () => {
    const policy = new SamplingPolicy({
      defaultRate: 0.01,
      rules: [{ route: '/a', rate: 0.2 }, { error: true, rate: 1 }, { route: '/a', error: true, rate: 1 }],
    });
    expect(policy.rateFor({ route: '/a', error: true })).toBe(1);
    expect(policy.rateFor({ route: '/a', error: false })).toBe(0.2);
    expect(policy.rateFor({ route: '/b', error: true })).toBe(1);
  });

  it('accepts equally specific rules that agree on the rate', () => {
    expect(
      () => new SamplingPolicy({ defaultRate: 0.01, rules: [{ route: '/a', rate: 0.5 }, { error: true, rate: 0.5 }] }),
    ).not.toThrow();
  });

  it('does not flag routes that cannot collide', () => {
    expect(
      () => new SamplingPolicy({ defaultRate: 0.01, rules: [{ route: '/a', rate: 0.5 }, { route: '/b', rate: 1 }] }),
    ).not.toThrow();
  });

  it('copies the rules so a later edit to the array cannot change a live policy', () => {
    const rules = [{ route: '/a', rate: 0.5 }];
    const policy = new SamplingPolicy({ defaultRate: 0.01, rules });
    rules.push({ route: '/a', rate: 1 });
    expect(policy.rateFor({ route: '/a', error: false })).toBe(0.5);
  });
});
