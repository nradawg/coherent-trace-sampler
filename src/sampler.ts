/**
 * The tail buffer.
 *
 * Spans of one request arrive over the life of that request, and the root
 * span arrives last, because a parent cannot finish before its children.
 * Anything that keys on the route or the error flag therefore has to wait,
 * and waiting needs memory, and memory runs out. What a buffer does when it
 * runs out is the whole design.
 *
 * Evicting by arrival time is the obvious answer and it is the worst one.
 * The trace that has been resident longest is the trace that is still
 * running, so arrival order eviction targets exactly the slow requests, and
 * it targets their earliest spans, which is the part that holds the root.
 * What gets emitted is a prefix: no root, a promoted child standing in for
 * one, a short duration, a small span count, no error flag because the
 * failure had not happened yet. It does not look like damaged data. It
 * looks like a fast, cheap, healthy trace, and it is indistinguishable from
 * one in every aggregate downstream.
 *
 * Three rules here, and none of them is optional:
 *
 *   1. Eviction removes a whole trace, never a prefix of one. An evicted
 *      trace is reported as lost, not as fast.
 *   2. The victim is chosen by its draw, which is a hash of the unit key and
 *      is independent of how long, how large, or how broken the trace is.
 *      Eviction by any property of the trace itself is a second sampling
 *      stage with an unknown and correlated probability, and no weight can
 *      repair that.
 *   3. The quiet period is measured from the last span received for that
 *      trace, not from the first. A trace still producing spans is still
 *      alive, so a long request keeps resetting its own deadline instead of
 *      being cut in half at a fixed age.
 */

import { SamplingPolicy } from './policy.js';
import { TraceSamplerError, inspectTrace, unitDraw, validateSpan, type Span, type TraceShape } from './trace.js';

export interface SampledTrace {
  traceId: string;
  /** The key the draw was taken on: the groupId when there is one, otherwise the traceId. */
  unitKey: string;
  /** True when this trace was retained as part of a multi trace unit. */
  grouped: boolean;
  spans: readonly Span[];
  shape: TraceShape;
  /** The exact probability this trace had of being retained. */
  inclusionProbability: number;
  /** One over the inclusion probability: how many traces this one stands for. */
  weight: number;
}

export type DropReason = 'sampled-out' | 'incomplete' | 'overflow';

export interface DroppedTrace {
  traceId: string;
  unitKey: string;
  reason: DropReason;
  spanCount: number;
  /** Present when the trace was well formed and simply lost the draw. */
  inclusionProbability?: number;
  /** Present when the trace was dropped because it never became whole. */
  detail?: string;
}

export interface FlushResult {
  retained: SampledTrace[];
  dropped: DroppedTrace[];
}

export interface SamplerStats {
  /** Traces currently held, waiting to become whole. */
  buffered: number;
  /** Spans discarded on arrival because their trace cannot win at any rate. */
  spansPrefiltered: number;
  /**
   * Spans that arrived for a trace whose verdict had already been given.
   * Admitting them would start a second trace under an id that has already
   * been counted, and that second trace would be a rootless fragment or a
   * lone root: in either case a small, fast, cheap trace added to every
   * total the first one is already in.
   */
  spansAfterDecision: number;
  spansBuffered: number;
  retained: number;
  sampledOut: number;
  /** Whole traces dropped because they never became whole in time. */
  incompleteDropped: number;
  /**
   * Whole traces dropped because the buffer was full. Any value above zero
   * means the retained set is no longer a strict probability sample, since
   * the loss was not a draw. It is reported rather than absorbed, so the
   * damage stays visible in the numbers it damages.
   */
  overflowDropped: number;
}

export interface SamplerOptions {
  policy: SamplingPolicy;
  /** Milliseconds of silence, measured from the most recent span, after which a whole trace is emitted. */
  quietMs: number;
  /** Hard ceiling on how long a trace may wait. A partial trace at expiry is dropped, never emitted. */
  maxLifetimeMs: number;
  /** Maximum number of candidate traces resident at once. */
  capacity: number;
  /**
   * `evict` drops whole candidate traces by draw order and counts them.
   * `reject` throws instead, which is the right default for a pipeline that
   * would rather stop than report a biased number.
   */
  onOverflow?: 'evict' | 'reject';
}

interface Pending {
  traceId: string;
  unitKey: string;
  grouped: boolean;
  draw: number;
  spans: Span[];
  firstSeenMs: number;
  lastSeenMs: number;
}

/** How many decided units are remembered for the group consistency check. */
const UNIT_RATE_MEMORY = 4096;

/** Bounded FIFO of keys, used to remember decisions without unbounded growth. */
function remember(set: Set<string>, key: string, limit: number): void {
  set.add(key);
  if (set.size <= limit) return;
  const oldest = set.values().next();
  if (!oldest.done) set.delete(oldest.value);
}

function requirePositiveInt(value: number, field: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new TraceSamplerError(
      `${field} is ${String(value)}, which is not a positive whole number. Buffer sizes and deadlines decide which traces survive, so a fractional or negative one would make retention depend on rounding rather than on the policy. Pass a positive integer.`,
      'badConfig',
    );
  }
}

export class CoherentSampler {
  private readonly policy: SamplingPolicy;
  private readonly quietMs: number;
  private readonly maxLifetimeMs: number;
  private readonly capacity: number;
  private readonly onOverflow: 'evict' | 'reject';

  private readonly pending = new Map<string, Pending>();
  private readonly unitRates = new Map<string, number>();
  /**
   * Trace ids already decided or evicted. A trace is decided once. Without
   * this, a straggler span arriving after the flush starts a fresh entry
   * under the same id, and that entry is emitted as its own trace: a lone
   * root, or a set of children whose parent is long gone. Both pass every
   * structural check and both add a second, small, fast trace to totals the
   * real one is already counted in.
   */
  private readonly decided = new Set<string>();
  /** Overflow losses, held until the next flush so the caller sees them. */
  private readonly overflowed: DroppedTrace[] = [];
  private readonly decidedMemory: number;
  private clockMs = Number.NEGATIVE_INFINITY;

  private counters = {
    spansPrefiltered: 0,
    spansAfterDecision: 0,
    spansBuffered: 0,
    retained: 0,
    sampledOut: 0,
    incompleteDropped: 0,
    overflowDropped: 0,
  };

  constructor(options: SamplerOptions) {
    requirePositiveInt(options.capacity, 'capacity');
    requirePositiveInt(options.quietMs, 'quietMs');
    requirePositiveInt(options.maxLifetimeMs, 'maxLifetimeMs');
    if (options.maxLifetimeMs < options.quietMs) {
      throw new TraceSamplerError(
        `maxLifetimeMs is ${options.maxLifetimeMs} and quietMs is ${options.quietMs}, so every trace would hit its lifetime ceiling before it ever went quiet and no trace would leave through the normal path. Raise maxLifetimeMs above quietMs.`,
        'badConfig',
      );
    }
    this.policy = options.policy;
    this.quietMs = options.quietMs;
    this.maxLifetimeMs = options.maxLifetimeMs;
    this.capacity = options.capacity;
    this.onOverflow = options.onOverflow ?? 'reject';
    this.decidedMemory = Math.max(1024, options.capacity * 4);
  }

  /**
   * Accept one span. `receivedAtMs` is the collector's own receive clock,
   * not the span's start time: span times come from many hosts and arrive
   * out of order, and a deadline driven by them would fire while the trace
   * was still being written.
   */
  offer(span: Span, receivedAtMs: number): void {
    validateSpan(span);
    this.tick(receivedAtMs, 'receivedAtMs');

    if (this.decided.has(span.traceId)) {
      this.counters.spansAfterDecision++;
      return;
    }

    const unitKey = span.groupId ?? span.traceId;
    const existing = this.pending.get(span.traceId);
    if (existing !== undefined && existing.unitKey !== unitKey) {
      throw new TraceSamplerError(
        `Span ${span.spanId} puts trace ${span.traceId} in sampling unit ${unitKey}, but an earlier span put it in ${existing.unitKey}. The unit is what the draw is taken on, so two units for one trace means two verdicts for the same spans and a trace that arrives with holes in it. Set groupId identically on every span of the trace, at the point the retry group is created.`,
        'incoherentUnit',
      );
    }

    // The draw is fixed by the unit key alone, so it is known before any
    // fact about the trace is. A trace whose draw is at or above the highest
    // rate in the policy cannot be retained no matter what the root span
    // turns out to say, so it never occupies buffer space. That is what
    // keeps the buffer holding candidates rather than traffic.
    const draw = existing?.draw ?? unitDraw(unitKey);
    if (draw >= this.policy.maxRate) {
      this.counters.spansPrefiltered++;
      return;
    }

    this.counters.spansBuffered++;
    if (existing !== undefined) {
      existing.spans.push(span);
      existing.lastSeenMs = receivedAtMs;
      return;
    }
    this.pending.set(span.traceId, {
      traceId: span.traceId,
      unitKey,
      grouped: span.groupId !== undefined,
      draw,
      spans: [span],
      firstSeenMs: receivedAtMs,
      lastSeenMs: receivedAtMs,
    });
    if (this.pending.size > this.capacity) this.evictOne();
  }

  /**
   * Move the clock forward and emit everything due. Calling this is the
   * caller's job; `offer` deliberately does not flush, so a quiet stream
   * does not leave traces pinned behind a live one.
   */
  advanceClock(nowMs: number): FlushResult {
    this.tick(nowMs, 'nowMs');
    const result: FlushResult = { retained: [], dropped: this.overflowed.splice(0) };
    for (const entry of [...this.pending.values()]) {
      const quiet = nowMs - entry.lastSeenMs >= this.quietMs;
      const expired = nowMs - entry.firstSeenMs >= this.maxLifetimeMs;
      if (quiet || expired) this.settle(entry, result, expired);
    }
    return result;
  }

  /**
   * Emit everything held, ignoring the quiet period. For shutdown. Traces
   * still partial are dropped and counted, never emitted.
   */
  flushAll(): FlushResult {
    const result: FlushResult = { retained: [], dropped: this.overflowed.splice(0) };
    for (const entry of [...this.pending.values()]) this.settle(entry, result, true);
    return result;
  }

  stats(): SamplerStats {
    return { buffered: this.pending.size, ...this.counters };
  }

  private tick(nowMs: number, field: string): void {
    if (!Number.isFinite(nowMs)) {
      throw new TraceSamplerError(
        `${field} is ${String(nowMs)} rather than a finite number of milliseconds. Every deadline in the buffer is measured against it, so a non finite value would either flush every trace at once or never flush any. Pass the collector's own receive clock.`,
        'badConfig',
      );
    }
    if (nowMs < this.clockMs) {
      throw new TraceSamplerError(
        `${field} went backwards, from ${this.clockMs} to ${nowMs}. The quiet period is the only evidence this buffer has that a trace stopped growing, and a clock that rewinds makes a live trace look silent, which is how a trace gets emitted with its later half missing. Pass a monotonic receive clock, and sort or hold spans upstream if a source can deliver them out of order.`,
        'clockWentBackwards',
      );
    }
    this.clockMs = nowMs;
  }

  /**
   * Resolve one buffered trace. A trace that has gone quiet without becoming
   * whole is held until `force`, because a missing span is far more likely
   * to be late than to be lost, and emitting the prefix is the one outcome
   * that cannot be taken back.
   */
  private settle(entry: Pending, result: FlushResult, force: boolean): void {
    const inspection = inspectTrace(entry.spans);
    if (!inspection.ok) {
      if (!force) return;
      this.pending.delete(entry.traceId);
      remember(this.decided, entry.traceId, this.decidedMemory);
      this.counters.incompleteDropped++;
      result.dropped.push({
        traceId: entry.traceId,
        unitKey: entry.unitKey,
        reason: 'incomplete',
        spanCount: entry.spans.length,
        detail: inspection.reason,
      });
      return;
    }
    this.pending.delete(entry.traceId);
    remember(this.decided, entry.traceId, this.decidedMemory);

    const shape = inspection.shape;
    const rate = this.policy.rateFor({ route: shape.route, error: shape.error });
    if (entry.grouped) this.checkUnitRate(entry.unitKey, rate);

    if (entry.draw < rate) {
      this.counters.retained++;
      result.retained.push({
        traceId: entry.traceId,
        unitKey: entry.unitKey,
        grouped: entry.grouped,
        spans: entry.spans,
        shape,
        inclusionProbability: rate,
        weight: 1 / rate,
      });
      return;
    }
    this.counters.sampledOut++;
    result.dropped.push({
      traceId: entry.traceId,
      unitKey: entry.unitKey,
      reason: 'sampled-out',
      spanCount: entry.spans.length,
      inclusionProbability: rate,
    });
  }

  /**
   * Every trace in a retry group shares one draw, so the group is retained
   * or dropped as a unit only while the rate is also shared. If one member
   * resolves to a different rate the draw still binds them together, but the
   * weights no longer agree and the estimator would charge two different
   * populations to the same retained evidence. It is detectable here and
   * nowhere downstream, so it is refused here.
   */
  private checkUnitRate(unitKey: string, rate: number): void {
    const previous = this.unitRates.get(unitKey);
    if (previous !== undefined && previous !== rate) {
      throw new TraceSamplerError(
        `Traces in sampling unit ${unitKey} resolved to different rates, ${previous} and ${rate}. The unit shares a single draw, so its members are kept or dropped together, but two rates means two inclusion probabilities for one act of sampling and every total estimated from the unit would be wrong by their ratio. Make the rules agree across the group, for example by keying them on the route of the operation rather than on the route of each individual attempt.`,
        'incoherentUnit',
      );
    }
    if (previous !== undefined) return;
    if (this.unitRates.size >= UNIT_RATE_MEMORY) {
      const oldest = this.unitRates.keys().next();
      if (!oldest.done) this.unitRates.delete(oldest.value);
    }
    this.unitRates.set(unitKey, rate);
  }

  private evictOne(): void {
    if (this.onOverflow === 'reject') {
      throw new TraceSamplerError(
        `The trace buffer is full at ${this.capacity} traces. Dropping something is unavoidable here, and every choice of victim biases a different aggregate, so this sampler refuses rather than choosing quietly. Raise capacity, lower quietMs so whole traces leave sooner, lower the sampling rates so fewer traces are candidates, or set onOverflow to 'evict' to accept a counted and reported loss.`,
        'bufferFull',
      );
    }

    // Highest draw first: the trace furthest from being retained at any rate
    // the policy can produce, so it is the cheapest one to lose, and the
    // choice depends on a hash of the unit key and on nothing about the
    // trace's size, age, route or health. Evicting the oldest resident here
    // would target the longest running requests and truncate them.
    let victim: Pending | undefined;
    for (const entry of this.pending.values()) {
      if (victim === undefined || entry.draw > victim.draw) victim = entry;
    }
    if (victim === undefined) return;
    this.pending.delete(victim.traceId);
    remember(this.decided, victim.traceId, this.decidedMemory);
    this.counters.overflowDropped++;
    this.overflowed.push({
      traceId: victim.traceId,
      unitKey: victim.unitKey,
      reason: 'overflow',
      spanCount: victim.spans.length,
    });
  }
}
