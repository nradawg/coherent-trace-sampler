# coherent-trace-sampler

Sampling decisions that keep every retained trace whole, and weights that keep the aggregates over them unbiased.

```ts
import { CoherentSampler, SamplingPolicy, estimateTraceCount, weightedQuantile } from 'coherent-trace-sampler';

const sampler = new CoherentSampler({
  policy: new SamplingPolicy({
    defaultRate: 0.01,
    rules: [
      { error: true, rate: 1 },
      { route: '/checkout', rate: 0.5 },
      { route: '/checkout', error: true, rate: 1 },
    ],
  }),
  quietMs: 5_000,
  maxLifetimeMs: 60_000,
  capacity: 50_000,
  onOverflow: 'reject',
});

for (const span of stream) sampler.offer(span, Date.now());

const { retained, dropped } = sampler.advanceClock(Date.now());

weightedQuantile(retained, 0.95); // p95 of root latency, over the population
estimateTraceCount(retained); // how many traces there really were
```

Drop the third rule and the constructor throws. A trace on `/checkout` that errored matches the first two rules equally well and they disagree, so there is no rate to divide by, and the estimate downstream would depend on the order of an array.

## Sampling spans is one line and it splits the tree

`if (random() < 0.1) keep(span)` is the version everyone writes first. It does not thin a trace, it fragments it. A trace is a tree, and dropping an interior node leaves its children pointing at a parent that nothing resolves. Every root finder in the pipeline is written as "no parent in this set means root", so those children get promoted, and the trace arrives with a leaf standing in for the request.

Over 2000 traces of 21 spans each, sampled per span at 10 percent:

| | value |
| --- | --- |
| reassembled fragments | 1798 |
| fragments with no root among them | 1599 |
| p95 of "root" latency, per span | 41ms |
| p95 of root latency, truth | 484ms |
| p95 of root latency, per trace | 482ms |

Nothing errors. Nothing looks broken. The dashboard reports 41ms because it is measuring leaves.

So the sampling unit is a trace. `inspectTrace` keeps "this span has no parent" and "this span's parent is not here" as two different facts: the first is a root, the second means the trace is incomplete and is refused. A cycle is caught too, by reachability from the root, because every parent being present is not enough when `a` and `b` name each other.

## The decision has to survive the buffer

Keying the rate on the route or the error status means waiting for the root span, and the root span finishes last. Waiting needs memory, and memory runs out, so what the buffer does when it is full is the rest of the design.

Evicting by arrival time is the obvious answer and it is the worst one. The trace resident longest is the trace still running, so arrival order eviction targets exactly the slow requests, and it takes their earliest spans, which is the part that will hold the root. What comes out is a prefix: no root, a promoted child, a short duration, a small span count, no error flag because the failure had not happened yet. It does not look like damaged data.

660 traces (60 slow ones dribbling spans for a second, 600 quick ones) through a buffer with room for 25:

| | arrival order eviction | this library |
| --- | --- | --- |
| "traces" emitted | 2437 | 259 |
| emitted with no root | 1777 | 0 |
| mean reported root latency | 45.2ms | root latency of whatever it kept |
| true mean root latency | 127.3ms | 127.3ms |
| losses reported to the caller | 0 | 401 |

Three rules make the difference:

**Eviction removes a whole trace.** Never a prefix. An evicted trace is reported as lost, and `stats().overflowDropped` counts it.

**The victim is chosen by its draw**, a hash of the unit key, which knows nothing about the trace's size, age, route or health. Choosing by any property of the trace is a second sampling stage with an unknown and correlated probability, and no weight repairs that.

**The quiet period runs from the last span received**, not the first. A trace still producing spans is still alive, so a long request keeps resetting its own deadline instead of being cut off at a fixed age. Only `maxLifetimeMs` ends the wait, and a trace that is still partial then is dropped and counted, not emitted.

There is a fourth rule that only shows up once the first three are in place: a trace is decided once. Without that, a straggler span arriving after the flush opens a fresh entry under an id that has already been counted, and that entry is emitted as its own trace. A lone root, or a set of orphans. Both pass every structural check, and both add a small fast cheap trace to totals the real one is already in. In the run above that accounts for most of the gap between 660 real traces and 2437 naive emissions.

The draw is also what keeps the buffer small. It is a hash of the unit key, so it is known from the first span, before any fact about the trace is. A trace whose draw is at or above the highest rate the policy can produce cannot be retained no matter what the root turns out to say, so it never occupies a slot. The buffer holds candidates, not traffic.

## One over p, when p is not one number

`retained.length / p` is correct exactly once: when every trace in the population had the same p. Rates vary by route and by error status, so there is no single p to divide by, and each retained trace stands for a different number of unseen ones.

9500 fast reads at 1 percent, 500 errored requests kept in full, 599 retained:

| estimate of 10000 traces | value |
| --- | --- |
| `retained.length / 0.01` | 59900 |
| `retained.length / averageRate` | 1186 |
| sum of `1 / p` | 10400 |

The same split runs through the latency numbers. The retained set is 83 percent errors, because errors are kept in full, so the unweighted mean latency is 843ms against a true 97.5ms and the unweighted p95 is 1000ms against a true 50ms. Weighting by `1 / p` gives 95.7ms and 50ms.

`estimateTraceMean` is a ratio of two weighted sums rather than a weighted total over a separately estimated population size. The same weights appear above and below and their common scale cancels, so the error does not compound with the error in the denominator.

## Cost per trace and count per unit are different weights

When a retry group is sampled as a unit, one draw brings in every member. The trace weight and the unit weight are the same number, `1 / p`, and they are applied a different number of times.

1000 operations retried a few times each, 3000 traces, sampled at 10 percent:

| question | correct estimator | value | truth |
| --- | --- | --- | --- |
| how many traces | `1 / p` once per trace | 3140 | 3000 |
| how many operations | `1 / p` once per unit | 1050 | 1000 |

Use the trace weights for the second question and you get 3140 operations, three times too many, from an estimator that is otherwise correct. Use the unit weights for the first and you get 1050 traces. `SampledTrace[]` and `SamplingUnit[]` are separate types over separate functions, so the substitution does not typecheck.

`toUnits` refuses a unit whose members report different inclusion probabilities. One draw retained all of them, so one probability has to describe all of them. The sampler refuses the same thing earlier, at the point the second member of a group resolves to a rate that disagrees with the first.

## Known limitations

**Overflow eviction is not a draw.** With `onOverflow: 'evict'` the retained set stops being a strict probability sample, and the weights then understate the population by however much was evicted. The count is reported in `stats().overflowDropped` rather than corrected for, because correcting for it would require knowing what was in the evicted traces. The default is `'reject'`, which throws instead.

**Traces that never become whole are censored, and the censoring is correlated with duration.** The longest traces are the likeliest to miss `maxLifetimeMs`. `stats().incompleteDropped` counts them. There is no adjustment for the bias, only the number.

**The group rate conflict check has bounded memory.** The sampler remembers the rate of the last 4096 decided units. Two members of one group separated by more decided units than that will not be compared, and `toUnits` will only catch the conflict if both are in the same batch.

**Late span suppression has bounded memory too.** The last `max(1024, capacity * 4)` decided trace ids are remembered. A straggler arriving after its id has aged out starts a new trace, which is the failure described above, at whatever rate your stragglers arrive that late.

**A trace whose first span lacks `groupId` while a later one carries it may be filtered inconsistently at the door**, and that case is not detectable, because the first span left nothing behind. Set `groupId` on every span of every trace in the group.

**The estimator is unbiased, not precise.** Horvitz-Thompson variance grows as rates fall, so a 0.1 percent route contributes a few very heavy traces and a correspondingly wide interval. No variance estimate is provided here; the numbers above are single runs, and the population estimate in the mixed rate example is 4 percent high on a sample of 99 traces standing for 9500.

**Coherence across processes rests on two things being identical everywhere**: `unitDraw`, which is fixed, and the policy, which is yours. A rate change rolled out to some collectors and not others produces traces decided under two policies, and those traces arrive with holes in them.

**`weightedQuantile` uses nearest rank with no interpolation**, so it returns a value that some trace actually had. On a small retained set the reported percentile can sit some distance from the requested one.

**The route is read from the root span only.** A child span's route is the route of whatever it called, not of the request, so a route attribute anywhere else in the tree is ignored.

## Test

```bash
npm install
npm test   # 121 tests: trace shape, policy ambiguity, buffer eviction, estimator bias
```

The bias tests run the naive implementation next to this one on the same data and assert both numbers. A test that only checks the correct answer does not show that the wrong answer was ever tempting.

## License

MIT
