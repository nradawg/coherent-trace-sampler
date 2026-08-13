/**
 * coherent-trace-sampler: sampling decisions that keep every retained trace
 * whole, and weights that keep the aggregates over them unbiased.
 *
 * Sampling spans independently is one line and it destroys the object being
 * sampled. A trace is a tree, and dropping an interior node does not shrink
 * the tree, it splits it: the child of a dropped parent has a parent id
 * nothing resolves, and every root finder written as "no parent in this set"
 * promotes it. So the trace arrives with a leaf standing in for the request,
 * and p95 of root latency starts sliding toward p95 of leaf latency without
 * any dashboard changing shape. The unit of sampling has to be the trace.
 *
 * That fixes the shape and leaves two problems standing.
 *
 * The first is the weights. Once the rate varies by route or by error
 * status, and it always does, retained_count / p has no p to use. Each
 * retained trace stands for a different number of unseen ones, so totals
 * are sums of 1/p and never counts rescaled afterwards. When the sampling
 * unit is a retry group rather than a single trace, one draw brings in
 * several traces, and a per trace quantity and a per unit quantity then
 * need the same weight applied a different number of times. Using one for
 * the other inflates the answer by the mean group size.
 *
 * The second is the buffer. Deciding on the route or the error flag means
 * waiting for the root span, which finishes last, and waiting needs memory
 * that eventually runs out. Evicting by arrival time evicts the traces that
 * are still running, and it evicts their earliest spans, so what survives
 * is a rootless prefix that looks like a fast, cheap, healthy trace. This
 * buffer evicts whole traces, chooses the victim by a hash that knows
 * nothing about the trace, and counts what it lost.
 *
 * @example
 * ```ts
 * import { CoherentSampler, SamplingPolicy, weightedQuantile } from 'coherent-trace-sampler';
 *
 * const sampler = new CoherentSampler({
 *   policy: new SamplingPolicy({
 *     defaultRate: 0.01,
 *     rules: [{ error: true, rate: 1 }, { route: '/checkout', rate: 0.5 }],
 *   }),
 *   quietMs: 5_000,
 *   maxLifetimeMs: 60_000,
 *   capacity: 50_000,
 * });
 *
 * for (const span of stream) sampler.offer(span, Date.now());
 * const { retained } = sampler.advanceClock(Date.now());
 * const p95 = weightedQuantile(retained, 0.95);
 * ```
 */

export {
  TraceSamplerError,
  assembleTrace,
  inspectTrace,
  unitDraw,
  validateSpan,
  type Span,
  type TraceFacts,
  type TraceInspection,
  type TraceSamplerErrorCode,
  type TraceShape,
} from './trace.js';

export { SamplingPolicy, type PolicyOptions, type SamplingRule } from './policy.js';

export {
  CoherentSampler,
  type DropReason,
  type DroppedTrace,
  type FlushResult,
  type SampledTrace,
  type SamplerOptions,
  type SamplerStats,
} from './sampler.js';

export {
  estimateTraceCount,
  estimateTraceMean,
  estimateTraceTotal,
  estimateUnitCount,
  estimateUnitTotal,
  toUnits,
  weightedQuantile,
  type SamplingUnit,
  type Weighted,
} from './estimate.js';
