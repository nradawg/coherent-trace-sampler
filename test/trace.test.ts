import { describe, expect, it } from 'vitest';
import { TraceSamplerError, assembleTrace, inspectTrace, unitDraw, validateSpan, type Span } from '../src/index.js';
import { buildTrace, naiveRoots } from './helpers.js';

function root(overrides: Partial<Span> = {}): Span {
  return { traceId: 't1', spanId: 's1', name: 'GET /x', startMs: 0, durationMs: 10, ...overrides };
}

describe('validateSpan', () => {
  it('accepts a well formed root span', () => {
    expect(() => validateSpan(root())).not.toThrow();
  });

  it('refuses an empty traceId', () => {
    expect(() => validateSpan(root({ traceId: '' }))).toThrow(/traceId is empty/);
  });

  it('refuses an empty spanId', () => {
    expect(() => validateSpan(root({ spanId: '' }))).toThrow(/spanId is empty/);
  });

  it('refuses an empty parentSpanId, which is not the same as having no parent', () => {
    expect(() => validateSpan(root({ parentSpanId: '' }))).toThrow(/not the same as having no parent/);
  });

  it('refuses a span that is its own parent', () => {
    expect(() => validateSpan(root({ parentSpanId: 's1' }))).toThrow(/its own parent/);
  });

  it('refuses a non finite startMs', () => {
    expect(() => validateSpan(root({ startMs: Number.NaN }))).toThrow(/startMs is NaN/);
  });

  it('refuses a negative duration', () => {
    expect(() => validateSpan(root({ durationMs: -1 }))).toThrow(/durationMs is -1/);
  });

  it('refuses an infinite duration', () => {
    expect(() => validateSpan(root({ durationMs: Number.POSITIVE_INFINITY }))).toThrow(/durationMs is Infinity/);
  });

  it('refuses an empty groupId rather than treating it as ungrouped', () => {
    expect(() => validateSpan(root({ groupId: '' }))).toThrow(/indistinguishable from having no group/);
  });

  it('refuses an empty route', () => {
    expect(() => validateSpan(root({ route: '' }))).toThrow(/no rule can match/);
  });

  it('reports the badSpan code', () => {
    try {
      validateSpan(root({ spanId: '' }));
      expect.unreachable('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(TraceSamplerError);
      expect((error as TraceSamplerError).code).toBe('badSpan');
    }
  });
});

describe('inspectTrace', () => {
  it('describes a whole trace', () => {
    const spans = buildTrace({ traceId: 't', rootMs: 120, childMs: [5, 7], route: '/checkout' });
    const inspection = inspectTrace(spans);
    expect(inspection.ok).toBe(true);
    if (!inspection.ok) return;
    expect(inspection.shape.rootSpanId).toBe('t-root');
    expect(inspection.shape.rootDurationMs).toBe(120);
    expect(inspection.shape.route).toBe('/checkout');
    expect(inspection.shape.spanCount).toBe(3);
    expect(inspection.shape.error).toBe(false);
  });

  it('refuses an empty set of spans', () => {
    const inspection = inspectTrace([]);
    expect(inspection.ok).toBe(false);
    if (inspection.ok) return;
    expect(inspection.reason).toMatch(/empty/);
  });

  it('refuses spans from two different traces', () => {
    const spans = [...buildTrace({ traceId: 'a', rootMs: 1 }), ...buildTrace({ traceId: 'b', rootMs: 1 })];
    const inspection = inspectTrace(spans);
    expect(inspection.ok).toBe(false);
    if (inspection.ok) return;
    expect(inspection.reason).toMatch(/mixes spans from trace/);
  });

  it('refuses a duplicated span id', () => {
    const spans = buildTrace({ traceId: 't', rootMs: 10, childMs: [1] });
    const inspection = inspectTrace([...spans, spans[0]!]);
    expect(inspection.ok).toBe(false);
    if (inspection.ok) return;
    expect(inspection.reason).toMatch(/appears twice/);
  });

  it('refuses a trace whose root has not arrived', () => {
    const spans = buildTrace({ traceId: 't', rootMs: 900, childMs: [3, 4] });
    const inspection = inspectTrace(spans.filter((s) => s.parentSpanId !== undefined));
    expect(inspection.ok).toBe(false);
    if (inspection.ok) return;
    expect(inspection.reason).toMatch(/no span declares itself a root/);
  });

  it('refuses a trace with a missing interior span rather than promoting its child', () => {
    const spans: Span[] = [
      { traceId: 't', spanId: 'root', name: 'r', startMs: 0, durationMs: 900 },
      { traceId: 't', spanId: 'mid', parentSpanId: 'root', name: 'm', startMs: 0, durationMs: 800 },
      { traceId: 't', spanId: 'leaf', parentSpanId: 'mid', name: 'l', startMs: 0, durationMs: 4 },
    ];
    const withHole = spans.filter((s) => s.spanId !== 'mid');
    const inspection = inspectTrace(withHole);
    expect(inspection.ok).toBe(false);
    if (inspection.ok) return;
    expect(inspection.reason).toMatch(/names parent mid, which is not present/);
    expect(inspection.reason).toMatch(/4ms as the latency of the whole request/);
  });

  it('refuses a trace with two roots', () => {
    const spans = [
      ...buildTrace({ traceId: 't', rootMs: 10 }),
      { traceId: 't', spanId: 'other', name: 'o', startMs: 0, durationMs: 3 },
    ];
    const inspection = inspectTrace(spans);
    expect(inspection.ok).toBe(false);
    if (inspection.ok) return;
    expect(inspection.reason).toMatch(/2 spans declare themselves roots/);
  });

  it('refuses a cycle even though every parent is present', () => {
    const spans: Span[] = [
      { traceId: 't', spanId: 'root', name: 'r', startMs: 0, durationMs: 10 },
      { traceId: 't', spanId: 'a', parentSpanId: 'b', name: 'a', startMs: 0, durationMs: 1 },
      { traceId: 't', spanId: 'b', parentSpanId: 'a', name: 'b', startMs: 0, durationMs: 1 },
    ];
    const inspection = inspectTrace(spans);
    expect(inspection.ok).toBe(false);
    if (inspection.ok) return;
    expect(inspection.reason).toMatch(/cycle rather than a tree/);
  });

  it('marks the trace errored when any span errored, not only the root', () => {
    const spans = buildTrace({ traceId: 't', rootMs: 50, childMs: [5, 5], error: true });
    const inspection = inspectTrace(spans);
    expect(inspection.ok).toBe(true);
    if (!inspection.ok) return;
    expect(inspection.shape.error).toBe(true);
    expect(spans.find((s) => s.spanId === 't-root')?.error).toBeUndefined();
  });

  it('reads the route from the root and ignores routes on children', () => {
    const spans = buildTrace({ traceId: 't', rootMs: 50, childMs: [5], route: '/outer' });
    spans[0]!.route = '/inner';
    const inspection = inspectTrace(spans);
    expect(inspection.ok).toBe(true);
    if (!inspection.ok) return;
    expect(inspection.shape.route).toBe('/outer');
  });

  it('accepts a deep chain', () => {
    const spans: Span[] = [{ traceId: 't', spanId: 's0', name: 'r', startMs: 0, durationMs: 100 }];
    for (let i = 1; i < 30; i++) {
      spans.push({ traceId: 't', spanId: `s${i}`, parentSpanId: `s${i - 1}`, name: 'n', startMs: 0, durationMs: 1 });
    }
    expect(inspectTrace(spans).ok).toBe(true);
  });
});

describe('assembleTrace', () => {
  it('returns the shape for a whole trace', () => {
    const shape = assembleTrace(buildTrace({ traceId: 't', rootMs: 42, childMs: [1] }));
    expect(shape.rootDurationMs).toBe(42);
  });

  it('throws incoherentTrace for a partial one', () => {
    const spans = buildTrace({ traceId: 't', rootMs: 900, childMs: [4] });
    try {
      assembleTrace(spans.filter((s) => s.parentSpanId !== undefined));
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as TraceSamplerError).code).toBe('incoherentTrace');
      expect((error as Error).message).toMatch(/not a smaller sample of the truth/);
    }
  });
});

describe('the naive root finder, next to inspectTrace', () => {
  it('promotes a leaf to root when its parent is missing, while inspectTrace refuses', () => {
    const spans: Span[] = [
      { traceId: 't', spanId: 'root', name: 'r', startMs: 0, durationMs: 2000 },
      { traceId: 't', spanId: 'leaf', parentSpanId: 'root', name: 'l', startMs: 0, durationMs: 3 },
    ];
    const survivors = spans.filter((s) => s.spanId !== 'root');

    const promoted = naiveRoots(survivors);
    expect(promoted).toHaveLength(1);
    expect(promoted[0]!.durationMs).toBe(3);

    expect(inspectTrace(survivors).ok).toBe(false);
  });
});

describe('unitDraw', () => {
  it('is deterministic', () => {
    expect(unitDraw('abc')).toBe(unitDraw('abc'));
  });

  it('lands in [0, 1)', () => {
    for (let i = 0; i < 500; i++) {
      const draw = unitDraw(`trace-${i}`);
      expect(draw).toBeGreaterThanOrEqual(0);
      expect(draw).toBeLessThan(1);
    }
  });

  it('separates keys that differ by one character', () => {
    expect(unitDraw('trace-1')).not.toBe(unitDraw('trace-2'));
  });

  it('spreads sequential ids across the range instead of clustering them', () => {
    const buckets = new Array<number>(10).fill(0);
    for (let i = 0; i < 20000; i++) buckets[Math.floor(unitDraw(`trace-${i}`) * 10)]!++;
    for (const count of buckets) {
      expect(count).toBeGreaterThan(1700);
      expect(count).toBeLessThan(2300);
    }
  });
});
