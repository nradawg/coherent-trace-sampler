/**
 * Turning retained traces back into statements about all the traces.
 *
 * The estimator everyone writes first is `retained.length / p`, and it is
 * correct exactly once: when every trace in the population had the same p.
 * The moment the rate varies by route or by error status, and it always
 * does, that expression has no p to use. Averaging the rates does not fix
 * it, and neither does using the fleet wide configured rate, because the
 * retained set is not a uniform sample of the population any more. Each
 * retained trace stands for a different number of unseen ones.
 *
 * The fix is the Horvitz-Thompson estimator: a retained trace with
 * inclusion probability p counts as 1/p traces, and totals are sums of
 * those weights rather than counts scaled after the fact. It is unbiased
 * for any set of per trace probabilities, including probabilities that
 * differ from trace to trace, which is the case that breaks the count
 * scaling version.
 *
 * There is a second weighting bug that the first fix does not touch. When
 * the sampling unit is a group of traces, a retry group kept or dropped
 * together, then one draw brought in every member of that group. A per
 * trace quantity such as total cost is a sum over traces and takes the
 * weight once per trace. A per unit quantity such as the number of retried
 * operations is a sum over units and takes the weight once per unit. Apply
 * the trace weights to a unit level question and the answer is inflated by
 * the average group size, which is not a small factor and not a constant
 * one. The two are separate functions here, over separate types, so the
 * mistake is hard to make and impossible to make silently.
 */

import { TraceSamplerError } from './trace.js';
import type { SampledTrace } from './sampler.js';

/** Anything carrying an inclusion probability can be weighted. */
export interface Weighted {
  readonly inclusionProbability: number;
  readonly weight: number;
}

/** A group of traces brought in by a single draw. */
export interface SamplingUnit {
  unitKey: string;
  traces: readonly SampledTrace[];
  inclusionProbability: number;
  /** One over the inclusion probability, applied once for the whole unit. */
  weight: number;
}

function checkWeight(item: Weighted, where: string): void {
  const { inclusionProbability: p, weight: w } = item;
  if (!Number.isFinite(p) || p <= 0 || p > 1) {
    throw new TraceSamplerError(
      `${where} has an inclusion probability of ${String(p)}, which is not in (0, 1]. A retained trace with probability zero is a contradiction, since it was retained, and everything here divides by that number. Take the traces from the sampler rather than constructing them, or fix whatever produced the probability.`,
      'badEstimate',
    );
  }
  if (!Number.isFinite(w) || Math.abs(w - 1 / p) > 1e-9 * Math.max(1, w)) {
    throw new TraceSamplerError(
      `${where} has weight ${String(w)} but inclusion probability ${p}, and the weight must be one over the probability (${1 / p}). A weight edited apart from its probability is how a rate change lands in one place and not the other, and the totals stay plausible while being wrong by the ratio. Recompute the weight from the probability.`,
      'badEstimate',
    );
  }
}

function checkValue(value: number, where: string): number {
  if (!Number.isFinite(value)) {
    throw new TraceSamplerError(
      `The value extracted from ${where} is ${String(value)} rather than a finite number. One such value poisons every sum it enters, and the result comes back as NaN long after the trace that caused it is unidentifiable. Filter the trace out deliberately, or return a number.`,
      'badEstimate',
    );
  }
  return value;
}

function requireNonEmpty(traces: readonly unknown[], what: string): void {
  if (traces.length === 0) {
    throw new TraceSamplerError(
      `${what} is empty. An estimate from no observations is not zero and not any other number, it is undefined, and returning zero here would read downstream as a real measurement of no traffic. Check the count before asking for the estimate.`,
      'badEstimate',
    );
  }
}

/**
 * Estimated number of traces in the population, retained or not.
 *
 * This is a sum of weights, not a count divided by a rate. With two routes
 * sampled at 1% and 100%, the count divided by either rate is wrong by
 * roughly the ratio between them, and divided by their average it is wrong
 * in whichever direction the traffic mix leans that hour.
 */
export function estimateTraceCount(traces: readonly SampledTrace[]): number {
  let total = 0;
  for (const trace of traces) {
    checkWeight(trace, `Trace ${trace.traceId}`);
    total += trace.weight;
  }
  return total;
}

/** Estimated sum of a per trace quantity over the whole population. */
export function estimateTraceTotal(
  traces: readonly SampledTrace[],
  valueOf: (trace: SampledTrace) => number,
): number {
  let total = 0;
  for (const trace of traces) {
    checkWeight(trace, `Trace ${trace.traceId}`);
    total += trace.weight * checkValue(valueOf(trace), `trace ${trace.traceId}`);
  }
  return total;
}

/**
 * Estimated mean of a per trace quantity.
 *
 * The ratio of two weighted sums, not a weighted total divided by an
 * independently estimated population size. The two differ whenever the
 * sample is not perfectly balanced, and the ratio form is the one whose
 * error does not grow with the error in the denominator, because the same
 * weights appear above and below and their common scale cancels.
 */
export function estimateTraceMean(
  traces: readonly SampledTrace[],
  valueOf: (trace: SampledTrace) => number,
): number {
  requireNonEmpty(traces, 'The set of retained traces');
  return estimateTraceTotal(traces, valueOf) / estimateTraceCount(traces);
}

/**
 * A weighted quantile over retained traces, by default over root latency.
 *
 * Taking the ordinary p95 of the retained traces treats every retained
 * trace as one trace, which is true only under a flat rate. Keep every
 * errored trace and one in a hundred healthy ones, and the retained set is
 * mostly errors, so the unweighted p95 is close to the p95 of the errors.
 * Weighting restores the population each retained trace was drawn from.
 *
 * The value read is the root span's duration, which is defined only because
 * the sampler refuses to emit a trace whose root is missing. Under per span
 * sampling the same expression reads whichever span survived and lost its
 * parent, and the answer drifts toward the latency of leaves.
 */
export function weightedQuantile(
  traces: readonly SampledTrace[],
  q: number,
  valueOf: (trace: SampledTrace) => number = (t) => t.shape.rootDurationMs,
): number {
  requireNonEmpty(traces, 'The set of retained traces');
  if (!Number.isFinite(q) || q < 0 || q > 1) {
    throw new TraceSamplerError(
      `The quantile is ${String(q)}, which is not in [0, 1]. p95 is 0.95, not 95. A quantile above one has no meaning and silently clamping it would report the maximum as though it were the requested percentile.`,
      'badEstimate',
    );
  }

  const points: { value: number; weight: number }[] = [];
  let totalWeight = 0;
  for (const trace of traces) {
    checkWeight(trace, `Trace ${trace.traceId}`);
    const value = checkValue(valueOf(trace), `trace ${trace.traceId}`);
    points.push({ value, weight: trace.weight });
    totalWeight += trace.weight;
  }
  points.sort((a, b) => a.value - b.value);

  const target = q * totalWeight;
  let seen = 0;
  for (const point of points) {
    seen += point.weight;
    if (seen >= target) return point.value;
  }
  return points[points.length - 1]!.value;
}

/**
 * Regroup retained traces into the units they were actually drawn as.
 *
 * Members of a unit share one draw, so they share one inclusion
 * probability. Disagreement means the group was not a sampling unit at all
 * and no single weight describes it, which is refused rather than averaged.
 */
export function toUnits(traces: readonly SampledTrace[]): SamplingUnit[] {
  const byKey = new Map<string, SampledTrace[]>();
  for (const trace of traces) {
    checkWeight(trace, `Trace ${trace.traceId}`);
    const existing = byKey.get(trace.unitKey);
    if (existing === undefined) byKey.set(trace.unitKey, [trace]);
    else existing.push(trace);
  }

  const units: SamplingUnit[] = [];
  for (const [unitKey, members] of byKey) {
    const first = members[0]!;
    for (const member of members) {
      if (member.inclusionProbability !== first.inclusionProbability) {
        throw new TraceSamplerError(
          `Traces ${first.traceId} and ${member.traceId} are both in sampling unit ${unitKey} but report inclusion probabilities ${first.inclusionProbability} and ${member.inclusionProbability}. One draw retained both of them, so one probability has to describe both, and there is no honest way to pick between the two. Fix the policy so the members of a unit resolve to the same rate.`,
          'incoherentUnit',
        );
      }
    }
    units.push({
      unitKey,
      traces: members,
      inclusionProbability: first.inclusionProbability,
      weight: first.weight,
    });
  }
  return units;
}

/**
 * Estimated number of sampling units in the population.
 *
 * One weight per unit. Summing the trace weights instead answers a
 * different question, "how many traces", and overstates the number of units
 * by the mean group size. With retry groups averaging four attempts that is
 * a fourfold error in the count of retried operations, reported by an
 * estimator that is otherwise correct.
 */
export function estimateUnitCount(units: readonly SamplingUnit[]): number {
  let total = 0;
  for (const unit of units) {
    checkWeight(unit, `Unit ${unit.unitKey}`);
    total += unit.weight;
  }
  return total;
}

/** Estimated sum of a per unit quantity: the weight is applied once per unit. */
export function estimateUnitTotal(
  units: readonly SamplingUnit[],
  valueOf: (unit: SamplingUnit) => number,
): number {
  let total = 0;
  for (const unit of units) {
    checkWeight(unit, `Unit ${unit.unitKey}`);
    total += unit.weight * checkValue(valueOf(unit), `unit ${unit.unitKey}`);
  }
  return total;
}
