/**
 * Span and trace primitives: what a span is, what makes a set of spans a
 * whole trace, and the deterministic draw that makes a sampling decision
 * come out the same everywhere it is computed.
 */

export type TraceSamplerErrorCode =
  | 'badConfig'
  | 'badSpan'
  | 'incoherentTrace'
  | 'incoherentUnit'
  | 'ambiguousPolicy'
  | 'bufferFull'
  | 'clockWentBackwards'
  | 'badEstimate';

export class TraceSamplerError extends Error {
  constructor(
    message: string,
    readonly code: TraceSamplerErrorCode,
  ) {
    super(message);
    this.name = 'TraceSamplerError';
  }
}

export interface Span {
  traceId: string;
  spanId: string;
  /** Absent only on the root span. Absent on a non-root span is a bug in the caller. */
  parentSpanId?: string;
  name: string;
  /** Wall clock start of the span, in milliseconds. */
  startMs: number;
  durationMs: number;
  /**
   * The request route. Read from the root span only, because a child span
   * carries the route of whatever it called, not of the request.
   */
  route?: string;
  error?: boolean;
  /**
   * Identifies a set of traces that must be retained or dropped together:
   * a retry group, or any logical operation that spans several traces.
   * When present it must be present on every span of the trace, and every
   * span of every trace in the group must carry the same value.
   */
  groupId?: string;
}

/** Facts about a whole trace that the sampling policy is allowed to key on. */
export interface TraceFacts {
  route: string | undefined;
  error: boolean;
}

export interface TraceShape extends TraceFacts {
  traceId: string;
  rootSpanId: string;
  /**
   * Duration of the root span. Defined only because there is exactly one
   * span with no parent and every other span hangs off it.
   */
  rootDurationMs: number;
  spanCount: number;
}

export type TraceInspection =
  | { readonly ok: true; readonly shape: TraceShape }
  | { readonly ok: false; readonly reason: string };

export function validateSpan(span: Span): void {
  const bad = (detail: string): never => {
    throw new TraceSamplerError(
      `This span cannot be sampled because ${detail}. A sampling decision is made once per trace and every span has to agree on which trace that is, so a span that cannot be placed in a tree is refused at the door rather than counted into an aggregate later. Fix the instrumentation that produced the span, or drop it before it reaches the sampler.`,
      'badSpan',
    );
  };
  if (typeof span.traceId !== 'string' || span.traceId.length === 0) {
    bad('its traceId is empty');
  }
  if (typeof span.spanId !== 'string' || span.spanId.length === 0) {
    bad('its spanId is empty');
  }
  if (span.parentSpanId !== undefined && span.parentSpanId.length === 0) {
    bad(
      `its parentSpanId is the empty string, which is not the same as having no parent; omit the field entirely for a root span`,
    );
  }
  if (span.parentSpanId === span.spanId) {
    bad(`it is its own parent (spanId ${span.spanId})`);
  }
  if (!Number.isFinite(span.startMs)) {
    bad(`its startMs is ${String(span.startMs)} rather than a finite number`);
  }
  if (!Number.isFinite(span.durationMs) || span.durationMs < 0) {
    bad(`its durationMs is ${String(span.durationMs)} rather than a finite number of milliseconds at or above zero`);
  }
  if (span.groupId !== undefined && span.groupId.length === 0) {
    bad('its groupId is the empty string, which is indistinguishable from having no group; omit the field instead');
  }
  if (span.route !== undefined && span.route.length === 0) {
    bad('its route is the empty string, which no rule can match and which is not the same as an unrouted span; omit the field instead');
  }
}

/**
 * Decide whether a set of spans is a whole trace, without guessing.
 *
 * The naive root finder is `spans.filter((s) => !byId.has(s.parentSpanId))`,
 * which treats "my parent is not in this set" as "I am the root". That is
 * exactly the failure mode this library exists to prevent: drop a parent
 * and its child is promoted to root, so a leaf span's few milliseconds get
 * counted as a request's end to end latency and the p95 of root latency
 * quietly drifts toward the p95 of leaf latency. A dangling parent means
 * the trace is incomplete, which is a different fact from being rooted,
 * and the two are kept apart here.
 */
export function inspectTrace(spans: readonly Span[]): TraceInspection {
  if (spans.length === 0) {
    return { ok: false, reason: 'the set of spans is empty, so there is no trace to describe' };
  }

  const byId = new Map<string, Span>();
  const roots: Span[] = [];
  const traceId = spans[0]!.traceId;
  let error = false;

  for (const span of spans) {
    if (span.traceId !== traceId) {
      return {
        ok: false,
        reason: `it mixes spans from trace ${traceId} and trace ${span.traceId}, so no single request is described`,
      };
    }
    if (byId.has(span.spanId)) {
      return {
        ok: false,
        reason: `span id ${span.spanId} appears twice, so the parent links do not form a tree`,
      };
    }
    byId.set(span.spanId, span);
    if (span.parentSpanId === undefined) roots.push(span);
    if (span.error === true) error = true;
  }

  if (roots.length === 0) {
    return {
      ok: false,
      reason:
        'no span declares itself a root, so the request that started the trace has not arrived yet ' +
        'and the longest span present is a lower bound on the real latency rather than the latency',
    };
  }
  if (roots.length > 1) {
    const ids = roots.map((s) => s.spanId).join(', ');
    return {
      ok: false,
      reason: `${roots.length} spans declare themselves roots (${ids}), so root latency has no single value`,
    };
  }

  const root = roots[0]!;
  for (const span of spans) {
    if (span.parentSpanId !== undefined && !byId.has(span.parentSpanId)) {
      return {
        ok: false,
        reason:
          `span ${span.spanId} names parent ${span.parentSpanId}, which is not present. Treating it as a second root would report ${span.durationMs}ms as the latency of the whole request`,
      };
    }
  }

  // Reachability from the root is what rules out a cycle among non root
  // spans. Every parent being present is not enough: a and b can name each
  // other and satisfy that check while sitting outside the tree entirely.
  const childrenOf = new Map<string, Span[]>();
  for (const span of spans) {
    if (span.parentSpanId === undefined) continue;
    const siblings = childrenOf.get(span.parentSpanId);
    if (siblings === undefined) childrenOf.set(span.parentSpanId, [span]);
    else siblings.push(span);
  }
  const queue: Span[] = [root];
  const seen = new Set<string>([root.spanId]);
  while (queue.length > 0) {
    const next = queue.pop()!;
    for (const child of childrenOf.get(next.spanId) ?? []) {
      if (seen.has(child.spanId)) continue;
      seen.add(child.spanId);
      queue.push(child);
    }
  }
  if (seen.size !== spans.length) {
    const stranded = spans.find((s) => !seen.has(s.spanId))!;
    return {
      ok: false,
      reason:
        `span ${stranded.spanId} is not reachable from root ${root.spanId}, so the parent links contain a cycle rather than a tree`,
    };
  }

  return {
    ok: true,
    shape: {
      traceId,
      rootSpanId: root.spanId,
      rootDurationMs: root.durationMs,
      route: root.route,
      error,
      spanCount: spans.length,
    },
  };
}

/** The throwing form of {@link inspectTrace}, for spans assembled by hand. */
export function assembleTrace(spans: readonly Span[]): TraceShape {
  const inspection = inspectTrace(spans);
  if (inspection.ok) return inspection.shape;
  throw new TraceSamplerError(
    `These spans are not a whole trace: ${inspection.reason}. An aggregate computed over a partial trace is not a smaller sample of the truth, it is a different and flattering number, so the partial trace is refused instead of summarised. Wait for the missing spans, or discard the trace and count it as lost.`,
    'incoherentTrace',
  );
}

/**
 * FNV-1a over the whole key, followed by the MurmurHash3 finalizer.
 *
 * Two shortcuts are common here and both are wrong for this use. Reading
 * the leading hex digits of a trace id assumes the id is uniformly random,
 * and plenty of systems put a timestamp or a machine id in the front, which
 * turns "sample 1%" into "sample the first 1% of every second". Using
 * FNV-1a alone leaves the high bits poorly mixed for short inputs, and the
 * draw below is taken from the high bits, so sequential ids would land in
 * a contiguous block instead of being spread out. The finalizer costs four
 * instructions and removes both problems.
 */
function hash32(key: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/**
 * The trace's position in [0, 1). Retention is `draw < rate`.
 *
 * Nothing process local goes into this: no seed, no clock, no counter. Two
 * collectors handed the same trace have to reach the same verdict or the
 * trace arrives with holes in it, which is the shape this library refuses
 * to emit. Keeping the draw independent of the rate is what lets the rate
 * be revised upward while the trace is still in flight, which it routinely
 * is, because the error flag that escalates the rate can arrive after the
 * decision would otherwise have been made.
 */
export function unitDraw(unitKey: string): number {
  return hash32(unitKey) / 0x1_0000_0000;
}
