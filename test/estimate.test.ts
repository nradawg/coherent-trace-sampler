import { describe, expect, it } from 'vitest';
import {
  TraceSamplerError,
  estimateTraceCount,
  estimateTraceMean,
  estimateTraceTotal,
  estimateUnitCount,
  estimateUnitTotal,
  toUnits,
  weightedQuantile,
  type SampledTrace,
} from '../src/index.js';
import { fakeTrace, plainQuantile } from './helpers.js';

describe('trace level estimates', () => {
  it('counts a flat sample as the count over the rate', () => {
    const traces = Array.from({ length: 40 }, (_, i) => fakeTrace(`t${i}`, 0.1, 10));
    expect(estimateTraceCount(traces)).toBeCloseTo(400, 6);
  });

  it('counts a mixed rate sample by summing one over each probability', () => {
    const traces = [...Array.from({ length: 5 }, (_, i) => fakeTrace(`a${i}`, 0.01, 10)), fakeTrace('b', 1, 10)];
    expect(estimateTraceCount(traces)).toBeCloseTo(501, 6);
  });

  it('totals a per trace quantity with per trace weights', () => {
    const traces = [fakeTrace('a', 0.5, 100), fakeTrace('b', 0.25, 40)];
    expect(estimateTraceTotal(traces, (t) => t.shape.rootDurationMs)).toBeCloseTo(200 + 160, 6);
  });

  it('estimates the mean as a ratio of weighted sums', () => {
    const traces = [fakeTrace('a', 0.01, 50), fakeTrace('b', 1, 1000)];
    expect(estimateTraceMean(traces, (t) => t.shape.rootDurationMs)).toBeCloseTo((5000 + 1000) / 101, 6);
  });

  it('refuses to estimate a mean from nothing', () => {
    expect(() => estimateTraceMean([], (t) => t.shape.rootDurationMs)).toThrow(/is empty/);
  });

  it('refuses an inclusion probability of zero', () => {
    const broken = { ...fakeTrace('a', 1, 10), inclusionProbability: 0, weight: 1 };
    expect(() => estimateTraceCount([broken])).toThrow(/not in \(0, 1\]/);
  });

  it('refuses an inclusion probability above one', () => {
    const broken = { ...fakeTrace('a', 1, 10), inclusionProbability: 2, weight: 0.5 };
    expect(() => estimateTraceCount([broken])).toThrow(/not in \(0, 1\]/);
  });

  it('refuses a weight that no longer matches its probability', () => {
    const broken = { ...fakeTrace('a', 0.5, 10), weight: 100 };
    try {
      estimateTraceCount([broken]);
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as TraceSamplerError).code).toBe('badEstimate');
      expect((error as Error).message).toMatch(/must be one over the probability/);
    }
  });

  it('refuses a non finite extracted value instead of returning NaN', () => {
    expect(() => estimateTraceTotal([fakeTrace('a', 0.5, 10)], () => Number.NaN)).toThrow(/rather than a finite/);
  });
});

describe('weightedQuantile', () => {
  it('matches the plain quantile when every weight is equal', () => {
    const values = [5, 9, 1, 40, 22, 7, 3, 88, 15, 60];
    const traces = values.map((v, i) => fakeTrace(`t${i}`, 0.5, v));
    expect(weightedQuantile(traces, 0.9)).toBe(plainQuantile(values, 0.9));
  });

  it('lets a heavily weighted low value pull the quantile down', () => {
    const traces: SampledTrace[] = [fakeTrace('cheap', 0.01, 10), fakeTrace('slow', 1, 5000)];
    expect(weightedQuantile(traces, 0.5)).toBe(10);
    expect(weightedQuantile(traces, 0.999)).toBe(5000);
  });

  it('returns the minimum at zero and the maximum at one', () => {
    const traces = [fakeTrace('a', 0.5, 3), fakeTrace('b', 0.5, 300)];
    expect(weightedQuantile(traces, 0)).toBe(3);
    expect(weightedQuantile(traces, 1)).toBe(300);
  });

  it('reads the root duration by default', () => {
    expect(weightedQuantile([fakeTrace('a', 1, 77)], 0.5)).toBe(77);
  });

  it('accepts a custom value function', () => {
    const traces = [fakeTrace('a', 1, 10), fakeTrace('b', 1, 20)];
    expect(weightedQuantile(traces, 1, (t) => t.shape.rootDurationMs * 2)).toBe(40);
  });

  it('refuses a quantile expressed as a percentage', () => {
    expect(() => weightedQuantile([fakeTrace('a', 1, 10)], 95)).toThrow(/p95 is 0.95, not 95/);
  });

  it('refuses an empty sample', () => {
    expect(() => weightedQuantile([], 0.95)).toThrow(/is empty/);
  });
});

describe('sampling units', () => {
  const group = (key: string, p: number, sizes: readonly number[]): SampledTrace[] =>
    sizes.map((ms, i) => fakeTrace(`${key}-t${i}`, p, ms, key));

  it('regroups traces by the key their draw was taken on', () => {
    const traces = [...group('g1', 0.1, [10, 20, 30]), ...group('g2', 0.1, [40])];
    const units = toUnits(traces);
    expect(units).toHaveLength(2);
    expect(units[0]!.traces).toHaveLength(3);
    expect(units[0]!.weight).toBe(10);
  });

  it('refuses a unit whose members disagree on the inclusion probability', () => {
    const traces = [fakeTrace('a', 0.1, 10, 'g'), fakeTrace('b', 1, 10, 'g')];
    try {
      toUnits(traces);
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as TraceSamplerError).code).toBe('incoherentUnit');
      expect((error as Error).message).toMatch(/no honest way to pick between the two/);
    }
  });

  it('counts units once each, not once per member', () => {
    const traces = [...group('g1', 0.1, [1, 2, 3, 4]), ...group('g2', 0.1, [1, 2])];
    const units = toUnits(traces);
    expect(estimateUnitCount(units)).toBeCloseTo(20, 6);
    expect(estimateTraceCount(traces)).toBeCloseTo(60, 6);
  });

  it('totals a per unit quantity with one weight per unit', () => {
    const traces = [...group('g1', 0.25, [10, 10, 10]), ...group('g2', 0.25, [5])];
    const units = toUnits(traces);
    expect(estimateUnitTotal(units, (u) => u.traces.length)).toBeCloseTo(4 * 3 + 4 * 1, 6);
  });

  it('treats an ungrouped trace as a unit of one', () => {
    const units = toUnits([fakeTrace('solo', 0.5, 10)]);
    expect(units).toHaveLength(1);
    expect(units[0]!.unitKey).toBe('solo');
    expect(estimateUnitCount(units)).toBe(2);
  });

  it('refuses a non finite value from a unit level extractor', () => {
    const units = toUnits(group('g', 0.5, [1, 2]));
    expect(() => estimateUnitTotal(units, () => Number.POSITIVE_INFINITY)).toThrow(/rather than a finite/);
  });

  it('validates weights on the way into toUnits', () => {
    const broken = { ...fakeTrace('a', 0.5, 10), weight: 3 };
    expect(() => toUnits([broken])).toThrow(/must be one over the probability/);
  });
});
