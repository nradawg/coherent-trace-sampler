import { unitDraw, type SampledTrace, type Span } from '../src/index.js';

/** Find a key whose draw sits inside the given range, so retention is exact in a test. */
export function keyWithDraw(prefix: string, low: number, high: number): string {
  for (let i = 0; i < 200_000; i++) {
    const key = `${prefix}${i}`;
    const draw = unitDraw(key);
    if (draw >= low && draw < high) return key;
  }
  throw new Error(`no key found for ${prefix} in [${low}, ${high})`);
}

export interface TraceSpec {
  traceId: string;
  rootMs: number;
  childMs?: number[];
  route?: string;
  error?: boolean;
  groupId?: string;
}

/**
 * Spans in realistic arrival order: children finish, and are exported,
 * before the root that is still waiting on them.
 */
export function buildTrace(spec: TraceSpec): Span[] {
  const childMs = spec.childMs ?? [];
  const children: Span[] = childMs.map((durationMs, i) => ({
    traceId: spec.traceId,
    spanId: `${spec.traceId}-c${i}`,
    parentSpanId: `${spec.traceId}-root`,
    name: `child${i}`,
    startMs: i,
    durationMs,
    ...(spec.error === true && i === 0 ? { error: true } : {}),
    ...(spec.groupId === undefined ? {} : { groupId: spec.groupId }),
  }));
  const root: Span = {
    traceId: spec.traceId,
    spanId: `${spec.traceId}-root`,
    name: 'root',
    startMs: 0,
    durationMs: spec.rootMs,
    ...(spec.route === undefined ? {} : { route: spec.route }),
    ...(spec.error === true && childMs.length === 0 ? { error: true } : {}),
    ...(spec.groupId === undefined ? {} : { groupId: spec.groupId }),
  };
  return [...children, root];
}

/** A SampledTrace built by hand, for exercising the estimator's guards. */
export function fakeTrace(
  traceId: string,
  inclusionProbability: number,
  rootDurationMs: number,
  unitKey: string = traceId,
): SampledTrace {
  return {
    traceId,
    unitKey,
    grouped: unitKey !== traceId,
    spans: [],
    shape: {
      traceId,
      rootSpanId: `${traceId}-root`,
      rootDurationMs,
      route: undefined,
      error: false,
      spanCount: 1,
    },
    inclusionProbability,
    weight: 1 / inclusionProbability,
  };
}

/** The root finder every naive pipeline writes: "no parent here means root". */
export function naiveRoots(spans: readonly Span[]): Span[] {
  const present = new Set(spans.map((s) => s.spanId));
  return spans.filter((s) => s.parentSpanId === undefined || !present.has(s.parentSpanId));
}

/** Unweighted quantile, same nearest rank convention as weightedQuantile. */
export function plainQuantile(values: readonly number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.max(0, Math.ceil(q * sorted.length) - 1);
  return sorted[index]!;
}

export function mean(values: readonly number[]): number {
  let total = 0;
  for (const v of values) total += v;
  return total / values.length;
}
