import { describe, expect, it } from 'vitest';
import { CoherentSampler, SamplingPolicy, TraceSamplerError, unitDraw, type Span } from '../src/index.js';
import { buildTrace, keyWithDraw } from './helpers.js';

const keepAll = new SamplingPolicy({ defaultRate: 1 });

function sampler(overrides: Partial<ConstructorParameters<typeof CoherentSampler>[0]> = {}): CoherentSampler {
  return new CoherentSampler({
    policy: keepAll,
    quietMs: 100,
    maxLifetimeMs: 1000,
    capacity: 100,
    onOverflow: 'reject',
    ...overrides,
  });
}

function feed(s: CoherentSampler, spans: readonly Span[], at: number): void {
  for (const span of spans) s.offer(span, at);
}

describe('buffering and flushing', () => {
  it('holds a trace until the quiet period elapses', () => {
    const s = sampler();
    feed(s, buildTrace({ traceId: 't', rootMs: 30, childMs: [4] }), 0);
    expect(s.advanceClock(50).retained).toHaveLength(0);
    expect(s.stats().buffered).toBe(1);
    expect(s.advanceClock(100).retained).toHaveLength(1);
    expect(s.stats().buffered).toBe(0);
  });

  it('emits the whole trace, with its shape read from the root', () => {
    const s = sampler();
    feed(s, buildTrace({ traceId: 't', rootMs: 900, childMs: [4, 5, 6], route: '/pay' }), 0);
    const trace = s.advanceClock(200).retained[0]!;
    expect(trace.spans).toHaveLength(4);
    expect(trace.shape.rootDurationMs).toBe(900);
    expect(trace.shape.route).toBe('/pay');
    expect(trace.inclusionProbability).toBe(1);
    expect(trace.weight).toBe(1);
  });

  it('resets the deadline on every new span, so a long trace is never cut in half', () => {
    const s = sampler({ quietMs: 100, maxLifetimeMs: 10_000 });
    const spans = buildTrace({ traceId: 't', rootMs: 5000, childMs: [10, 10, 10, 10, 10, 10] });
    let at = 0;
    for (const span of spans.filter((sp) => sp.parentSpanId !== undefined)) {
      s.offer(span, at);
      expect(s.advanceClock(at + 90).retained).toHaveLength(0);
      at += 500;
    }
    s.offer(spans[spans.length - 1]!, at);
    expect(s.advanceClock(at + 100).retained).toHaveLength(1);
    expect(s.stats().incompleteDropped).toBe(0);
  });

  it('does not emit a trace whose root never arrived, even after it goes quiet', () => {
    const s = sampler({ quietMs: 100, maxLifetimeMs: 1000 });
    const spans = buildTrace({ traceId: 't', rootMs: 4000, childMs: [3, 4] });
    feed(s, spans.filter((sp) => sp.parentSpanId !== undefined), 0);
    const quiet = s.advanceClock(500);
    expect(quiet.retained).toHaveLength(0);
    expect(quiet.dropped).toHaveLength(0);
    expect(s.stats().buffered).toBe(1);
  });

  it('drops the whole partial trace at the lifetime ceiling and says why', () => {
    const s = sampler({ quietMs: 100, maxLifetimeMs: 1000 });
    const spans = buildTrace({ traceId: 't', rootMs: 4000, childMs: [3, 4] });
    feed(s, spans.filter((sp) => sp.parentSpanId !== undefined), 0);
    const expired = s.advanceClock(1000);
    expect(expired.retained).toHaveLength(0);
    expect(expired.dropped).toHaveLength(1);
    expect(expired.dropped[0]!.reason).toBe('incomplete');
    expect(expired.dropped[0]!.detail).toMatch(/no span declares itself a root/);
    expect(s.stats().incompleteDropped).toBe(1);
  });

  it('emits a late but whole trace at the lifetime ceiling', () => {
    const s = sampler({ quietMs: 100, maxLifetimeMs: 1000 });
    const spans = buildTrace({ traceId: 't', rootMs: 900, childMs: [3] });
    s.offer(spans[0]!, 0);
    s.offer(spans[1]!, 950);
    const result = s.advanceClock(1000);
    expect(result.retained).toHaveLength(1);
    expect(result.dropped).toHaveLength(0);
  });

  it('flushAll emits whole traces and drops partial ones', () => {
    const s = sampler({ quietMs: 100, maxLifetimeMs: 100_000 });
    feed(s, buildTrace({ traceId: 'whole', rootMs: 10, childMs: [1] }), 0);
    const partial = buildTrace({ traceId: 'partial', rootMs: 10, childMs: [1] });
    s.offer(partial[0]!, 0);
    const result = s.flushAll();
    expect(result.retained.map((t) => t.traceId)).toEqual(['whole']);
    expect(result.dropped.map((t) => t.reason)).toEqual(['incomplete']);
    expect(s.stats().buffered).toBe(0);
  });

  it('reports a buffered trace that lost the draw, with the rate it lost to', () => {
    // maxRate is 1 because of the error rule, so nothing is discarded at the
    // door and a healthy trace has to be decided at flush time.
    const policy = new SamplingPolicy({ defaultRate: 0.5, rules: [{ error: true, rate: 1 }] });
    const kept = keyWithDraw('keep-', 0, 0.2);
    const lost = keyWithDraw('lose-', 0.6, 0.9);
    const s = sampler({ policy });
    feed(s, buildTrace({ traceId: kept, rootMs: 10 }), 0);
    feed(s, buildTrace({ traceId: lost, rootMs: 10 }), 0);
    const result = s.advanceClock(200);
    expect(result.retained.map((t) => t.traceId)).toEqual([kept]);
    expect(result.dropped.map((d) => d.traceId)).toEqual([lost]);
    expect(result.dropped[0]!.reason).toBe('sampled-out');
    expect(result.dropped[0]!.inclusionProbability).toBe(0.5);
  });
});

describe('the decision is made once, on the whole trace', () => {
  it('discards spans at the door when no rate could ever keep them', () => {
    const s = sampler({ policy: new SamplingPolicy({ defaultRate: 0.1 }) });
    for (let i = 0; i < 400; i++) feed(s, buildTrace({ traceId: `t${i}`, rootMs: 10, childMs: [1, 1] }), 0);
    const stats = s.stats();
    expect(stats.spansPrefiltered).toBeGreaterThan(900);
    expect(stats.buffered).toBeGreaterThan(20);
    expect(stats.buffered).toBeLessThan(60);
  });

  it('escalates the rate when an error arrives before the root does', () => {
    const policy = new SamplingPolicy({ defaultRate: 0.001, rules: [{ error: true, rate: 1 }] });
    const id = keyWithDraw('err-', 0.5, 0.9);
    const s = sampler({ policy });
    const spans = buildTrace({ traceId: id, rootMs: 700, childMs: [5, 5], error: true });
    feed(s, spans, 0);
    const result = s.advanceClock(200);
    expect(result.retained).toHaveLength(1);
    expect(result.retained[0]!.inclusionProbability).toBe(1);
    expect(result.retained[0]!.shape.error).toBe(true);
  });

  it('keeps a healthy trace with the same draw out, under the same policy', () => {
    const policy = new SamplingPolicy({ defaultRate: 0.001, rules: [{ error: true, rate: 1 }] });
    const id = keyWithDraw('err-', 0.5, 0.9);
    const s = sampler({ policy });
    feed(s, buildTrace({ traceId: id, rootMs: 700, childMs: [5, 5] }), 0);
    const result = s.advanceClock(200);
    expect(result.retained).toHaveLength(0);
    expect(result.dropped[0]!.reason).toBe('sampled-out');
  });

  it('gives the same verdict to every trace in a retry group', () => {
    const group = keyWithDraw('group-', 0, 0.4);
    const s = sampler({ policy: new SamplingPolicy({ defaultRate: 0.5 }) });
    for (let attempt = 0; attempt < 4; attempt++) {
      feed(s, buildTrace({ traceId: `attempt-${attempt}`, rootMs: 10 + attempt, groupId: group }), 0);
    }
    const result = s.advanceClock(200);
    expect(result.retained).toHaveLength(4);
    expect(new Set(result.retained.map((t) => t.unitKey))).toEqual(new Set([group]));
    expect(result.retained.every((t) => t.grouped)).toBe(true);
  });

  it('drops every trace in a retry group together, at the door', () => {
    const group = keyWithDraw('group-', 0.6, 0.9);
    const s = sampler({ policy: new SamplingPolicy({ defaultRate: 0.5 }) });
    for (let attempt = 0; attempt < 4; attempt++) {
      feed(s, buildTrace({ traceId: `try-${attempt}`, rootMs: 10, groupId: group }), 0);
    }
    const result = s.advanceClock(200);
    expect(result.retained).toHaveLength(0);
    expect(result.dropped).toHaveLength(0);
    expect(s.stats().spansPrefiltered).toBe(4);
    expect(s.stats().buffered).toBe(0);
  });

  it('refuses to decide the same trace twice when a straggler span arrives', () => {
    const s = sampler({ quietMs: 100, maxLifetimeMs: 1000 });
    const spans = buildTrace({ traceId: 't', rootMs: 300, childMs: [4] });
    feed(s, spans, 0);
    expect(s.advanceClock(200).retained).toHaveLength(1);

    const straggler: Span = { traceId: 't', spanId: 't-late', parentSpanId: 't-root', name: 'late', startMs: 0, durationMs: 2 };
    s.offer(straggler, 300);
    expect(s.advanceClock(500).retained).toHaveLength(0);
    expect(s.stats().spansAfterDecision).toBe(1);
    expect(s.stats().buffered).toBe(0);
  });

  it('does not resurrect an evicted trace from its later spans', () => {
    const s = sampler({ capacity: 1, onOverflow: 'evict', quietMs: 100, maxLifetimeMs: 1000 });
    const a = buildTrace({ traceId: 'a', rootMs: 500, childMs: [3, 4] });
    const b = buildTrace({ traceId: 'b', rootMs: 500, childMs: [3, 4] });
    const evicted = unitDraw('a') > unitDraw('b') ? 'a' : 'b';
    s.offer(a[0]!, 0);
    s.offer(b[0]!, 1);
    expect(s.stats().overflowDropped).toBe(1);
    for (const span of [...a.slice(1), ...b.slice(1)]) s.offer(span, 2);
    const result = s.advanceClock(200);
    expect(result.retained.map((t) => t.traceId)).not.toContain(evicted);
    expect(s.stats().spansAfterDecision).toBeGreaterThan(0);
  });

  it('refuses a trace whose spans disagree about the sampling unit', () => {
    const s = sampler();
    const spans = buildTrace({ traceId: 't', rootMs: 10, childMs: [1], groupId: 'g1' });
    s.offer(spans[0]!, 0);
    const other = { ...spans[1]!, groupId: 'g2' };
    try {
      s.offer(other, 1);
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as TraceSamplerError).code).toBe('incoherentUnit');
      expect((error as Error).message).toMatch(/two units for one trace/);
    }
  });

  it('refuses a retry group whose members resolve to different rates', () => {
    const group = keyWithDraw('mixed-', 0, 0.3);
    const policy = new SamplingPolicy({
      defaultRate: 0.5,
      rules: [{ route: '/fast', rate: 0.5 }, { route: '/slow', rate: 1 }],
    });
    const s = sampler({ policy });
    feed(s, buildTrace({ traceId: 'a', rootMs: 10, route: '/fast', groupId: group }), 0);
    s.advanceClock(200);
    feed(s, buildTrace({ traceId: 'b', rootMs: 10, route: '/slow', groupId: group }), 200);
    try {
      s.advanceClock(400);
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as TraceSamplerError).code).toBe('incoherentUnit');
      expect((error as Error).message).toMatch(/resolved to different rates/);
    }
  });
});

describe('overflow', () => {
  it('refuses by default rather than choosing a victim quietly', () => {
    const s = sampler({ capacity: 2 });
    feed(s, buildTrace({ traceId: 'a', rootMs: 10 }), 0);
    feed(s, buildTrace({ traceId: 'b', rootMs: 10 }), 0);
    try {
      feed(s, buildTrace({ traceId: 'c', rootMs: 10 }), 0);
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as TraceSamplerError).code).toBe('bufferFull');
      expect((error as Error).message).toMatch(/every choice of victim biases a different aggregate/);
    }
  });

  it('evicts the highest draw, which knows nothing about the trace', () => {
    const ids = ['a', 'b', 'c'];
    const expected = ids.reduce((best, id) => (unitDraw(id) > unitDraw(best) ? id : best));
    const s = sampler({ capacity: 2, onOverflow: 'evict' });
    for (const id of ids) feed(s, buildTrace({ traceId: id, rootMs: 10 }), 0);
    const result = s.advanceClock(200);
    expect(result.dropped.filter((d) => d.reason === 'overflow').map((d) => d.traceId)).toEqual([expected]);
    expect(s.stats().overflowDropped).toBe(1);
  });

  it('evicts a whole trace, never a prefix of one', () => {
    const s = sampler({ capacity: 1, onOverflow: 'evict' });
    for (let i = 0; i < 20; i++) {
      feed(s, buildTrace({ traceId: `t${i}`, rootMs: 100 + i, childMs: [1, 2, 3] }), i);
    }
    const result = s.advanceClock(500);
    for (const trace of result.retained) {
      expect(trace.spans.filter((sp) => sp.parentSpanId === undefined)).toHaveLength(1);
      expect(trace.spans).toHaveLength(4);
    }
    expect(s.stats().overflowDropped).toBeGreaterThan(0);
    expect(s.stats().incompleteDropped).toBe(0);
  });

  it('surfaces overflow losses in the next flush result', () => {
    const s = sampler({ capacity: 1, onOverflow: 'evict' });
    feed(s, buildTrace({ traceId: 'a', rootMs: 10 }), 0);
    feed(s, buildTrace({ traceId: 'b', rootMs: 10 }), 0);
    const result = s.advanceClock(200);
    expect(result.dropped.some((d) => d.reason === 'overflow')).toBe(true);
  });
});

describe('clock and configuration guards', () => {
  it('refuses a clock that goes backwards', () => {
    const s = sampler();
    feed(s, buildTrace({ traceId: 'a', rootMs: 10 }), 100);
    try {
      feed(s, buildTrace({ traceId: 'b', rootMs: 10 }), 50);
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as TraceSamplerError).code).toBe('clockWentBackwards');
      expect((error as Error).message).toMatch(/emitted with its later half missing/);
    }
  });

  it('refuses a clock that goes backwards on advanceClock too', () => {
    const s = sampler();
    s.advanceClock(500);
    expect(() => s.advanceClock(400)).toThrow(/went backwards/);
  });

  it('refuses a non finite receive time', () => {
    const s = sampler();
    expect(() => feed(s, buildTrace({ traceId: 'a', rootMs: 10 }), Number.NaN)).toThrow(/rather than a finite number/);
  });

  it('refuses a capacity of zero', () => {
    expect(() => sampler({ capacity: 0 })).toThrow(/capacity is 0/);
  });

  it('refuses a fractional quiet period', () => {
    expect(() => sampler({ quietMs: 1.5 })).toThrow(/quietMs is 1.5/);
  });

  it('refuses a lifetime shorter than the quiet period', () => {
    expect(() => sampler({ quietMs: 500, maxLifetimeMs: 100 })).toThrow(/before it ever went quiet/);
  });

  it('refuses a span the validator rejects', () => {
    const s = sampler();
    expect(() => s.offer({ traceId: '', spanId: 'x', name: 'n', startMs: 0, durationMs: 1 }, 0)).toThrow(
      /traceId is empty/,
    );
  });

  it('counts spans it buffered and spans it discarded at the door', () => {
    const s = sampler({ policy: new SamplingPolicy({ defaultRate: 0.1 }) });
    for (let i = 0; i < 100; i++) feed(s, buildTrace({ traceId: `x${i}`, rootMs: 5 }), 0);
    const stats = s.stats();
    expect(stats.spansBuffered + stats.spansPrefiltered).toBe(100);
    expect(stats.spansBuffered).toBeGreaterThan(0);
  });
});
