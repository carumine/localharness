#!/usr/bin/env node
/**
 * The A/B gate (P4), executable instead of remembered.
 *
 * An earlier A/B campaign was decided correctly, but it was decided
 * by a person reading two JSON files and holding nine rules in their head. The
 * rules were then written down as prose, which is the format in which a gate
 * quietly stops being applied: the arm that "obviously" improved things is the
 * arm nobody re-checks for lost tool calls, and a KEEP that skipped a gate
 * looks exactly like a KEEP that passed all of them.
 *
 * So the nine minimum gates run here, over the artefacts, and the verdict is
 * one of KEEP, REJECT or INCONCLUSIVE — never a summary sentence.
 *
 * ## What this tool refuses to do
 *
 * It does not guess about evidence it cannot see. Four gates depend on facts
 * that live outside the report: whether the CPU suite was green, whether a
 * human read the discordant tasks, whether those tasks were repeated, and
 * whether thermal conditions were annotated. Each is UNKNOWN until it is
 * attested on the command line, and an UNKNOWN gate can never produce a KEEP.
 * INCONCLUSIVE is a normal outcome here, not a malfunction.
 *
 * It also never modifies a report. A gate that could edit its own input would
 * be worth nothing.
 *
 * Two report shapes are accepted: the GPU benchmark's `ab-report.json` (two arms with
 * their own aggregates) and, through `--q2ab`, the local runner's report (one
 * row per group, arm and repetition). See fromQ2abReport for what the second
 * one can and cannot establish.
 *
 *   node test/q2-ab/gate.mjs --report path/to/ab-report.json
 *   node test/q2-ab/gate.mjs --report r.json --cpu-gates-passed \
 *        --discordant-reviewed --discordant-repeated --thermal "62C peak, no throttling"
 *   node test/q2-ab/gate.mjs --q2ab .tmp/q2-ab/<stamp>/report.json --group <name>
 *   node test/q2-ab/gate.mjs --report r.json --json verdict.json
 *   node test/q2-ab/gate.mjs --selftest
 *
 * Exit codes: 0 KEEP, 1 REJECT, 3 INCONCLUSIVE, 2 usage or parse error.
 */

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Cache-hit ratio the candidate may lose before gate 6 calls it a regression. */
const DEFAULT_CACHE_TOLERANCE = 0.01;
/**
 * Model-time regression tolerated by gate 7. Wall time on this bench moves a
 * few percent between identical runs; a tolerance stated here is honest, a
 * tolerance applied silently is not.
 */
const DEFAULT_TIME_TOLERANCE = 0.05;
/** Minimum sample per arm before an equal score can support KEEP. */
const DEFAULT_MINIMUM_RUNS_PER_ARM = 3;

export const PASS = "PASS";
export const FAIL = "FAIL";
export const UNKNOWN = "UNKNOWN";

/**
 * Did the arm run this check at all? The benchmark writes "ok"/"FAIL" for a check
 * it ran and "-" for one it did not, so a check that disappears between arms
 * is evidence lost rather than evidence passed.
 */
function ran(verdict) {
  return verdict !== undefined && verdict !== null && verdict !== "-";
}

function byTaskId(tasks) {
  return new Map((tasks ?? []).map((task) => [task.taskId, task]));
}

function ratio(candidate, baseline) {
  if (!Number.isFinite(baseline) || baseline === 0) return undefined;
  return candidate / baseline;
}

function percent(value) {
  return value === undefined ? "n/a" : `${(value * 100).toFixed(1)}%`;
}

/**
 * Evaluate the nine minimum gates. Pure: it reads a parsed report plus the
 * attestations, and returns the verdict with one row per gate.
 */
export function evaluateGates(report, attestations = {}, options = {}) {
  const cacheTolerance = options.cacheTolerance ?? DEFAULT_CACHE_TOLERANCE;
  const timeTolerance = options.timeTolerance ?? DEFAULT_TIME_TOLERANCE;
  const minimumRunsPerArm =
    options.minimumRunsPerArm ?? DEFAULT_MINIMUM_RUNS_PER_ARM;
  if (!Number.isInteger(minimumRunsPerArm) || minimumRunsPerArm < 1) {
    throw new Error("minimumRunsPerArm must be a positive integer");
  }
  const baseline = report?.baseline;
  const candidate = report?.candidate;
  if (!baseline?.aggregate || !candidate?.aggregate) {
    throw new Error("report must contain baseline.aggregate and candidate.aggregate");
  }
  const base = baseline.aggregate;
  const cand = candidate.aggregate;
  const baseTasks = byTaskId(baseline.tasks);
  const candTasks = byTaskId(candidate.tasks);

  // Discordant tasks: recomputed rather than trusted, so a report that lists
  // the wrong ones cannot hide a task that changed verdict.
  const discordant = [];
  for (const [taskId, task] of baseTasks) {
    const other = candTasks.get(taskId);
    if (other && other.status !== task.status) discordant.push(taskId);
  }

  // Gate 4: evidence the candidate stopped producing. A check the baseline ran
  // and the candidate did not is a lost verification, whatever the score says.
  const lostEvidence = [];
  let checksCompared = 0;
  for (const [taskId, task] of baseTasks) {
    const other = candTasks.get(taskId);
    if (!other) {
      lostEvidence.push(`${taskId}: absent from the candidate arm`);
      continue;
    }
    for (const check of ["build", "test", "postcondition"]) {
      if (!ran(task[check])) continue;
      checksCompared += 1;
      if (!ran(other[check])) {
        lostEvidence.push(`${taskId}: ${check} ran in baseline, not in candidate`);
      }
    }
  }
  const anomalies = [
    ...(report.anomalies ?? []),
    ...(base.anomalies ?? []),
    ...(cand.anomalies ?? []),
  ];

  const cacheDelta = cand.cacheHitRatio - base.cacheHitRatio;
  const prefillRatio = ratio(cand.processedPromptTokens, base.processedPromptTokens);
  const modelTimeRatio = ratio(cand.modelTimeMs, base.modelTimeMs);
  const wallTimeRatio = ratio(cand.wallTimeMs, base.wallTimeMs);
  const prefillKnown =
    Number.isFinite(base.processedPromptTokens) &&
    Number.isFinite(cand.processedPromptTokens);
  const cacheKnown =
    Number.isFinite(base.cacheHitRatio) && Number.isFinite(cand.cacheHitRatio);
  const basePassRate = ratio(base.passed, base.total);
  const candidatePassRate = ratio(cand.passed, cand.total);

  const gates = [
    {
      id: 1,
      name: "CPU tests and deterministic E2E green",
      status: attestations.cpuGatesPassed ? PASS : UNKNOWN,
      detail: attestations.cpuGatesPassed
        ? String(attestations.cpuGatesPassed)
        : "not attested (--cpu-gates-passed)",
    },
    {
      id: 2,
      name: "score not below baseline",
      status:
        base.total < minimumRunsPerArm || cand.total < minimumRunsPerArm
          ? UNKNOWN
          : candidatePassRate >= basePassRate
            ? PASS
            : FAIL,
      detail:
        `${cand.passed}/${cand.total} vs ${base.passed}/${base.total}; ` +
        `minimum ${minimumRunsPerArm} run(s) per arm`,
    },
    {
      id: 3,
      name: "discordant tasks inspected one by one",
      status:
        discordant.length === 0
          ? PASS
          : attestations.discordantReviewed
            ? PASS
            : UNKNOWN,
      detail:
        discordant.length === 0
          ? "no discordant task"
          : `${discordant.length} discordant: ${discordant.join(", ")}`,
    },
    {
      id: 4,
      name: "no tool call, error or verification evidence lost",
      status:
        lostEvidence.length > 0 || anomalies.length > 0
          ? FAIL
          : checksCompared > 0 || attestations.evidenceReviewed
            ? PASS
            : UNKNOWN,
      detail:
        lostEvidence.length > 0 || anomalies.length > 0
          ? [...lostEvidence, ...anomalies.map(String)].join("; ")
          : checksCompared > 0
            ? `${checksCompared} baseline check(s) have a candidate counterpart; no anomaly`
            : attestations.evidenceReviewed
              ? `transcript evidence reviewed: ${String(attestations.evidenceReviewed)}`
              : "no comparable checks in the report and no transcript review attested (--evidence-reviewed)",
    },
    {
      id: 5,
      name: "processed prompt tokens not worse",
      status: !prefillKnown
        ? UNKNOWN
        : cand.processedPromptTokens <= base.processedPromptTokens
          ? PASS
          : FAIL,
      detail:
        `${cand.processedPromptTokens} vs ${base.processedPromptTokens} ` +
        `(${percent(prefillRatio)} of baseline)`,
    },
    {
      id: 6,
      name: "cache hit stable or better",
      status: !cacheKnown
        ? UNKNOWN
        : cacheDelta >= -cacheTolerance
          ? PASS
          : FAIL,
      detail:
        `${percent(cand.cacheHitRatio)} vs ${percent(base.cacheHitRatio)} ` +
        `(tolerance ${percent(cacheTolerance)})`,
    },
    {
      id: 7,
      name: "wall and model time not worse",
      // The gate promises both clocks. Missing either one is not a pass: a
      // faster wall clock cannot establish that model time did not regress,
      // and vice versa.
      status:
        modelTimeRatio === undefined || wallTimeRatio === undefined
          ? UNKNOWN
          : [modelTimeRatio, wallTimeRatio].some(
                (value) => value !== undefined && value > 1 + timeTolerance,
              )
            ? FAIL
            : PASS,
      detail:
        `model ${percent(modelTimeRatio)}, wall ${percent(wallTimeRatio)} of baseline ` +
        `(tolerance ${percent(timeTolerance)})`,
    },
    {
      id: 8,
      name: "temperature and throttling annotated",
      status: attestations.thermal ? PASS : UNKNOWN,
      detail: attestations.thermal
        ? String(attestations.thermal)
        : "not annotated (--thermal)",
    },
    {
      id: 9,
      name: "discordant tasks repeated before attributing causality",
      status:
        discordant.length === 0
          ? PASS
          : attestations.discordantRepeated
            ? PASS
            : UNKNOWN,
      detail:
        discordant.length === 0
          ? "no causality to attribute"
          : "repetition not attested (--discordant-repeated)",
    },
  ];

  const failed = gates.filter((gate) => gate.status === FAIL);
  const unknown = gates.filter((gate) => gate.status === UNKNOWN);
  const verdict =
    failed.length > 0 ? "REJECT" : unknown.length > 0 ? "INCONCLUSIVE" : "KEEP";
  return {
    verdict,
    gates,
    discordant,
    failed: failed.map((gate) => gate.id),
    unknown: unknown.map((gate) => gate.id),
  };
}

/**
 * Normalize a local `test/q2-ab/run.mjs` report into the two-arm shape above.
 *
 * The benchmark writes one report per campaign with `baseline`/`candidate`
 * aggregates; the local runner writes one row per (group, variant, repetition).
 * Without this adapter the gate would only ever be usable on the benchmark, which
 * is the half of the evidence that needs a GPU and a fixture farm — the local
 * runner is where a candidate is actually iterated on.
 *
 * Two deliberate choices. Thermally invalid rows are NOT dropped: they become
 * anomalies, so gate 4 fails and the campaign has to be repeated under a lower
 * ceiling instead of being quietly averaged with the healthy ones. New local
 * reports carry the runner's workspace-backed postcondition explicitly; old
 * archives do not, so gate 4 remains UNKNOWN for them rather than inferring a
 * check from the aggregate pass/fail score.
 */
export function fromQ2abReport(report, groupName) {
  const rows = (report.results ?? []).filter((row) => row.group === groupName);
  if (rows.length === 0) {
    const seen = [...new Set((report.results ?? []).map((row) => row.group))];
    throw new Error(
      `no rows for group "${groupName}"${seen.length ? ` (present: ${seen.join(", ")})` : ""}`,
    );
  }
  const anomalies = [];
  const arm = (variant) => {
    const armRows = rows.filter((row) => row.variant === variant);
    const sum = (key) =>
      armRows.reduce((total, row) => total + (row[key] ?? 0), 0);
    const knownSum = (key) =>
      armRows.length > 0 && armRows.every((row) => Number.isFinite(row[key]))
        ? armRows.reduce((total, row) => total + row[key], 0)
        : undefined;
    for (const row of armRows) {
      if (row.thermallyInvalid) {
        anomalies.push(
          `${groupName}/${variant}#${row.repetition}: thermally invalid (peak ${row.gpuPeakC} C)`,
        );
      }
      if (row.error) {
        anomalies.push(`${groupName}/${variant}#${row.repetition}: ${row.error}`);
      }
    }
    const cached = knownSum("cachedPromptTokens");
    const processed = knownSum("processedPromptTokens");
    return {
      aggregate: {
        passed: armRows.filter((row) => row.status === "pass").length,
        total: armRows.length,
        generations: sum("generations"),
        promptTokens: sum("promptTokens"),
        completionTokens: sum("completionTokens"),
        cachedPromptTokens: cached,
        processedPromptTokens: processed,
        cacheHitRatio:
          cached !== undefined && processed !== undefined && cached + processed > 0
            ? cached / (cached + processed)
            : undefined,
        wallTimeMs: knownSum("elapsedMs"),
        // New reports carry the llama-server model clock. Older archives do
        // not: preserve that as UNKNOWN rather than manufacturing zero.
        modelTimeMs: knownSum("modelTimeMs"),
        observationsProjected: sum("observationsProjected"),
        observationBytesReclaimed: sum("observationBytesReclaimed"),
        anomalies: [],
      },
      tasks: armRows.map((row) => ({
        taskId: `${row.group}#${row.repetition}`,
        status: row.status === "pass" ? "passed" : "failed",
        stopReason: row.stopReason,
        postcondition: row.postcondition,
      })),
    };
  };
  const baseline = arm("baseline");
  const candidate = arm("candidate");
  return { baseline, candidate, anomalies };
}

/** Verdicts map to exit codes so a script can branch without parsing prose. */
export function exitCodeFor(verdict) {
  return verdict === "KEEP" ? 0 : verdict === "REJECT" ? 1 : 3;
}

export function renderVerdict(result) {
  const lines = [
    `verdict: ${result.verdict}`,
    "",
    ...result.gates.map(
      (gate) =>
        `  ${String(gate.id).padStart(2)}. [${gate.status.padEnd(7)}] ${gate.name} — ${gate.detail}`,
    ),
  ];
  if (result.verdict === "INCONCLUSIVE") {
    lines.push(
      "",
      `INCONCLUSIVE: gate(s) ${result.unknown.join(", ")} were never established.`,
      "Nothing here says the candidate is bad; it says the evidence for KEEP is not complete.",
    );
  }
  if (result.verdict === "REJECT") {
    lines.push("", `REJECT: gate(s) ${result.failed.join(", ")} failed.`);
  }
  return lines.join("\n");
}

// --- self-test -------------------------------------------------------------

/** A minimal report where both arms are identical, for the fixture cases. */
function fixture(overrides = {}) {
  const arm = (over = {}) => ({
    aggregate: {
      passed: 8,
      total: 15,
      processedPromptTokens: 65_000,
      cachedPromptTokens: 1_100_000,
      cacheHitRatio: 0.94,
      wallTimeMs: 2_000_000,
      modelTimeMs: 1_800_000,
      anomalies: [],
      ...over.aggregate,
    },
    tasks: over.tasks ?? [
      { taskId: "t1", status: "passed", build: "ok", test: "ok", postcondition: "-" },
    ],
  });
  return {
    baseline: arm(overrides.baseline),
    candidate: arm(overrides.candidate),
    anomalies: overrides.anomalies ?? [],
  };
}

const ATTESTED = {
  cpuGatesPassed: "npm test 1380 pass",
  discordantReviewed: true,
  discordantRepeated: true,
  thermal: "cpu-only run",
};

async function selftest() {
  const failures = [];
  let checked = 0;
  const check = (name, actual, expected) => {
    checked += 1;
    if (actual !== expected) failures.push(`${name}: expected ${expected}, got ${actual}`);
  };

  // Fully attested, no regression anywhere.
  check("identical arms keep", evaluateGates(fixture(), ATTESTED).verdict, "KEEP");

  // The same report without attestations can never reach KEEP.
  check("unattested is inconclusive", evaluateGates(fixture()).verdict, "INCONCLUSIVE");

  const noChecks = fixture({
    baseline: { tasks: [{ taskId: "t1", status: "passed" }] },
    candidate: { tasks: [{ taskId: "t1", status: "passed" }] },
  });
  check(
    "zero comparable checks is inconclusive",
    evaluateGates(noChecks, ATTESTED).verdict,
    "INCONCLUSIVE",
  );
  check(
    "attested transcript review establishes missing report checks",
    evaluateGates(noChecks, { ...ATTESTED, evidenceReviewed: "both transcripts" })
      .gates.find((gate) => gate.id === 4)?.status,
    PASS,
  );

  const missingModelClock = fixture({
    baseline: { aggregate: { modelTimeMs: undefined } },
    candidate: { aggregate: { modelTimeMs: undefined } },
  });
  check(
    "missing model clock is inconclusive",
    evaluateGates(missingModelClock, ATTESTED).verdict,
    "INCONCLUSIVE",
  );

  // A lower score is a reject regardless of how good the numbers look.
  check(
    "lower score rejects",
    evaluateGates(
      fixture({ candidate: { aggregate: { passed: 7, processedPromptTokens: 1 } } }),
      ATTESTED,
    ).verdict,
    "REJECT",
  );

  // More real prefill is exactly the receipt failure mode.
  check(
    "more prefill rejects",
    evaluateGates(
      fixture({ candidate: { aggregate: { processedPromptTokens: 99_000 } } }),
      ATTESTED,
    ).verdict,
    "REJECT",
  );

  // A collapsed cache with an unchanged score still fails.
  check(
    "cache collapse rejects",
    evaluateGates(
      fixture({ candidate: { aggregate: { cacheHitRatio: 0.5 } } }),
      ATTESTED,
    ).verdict,
    "REJECT",
  );

  // A check that stopped running is lost evidence, not a passing arm.
  check(
    "lost verification rejects",
    evaluateGates(
      fixture({
        candidate: {
          tasks: [
            { taskId: "t1", status: "passed", build: "ok", test: "-", postcondition: "-" },
          ],
        },
      }),
      ATTESTED,
    ).verdict,
    "REJECT",
  );

  // A discordant task with equal totals needs a human and a repetition.
  const discordantReport = fixture({
    baseline: { tasks: [{ taskId: "t1", status: "passed", build: "ok" }] },
    candidate: { tasks: [{ taskId: "t1", status: "failed", build: "ok" }] },
  });
  check(
    "discordant needs review",
    evaluateGates(discordantReport, { ...ATTESTED, discordantReviewed: false }).verdict,
    "INCONCLUSIVE",
  );
  check(
    "discordant found",
    evaluateGates(discordantReport, ATTESTED).discordant.join(","),
    "t1",
  );

  // The local runner's own report shape, through the adapter.
  const q2ab = {
    results: [
      {
        group: "observation_projection",
        variant: "baseline",
        repetition: 1,
        status: "pass",
        generations: 12,
        cachedPromptTokens: 90_000,
        processedPromptTokens: 10_000,
        elapsedMs: 300_000,
        observationsProjected: 0,
        observationBytesReclaimed: 0,
      },
      {
        group: "observation_projection",
        variant: "candidate",
        repetition: 1,
        status: "pass",
        generations: 12,
        cachedPromptTokens: 85_000,
        processedPromptTokens: 8_000,
        elapsedMs: 290_000,
        observationsProjected: 4,
        observationBytesReclaimed: 21_000,
      },
    ],
  };
  const adapted = fromQ2abReport(q2ab, "observation_projection");
  check(
    "q2ab adapter without checks or model clock is inconclusive",
    evaluateGates(adapted, ATTESTED).verdict,
    "INCONCLUSIVE",
  );
  check(
    "one run per arm cannot keep",
    evaluateGates(adapted, ATTESTED).gates.find((gate) => gate.id === 2)?.status,
    UNKNOWN,
  );
  check(
    "q2ab adapter carries the reclaimed bytes",
    adapted.candidate.aggregate.observationBytesReclaimed,
    21_000,
  );
  const noPrefillTelemetry = fromQ2abReport(
    {
      results: q2ab.results.map((row) => {
        const {
          cachedPromptTokens: _cached,
          processedPromptTokens: _processed,
          ...withoutTelemetry
        } = row;
        return withoutTelemetry;
      }),
    },
    "observation_projection",
  );
  check(
    "missing q2ab prefill telemetry is unknown, not zero",
    evaluateGates(noPrefillTelemetry, ATTESTED).gates
      .filter((gate) => gate.id === 5 || gate.id === 6)
      .map((gate) => gate.status)
      .join(","),
    "UNKNOWN,UNKNOWN",
  );
  const fullyMeasuredRows = [0, 1, 2].flatMap((index) =>
    q2ab.results.map((row) => ({
      ...row,
      repetition: index + 1,
      modelTimeMs: row.variant === "baseline" ? 280_000 : 270_000,
      postcondition: { status: "passed", detail: "workspace verified" },
    })),
  );
  const fullyMeasuredQ2 = fromQ2abReport(
    {
      results: fullyMeasuredRows,
    },
    "observation_projection",
  );
  check(
    "q2ab postconditions and model clocks can establish gates 4 and 7",
    evaluateGates(fullyMeasuredQ2, ATTESTED).verdict,
    "KEEP",
  );
  // A cooked case is not averaged in: it becomes an anomaly, so gate 4 fails
  // and the campaign has to be repeated under a lower ceiling.
  const cooked = fromQ2abReport(
    {
      results: [
        ...q2ab.results,
        {
          group: "observation_projection",
          variant: "candidate",
          repetition: 2,
          status: "pass",
          thermallyInvalid: true,
          gpuPeakC: 91,
        },
      ],
    },
    "observation_projection",
  );
  check("thermally invalid rejects", evaluateGates(cooked, ATTESTED).verdict, "REJECT");
  // A report with no clock at all cannot pass gate 7 by omission.
  const timeless = fromQ2abReport(
    {
      results: q2ab.results.map((row) => ({ ...row, elapsedMs: 0 })),
    },
    "observation_projection",
  );
  check(
    "no clock is unknown, not pass",
    evaluateGates(timeless, ATTESTED).gates.find((gate) => gate.id === 7).status,
    UNKNOWN,
  );

  // No case rests on a recorded campaign: the historical A/B evidence was
  // removed together with the campaigns it measured, so every case above is a
  // synthetic fixture with its own expected verdict. The gate loses no
  // coverage — it loses corroboration from real data that no longer exists.

  if (failures.length > 0) {
    console.error(`gate selftest FAILED:\n  ${failures.join("\n  ")}`);
    return 1;
  }
  console.log(`gate selftest: ${checked} cases PASS`);
  return 0;
}

// --- CLI -------------------------------------------------------------------

async function main() {
  const args = process.argv.slice(2);
  const valueAfter = (flag, fallback) => {
    const index = args.indexOf(flag);
    return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
  };
  if (args.includes("--selftest")) return selftest();

  const q2abPath = valueAfter("--q2ab");
  const reportPath = valueAfter("--report") ?? q2abPath;
  if (!reportPath) {
    console.error(
      "usage: node test/q2-ab/gate.mjs --report <ab-report.json> [--cpu-gates-passed <note>]\n" +
        "       [--discordant-reviewed] [--discordant-repeated] [--evidence-reviewed <note>]\n" +
        "       [--thermal <note>] [--json <out>]\n" +
        "       [--cache-tolerance <n>] [--time-tolerance <n>] [--minimum-runs-per-arm <n>]\n" +
        "       node test/q2-ab/gate.mjs --q2ab <run.mjs report.json> --group <name> [...]\n" +
        "       node test/q2-ab/gate.mjs --selftest",
    );
    return 2;
  }
  let report;
  try {
    report = JSON.parse(await readFile(path.resolve(reportPath), "utf8"));
  } catch (error) {
    console.error(`cannot read ${reportPath}: ${String(error)}`);
    return 2;
  }
  if (q2abPath) {
    const group = valueAfter("--group");
    if (!group) {
      console.error("--q2ab needs --group <name>: one report can hold several groups");
      return 2;
    }
    try {
      report = fromQ2abReport(report, group);
    } catch (error) {
      console.error(String(error));
      return 2;
    }
  }
  const attestations = {
    cpuGatesPassed: args.includes("--cpu-gates-passed")
      ? valueAfter("--cpu-gates-passed", "attested on the command line")
      : undefined,
    discordantReviewed: args.includes("--discordant-reviewed"),
    discordantRepeated: args.includes("--discordant-repeated"),
    evidenceReviewed: valueAfter("--evidence-reviewed"),
    thermal: valueAfter("--thermal"),
  };
  let result;
  try {
    result = evaluateGates(report, attestations, {
      cacheTolerance: Number(valueAfter("--cache-tolerance", DEFAULT_CACHE_TOLERANCE)),
      timeTolerance: Number(valueAfter("--time-tolerance", DEFAULT_TIME_TOLERANCE)),
      minimumRunsPerArm: Number(
        valueAfter("--minimum-runs-per-arm", DEFAULT_MINIMUM_RUNS_PER_ARM),
      ),
    });
  } catch (error) {
    console.error(String(error));
    return 2;
  }
  console.log(renderVerdict(result));
  const jsonOut = valueAfter("--json");
  if (jsonOut) {
    await writeFile(
      path.resolve(jsonOut),
      `${JSON.stringify({ report: path.resolve(reportPath), ...result }, null, 2)}\n`,
      "utf8",
    );
    console.log(`\nverdict written to ${jsonOut}`);
  }
  return exitCodeFor(result.verdict);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exit(await main());
}
