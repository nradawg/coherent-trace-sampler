/**
 * Each test here runs the naive implementation next to this one on the same
 * data. The naive numbers are asserted too, because a test that only checks
 * the correct answer does not show that the wrong answer was ever tempting.
 */
import { describe, expect, it } from 'vitest';
import {
  CoherentSampler,
  SamplingPolicy,
  estimateTraceCount,
  estimateTraceMean,
  estimateUnitCount,
  toUnits,
  unitDraw,
  weightedQuantile,
  type SampledTrace,
  type Span,
} from '../src/index.js';
import { buildTrace, mean, naiveRoots, plainQuantile } from './helpers.js';

interface PopulationTrace {
  traceId: string;
  rootMs: number;
  spans: Span[];
}

function flatPopulation(count: number): PopulationTrace[] {
  const traces: PopulationTrace[] = [];
  for (let i = 0; i < count; i++) {
    const traceId = `trace-${i}`;
    const rootMs = 10 + ((i * 37) % 500);
    const childMs = Array.from({ length: 20 }, (_, k) => 1 + ((i + k) % 5));
    traces.push({ traceId, rootMs, spans: buildTrace({ traceId, rootMs, childMs }) });
  }
  return traces;
}

function runCoherent(population: readonly PopulationTrace[], policy: SamplingPolicy): SampledTrace[] {
  const sampler = new CoherentSampler({ policy, quietMs: 10, maxLifetimeMs: 1000, capacity: 100_000 });
  for (const trace of population) for (const span of trace.spans) sampler.offer(span, 0);
  return sampler.flushAll().retained;
}

describe('per span sampling versus per trace sampling', () => {
  const population = flatPopulation(2000);
  const trueP95 = plainQuantile(
    population.map((t) => t.rootMs),
    0.95,
  );

  /** Keep each span on its own coin flip, then reassemble whatever survived. */
  function perSpanSample(rate: number): Map<string, Span[]> {
    const kept = new Map<string, Span[]>();
    for (const trace of population) {
      for (const span of trace.spans) {
        if (unitDraw(span.spanId) >= rate) continue;
        const bucket = kept.get(span.traceId);
        if (bucket === undefined) kept.set(span.traceId, [span]);
        else bucket.push(span);
      }
    }
    return kept;
  }

  it('leaves most reassembled traces without their real root', () => {
    const kept = perSpanSample(0.1);
    let rootless = 0;
    for (const spans of kept.values()) {
      if (!spans.some((s) => s.parentSpanId === undefined)) rootless++;
    }
    expect(rootless).toBeGreaterThan(kept.size * 0.8);
  });

  it('collapses p95 of root latency, because promoted leaves stand in for roots', () => {
    const kept = perSpanSample(0.1);
    const promoted: number[] = [];
    for (const spans of kept.values()) for (const r of naiveRoots(spans)) promoted.push(r.durationMs);

    const naiveP95 = plainQuantile(promoted, 0.95);
    expect(naiveP95).toBeLessThan(trueP95 * 0.2);
  });

  it('keeps p95 of root latency intact when the trace is the sampling unit', () => {
    const retained = runCoherent(population, new SamplingPolicy({ defaultRate: 0.1 }));
    expect(retained.length).toBeGreaterThan(150);
    const p95 = weightedQuantile(retained, 0.95);
    expect(Math.abs(p95 - trueP95) / trueP95).toBeLessThan(0.1);
  });

  it('emits only whole traces, with the root duration the population actually had', () => {
    const retained = runCoherent(population, new SamplingPolicy({ defaultRate: 0.1 }));
    const truth = new Map(population.map((t) => [t.traceId, t.rootMs]));
    for (const trace of retained) {
      expect(trace.spans).toHaveLength(21);
      expect(trace.shape.rootDurationMs).toBe(truth.get(trace.traceId));
    }
  });
});

describe('one over p, when p varies', () => {
  /** 9500 fast reads at 1%, 500 slow failures kept in full. */
  function mixedPopulation(): PopulationTrace[] {
    const traces: PopulationTrace[] = [];
    for (let i = 0; i < 9500; i++) {
      const traceId = `read-${i}`;
      traces.push({ traceId, rootMs: 50, spans: buildTrace({ traceId, rootMs: 50, route: '/read' }) });
    }
    for (let i = 0; i < 500; i++) {
      const traceId = `fail-${i}`;
      traces.push({
        traceId,
        rootMs: 1000,
        spans: buildTrace({ traceId, rootMs: 1000, route: '/read', error: true, childMs: [900] }),
      });
    }
    return traces;
  }

  const population = mixedPopulation();
  const policy = new SamplingPolicy({ defaultRate: 0.01, rules: [{ error: true, rate: 1 }] });
  const retained = runCoherent(population, policy);

  it('retains every failure and a slice of the successes', () => {
    expect(retained.filter((t) => t.shape.error)).toHaveLength(500);
    const healthy = retained.filter((t) => !t.shape.error);
    expect(healthy.length).toBeGreaterThan(60);
    expect(healthy.length).toBeLessThan(140);
  });

  it('breaks the count over rate estimator by a factor of five or more', () => {
    const naive = retained.length / 0.01;
    expect(naive / population.length).toBeGreaterThan(5);
  });

  it('breaks it in the other direction when the average rate is used instead', () => {
    const averageRate = (0.01 + 1) / 2;
    const naive = retained.length / averageRate;
    expect(naive).toBeLessThan(population.length * 0.25);
  });

  it('recovers the population size to inside the sampling error', () => {
    const estimated = estimateTraceCount(retained);
    expect(Math.abs(estimated - population.length) / population.length).toBeLessThan(0.06);
  });

  it('reports a mean latency an order of magnitude too high without weights', () => {
    const trueMean = mean(population.map((t) => t.rootMs));
    const unweighted = mean(retained.map((t) => t.shape.rootDurationMs));
    expect(unweighted).toBeGreaterThan(trueMean * 5);
  });

  it('recovers the mean latency with weights', () => {
    const trueMean = mean(population.map((t) => t.rootMs));
    const weighted = estimateTraceMean(retained, (t) => t.shape.rootDurationMs);
    expect(Math.abs(weighted - trueMean) / trueMean).toBeLessThan(0.05);
  });

  it('reports a p95 pinned to the failures without weights, and the real one with them', () => {
    const trueP95 = plainQuantile(
      population.map((t) => t.rootMs),
      0.95,
    );
    expect(trueP95).toBe(50);
    expect(plainQuantile(retained.map((t) => t.shape.rootDurationMs), 0.95)).toBe(1000);
    expect(weightedQuantile(retained, 0.95)).toBe(50);
  });
});

describe('retry groups, where one draw brings in several traces', () => {
  /** 1000 operations, each retried a deterministic number of times. */
  function groupedPopulation(): { traces: PopulationTrace[]; groups: number; totalTraces: number } {
    const traces: PopulationTrace[] = [];
    let totalTraces = 0;
    for (let g = 0; g < 1000; g++) {
      const groupId = `op-${g}`;
      const attempts = 1 + (g % 5);
      for (let a = 0; a < attempts; a++) {
        const traceId = `${groupId}-a${a}`;
        traces.push({ traceId, rootMs: 100 + a, spans: buildTrace({ traceId, rootMs: 100 + a, groupId }) });
        totalTraces++;
      }
    }
    return { traces, groups: 1000, totalTraces };
  }

  const { traces: population, groups, totalTraces } = groupedPopulation();
  const retained = runCoherent(population, new SamplingPolicy({ defaultRate: 0.1 }));
  const units = toUnits(retained);

  it('retains whole groups, never part of one', () => {
    const sizes = new Map<string, number>();
    for (const trace of population) {
      const key = trace.traceId.slice(0, trace.traceId.lastIndexOf('-a'));
      sizes.set(key, (sizes.get(key) ?? 0) + 1);
    }
    for (const unit of units) expect(unit.traces).toHaveLength(sizes.get(unit.unitKey));
  });

  it('estimates the number of traces with one weight per trace', () => {
    expect(Math.abs(estimateTraceCount(retained) - totalTraces) / totalTraces).toBeLessThan(0.15);
  });

  it('estimates the number of operations with one weight per unit', () => {
    expect(Math.abs(estimateUnitCount(units) - groups) / groups).toBeLessThan(0.15);
  });

  it('overstates the number of operations by the mean group size if trace weights are used', () => {
    const wrong = estimateTraceCount(retained);
    expect(wrong / groups).toBeGreaterThan(2.4);
  });

  it('understates the number of traces by the mean group size if unit weights are used', () => {
    const wrong = estimateUnitCount(units);
    expect(totalTraces / wrong).toBeGreaterThan(2.4);
  });

  it('gives every member of a unit the same inclusion probability', () => {
    for (const unit of units) {
      for (const trace of unit.traces) expect(trace.inclusionProbability).toBe(unit.inclusionProbability);
    }
  });
});

describe('the tail buffer, when it runs out of room', () => {
  interface Arrival {
    span: Span;
    at: number;
  }

  /** 60 long requests that dribble spans for a second, plus 600 quick ones. */
  function arrivals(): { events: Arrival[]; rootMs: Map<string, number> } {
    const events: Arrival[] = [];
    const rootMs = new Map<string, number>();
    for (let i = 0; i < 60; i++) {
      const traceId = `long-${i}`;
      const spans = buildTrace({ traceId, rootMs: 1200, childMs: new Array<number>(30).fill(15) });
      rootMs.set(traceId, 1200);
      spans.forEach((span, k) => events.push({ span, at: i * 4 + k * 30 }));
    }
    for (let i = 0; i < 600; i++) {
      const traceId = `short-${i}`;
      const spans = buildTrace({ traceId, rootMs: 20, childMs: [4, 4] });
      rootMs.set(traceId, 20);
      for (const span of spans) events.push({ span, at: i * 3 });
    }
    events.sort((a, b) => a.at - b.at);
    return { events, rootMs };
  }

  /** A buffer that evicts whatever arrived first, and emits what it evicts. */
  function naiveBuffer(events: readonly Arrival[], capacity: number, quietMs: number): Span[][] {
    const pending = new Map<string, { spans: Span[]; firstAt: number; lastAt: number }>();
    const emitted: Span[][] = [];
    for (const event of events) {
      const existing = pending.get(event.span.traceId);
      if (existing === undefined) {
        pending.set(event.span.traceId, { spans: [event.span], firstAt: event.at, lastAt: event.at });
      } else {
        existing.spans.push(event.span);
        existing.lastAt = event.at;
      }
      while (pending.size > capacity) {
        let victim: string | undefined;
        let oldest = Number.POSITIVE_INFINITY;
        for (const [id, entry] of pending) {
          if (entry.firstAt < oldest) {
            oldest = entry.firstAt;
            victim = id;
          }
        }
        emitted.push(pending.get(victim!)!.spans);
        pending.delete(victim!);
      }
      for (const [id, entry] of [...pending]) {
        if (event.at - entry.lastAt >= quietMs) {
          emitted.push(entry.spans);
          pending.delete(id);
        }
      }
    }
    for (const entry of pending.values()) emitted.push(entry.spans);
    return emitted;
  }

  const { events, rootMs } = arrivals();
  const capacity = 25;
  const quietMs = 100;

  it('emits rootless fragments that look like fast complete traces', () => {
    const emitted = naiveBuffer(events, capacity, quietMs);
    const rootless = emitted.filter((spans) => !spans.some((s) => s.parentSpanId === undefined));
    expect(rootless.length).toBeGreaterThan(20);

    for (const fragment of rootless.slice(0, 5)) {
      const promoted = naiveRoots(fragment);
      const reported = Math.max(...promoted.map((s) => s.durationMs));
      const real = rootMs.get(fragment[0]!.traceId)!;
      expect(reported).toBeLessThan(real * 0.1);
    }
  });

  it('drags the reported latency well below the truth', () => {
    const emitted = naiveBuffer(events, capacity, quietMs);
    const reported: number[] = [];
    for (const spans of emitted) for (const r of naiveRoots(spans)) reported.push(r.durationMs);
    const truth = [...rootMs.values()];
    expect(mean(reported)).toBeLessThan(mean(truth) * 0.75);
  });

  it('never emits a truncated trace, and counts what it lost instead', () => {
    const sampler = new CoherentSampler({
      policy: new SamplingPolicy({ defaultRate: 1 }),
      quietMs,
      maxLifetimeMs: 5000,
      capacity,
      onOverflow: 'evict',
    });
    const retained: SampledTrace[] = [];
    for (const event of events) {
      sampler.offer(event.span, event.at);
      retained.push(...sampler.advanceClock(event.at).retained);
    }
    retained.push(...sampler.flushAll().retained);

    for (const trace of retained) {
      expect(trace.spans.filter((s) => s.parentSpanId === undefined)).toHaveLength(1);
      expect(trace.shape.rootDurationMs).toBe(rootMs.get(trace.traceId));
    }
    const stats = sampler.stats();
    expect(stats.overflowDropped).toBeGreaterThan(0);
    expect(retained.length + stats.overflowDropped + stats.incompleteDropped).toBe(rootMs.size);
  });

  it('fits in the same memory without overflowing once the rate does the filtering', () => {
    const sampler = new CoherentSampler({
      policy: new SamplingPolicy({ defaultRate: 0.02 }),
      quietMs,
      maxLifetimeMs: 5000,
      capacity,
      onOverflow: 'reject',
    });
    for (const event of events) {
      sampler.offer(event.span, event.at);
      sampler.advanceClock(event.at);
    }
    sampler.flushAll();
    expect(sampler.stats().overflowDropped).toBe(0);
    expect(sampler.stats().incompleteDropped).toBe(0);
  });
});
