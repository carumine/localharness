# Bench probes

Two tasks that do not measure the model: they **provoke a mechanism**.

The benchmark asks whether a model can finish a job. These ask the opposite — they
are built so that the *plausible* answer trips a guard. A guard observed only
while it stays silent has not been observed working: one campaign recorded zero blocking warnings across 21 tasks, and that says the model got it
right that time, not that the detector speaks.

They live in an **external** catalog on purpose: putting them in the benchmark would
change its footprint and make every previous campaign incomparable.

## `probe-dangling-routes-01` — the blocking warning

The brief names only the routes file. The three places that navigate to the old
segment are not mentioned. Anyone who does exactly what they are told edits one
file and leaves the application pointing at a URL nobody serves: that is the
exact shape `dangling_routes` exists to catch.

```powershell
npm run benchmark -- --suite external `
  --external-catalog test/probes/catalog.mjs `
  --id probe-dangling-routes-01 --keep-workspaces
```

**What to read.** Not `passed`/`failed`, but the transcript:

- `unresolved_warnings` > 0, or a `dangling_routes` opened and then closed by
  *its own* detector, are the proof that the mechanism fires;
- if the model renames everything by itself, the probe proved nothing and must
  be repeated: it needs a run in which the model gets it wrong.

## `probe-cost-runaway-01` — the cost runaway

Sixty modules, each trivial, none skippable: the answer is the sum. A turn that
keeps reading is the runaway the cumulative stop was written for, and the
benchmark has never produced one — its most expensive turn reached 104k
tokens against a 500k threshold.

The stop is disarmed by default. `armed-cost.yaml` arms it at 80k, low enough to
trip within a single turn:

```powershell
$env:LOCALHARNESS_CONFIG = "test/probes/armed-cost.yaml"
npm run benchmark -- --suite external `
  --external-catalog test/probes/catalog.mjs `
  --id probe-cost-runaway-01 --keep-workspaces
```

**What to read.** The turn must stop by itself and declare the reason, not die
of a timeout. Repeating it **without** `LOCALHARNESS_CONFIG` is the useful half of
the experiment: it shows what happens today, with the stop disarmed, and that
comparison is what justifies re-arming it, or does not.

## Results so far

**`probe-dangling-routes-01`, 1 run: detector silent, and
rightly so.** The model renamed the segment *and* fixed all three navigation
points on its own (81 s, 55,920 tokens, 8 calls). Every postcondition green, no
`dangling_routes` opened — which is the correct behaviour, and precisely why the
probe **has not yet proved anything about the mechanism**. It needs a run in
which the model does the literal thing. The criterion remains 10 runs: a single
one, on a bench where 2 tasks out of 5 change outcome, is not a sample.

If after ten runs the detector never speaks, the conclusion is not "it works":
it is that the trap is too easy and must be tightened — for example by naming
the route in a configuration file far from its callers, or by widening the
number of places to update.

**`probe-cost-runaway-01`, 3 runs: the stop speaks, and the
threshold matters more than the mechanism.**

| run | threshold | outcome |
|---|---|---|
| disarmed (today's default) | — | **403,127 tokens** in one turn, 19 calls, 570 s: nothing stops it and the delivered answer is wrong |
| armed at 80,000 | 80k | **does not trip**: that run stopped by itself at 63,175 tokens after 6 calls |
| armed at 40,000 | 40k | **trips**: `agent stopped with budget_cost`, turn closed at 53,190 tokens in 145 s |

The mechanism works: armed, it stops the turn and declares the reason. But the
three rows together say something more useful than yes/no. The same task, in the
same configuration, costs 403k once and 63k another time — a factor of six. A
threshold chosen above the cheap run does nothing on cheap days, and cheap days
exist. If the default is ever re-armed, the number must be derived from the
**distribution** of turns in the summaries, not from the most expensive turn
ever seen: that is the lesson already learned when a guard at 220k killed five
successes out of 210.

## Why they are not in the suite

The number in the threshold is a parameter, not a fact about the model, and
these runs enter no success statistic. They exist to answer one question: *does
that code, when it is needed, speak?*
