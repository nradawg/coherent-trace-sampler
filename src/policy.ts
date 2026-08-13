/**
 * The rate table: which traces are kept, and at what probability.
 *
 * The probability is not a detail of the keeping. It is the number every
 * downstream estimate divides by, so a rate that is merely "roughly what
 * happened" produces totals that are confidently wrong. The policy is
 * therefore a pure function of facts about a whole trace, it never guesses
 * when two rules disagree, and it reports the exact rate that was applied
 * rather than the rate the caller configured for the fleet.
 */

import { TraceSamplerError, type TraceFacts } from './trace.js';

export interface SamplingRule {
  /** Matches the root span's route exactly. Omit to match any route. */
  route?: string;
  /** Matches traces that contain at least one errored span. Omit to match either. */
  error?: boolean;
  /** Retention probability in [0, 1]. */
  rate: number;
}

export interface PolicyOptions {
  rules?: readonly SamplingRule[];
  /** Applied to traces that no rule matches. Required, because there is no safe guess. */
  defaultRate: number;
}

function specificity(rule: SamplingRule): number {
  return (rule.route === undefined ? 0 : 1) + (rule.error === undefined ? 0 : 1);
}

function describe(rule: SamplingRule): string {
  const parts: string[] = [];
  if (rule.route !== undefined) parts.push(`route ${rule.route}`);
  if (rule.error !== undefined) parts.push(`error ${String(rule.error)}`);
  return parts.length === 0 ? 'the catch all rule' : parts.join(' and ');
}

function checkRate(rate: number, where: string): void {
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0 || rate > 1) {
    throw new TraceSamplerError(
      `The rate for ${where} is ${String(rate)}, which is not a probability in [0, 1]. Every retained trace is weighted by one over its rate when totals are estimated, so a rate outside that range turns each retained trace into a negative or infinite number of imaginary ones. Set a rate between 0 (never keep) and 1 (always keep).`,
      'badConfig',
    );
  }
}

export class SamplingPolicy {
  private readonly rules: readonly SamplingRule[];
  private readonly defaultRate: number;
  /**
   * The largest rate any trace could ever draw. The sampler uses it to
   * discard a trace at the door instead of buffering it, which is sound
   * only because no later fact can raise a trace's rate above this.
   */
  readonly maxRate: number;

  constructor(options: PolicyOptions) {
    const rules = options.rules ?? [];
    checkRate(options.defaultRate, 'defaultRate');
    for (const rule of rules) {
      checkRate(rule.rate, describe(rule));
      if (rule.route !== undefined && rule.route.length === 0) {
        throw new TraceSamplerError(
          `A rule has an empty route. An empty route matches nothing, since a span with an empty route is refused before it reaches the policy. Give the rule a real route, or omit the field so the rule matches every route.`,
          'badConfig',
        );
      }
    }

    // Duplicate matchers are always a configuration mistake, even when the
    // rates agree, because the next edit to one of them silently becomes an
    // ambiguity that this constructor would then reject at deploy time.
    const seen = new Map<string, SamplingRule>();
    for (const rule of rules) {
      const key = JSON.stringify([rule.route ?? null, rule.error ?? null]);
      const previous = seen.get(key);
      if (previous !== undefined) {
        throw new TraceSamplerError(
          `Two rules match exactly ${describe(rule)}, one at rate ${previous.rate} and one at rate ${rule.rate}. Which one applies would depend on the order of the array, and a rate that depends on array order is a rate nobody can reproduce from the config. Delete one of them.`,
          'ambiguousPolicy',
        );
      }
      seen.set(key, rule);
    }

    // Ambiguity is decided now, over every distinguishable trace, rather
    // than at match time on whichever trace happens to hit it first. The
    // attribute space is small and finite: the routes the rules name, plus
    // one stand in for every route they do not, crossed with the error flag.
    const routes: (string | undefined)[] = [undefined];
    for (const rule of rules) {
      if (rule.route !== undefined && !routes.includes(rule.route)) routes.push(rule.route);
    }
    for (const route of routes) {
      for (const error of [false, true]) {
        const matches = rules.filter(
          (r) => (r.route === undefined || r.route === route) && (r.error === undefined || r.error === error),
        );
        if (matches.length < 2) continue;
        let best = -1;
        for (const rule of matches) best = Math.max(best, specificity(rule));
        const tied = matches.filter((r) => specificity(r) === best);
        const rates = new Set(tied.map((r) => r.rate));
        if (tied.length > 1 && rates.size > 1) {
          const which = tied.map((r) => `${describe(r)} at rate ${r.rate}`).join(', and ');
          const subject = route === undefined ? 'an unmatched route' : `route ${route}`;
          throw new TraceSamplerError(
            `A trace on ${subject} with error ${String(error)} matches ${tied.length} rules that are equally specific and disagree on the rate: ${which}. Picking one would make the inclusion probability a coin flip, and every total estimated from these traces divides by it. Add a rule that names both route and error for this case so the intended rate is written down.`,
            'ambiguousPolicy',
          );
        }
      }
    }

    this.rules = rules.slice();
    this.defaultRate = options.defaultRate;
    let max = options.defaultRate;
    for (const rule of rules) max = Math.max(max, rule.rate);
    this.maxRate = max;
  }

  /**
   * The retention probability for a trace, and therefore the number every
   * estimate over that trace divides by. Facts come from the assembled
   * trace, never from a single span, because `error` is a property of the
   * whole tree and `route` belongs to the root.
   */
  rateFor(facts: TraceFacts): number {
    let best: SamplingRule | undefined;
    let bestSpecificity = -1;
    for (const rule of this.rules) {
      if (rule.route !== undefined && rule.route !== facts.route) continue;
      if (rule.error !== undefined && rule.error !== facts.error) continue;
      const s = specificity(rule);
      if (s > bestSpecificity) {
        best = rule;
        bestSpecificity = s;
      }
    }
    return best === undefined ? this.defaultRate : best.rate;
  }
}
