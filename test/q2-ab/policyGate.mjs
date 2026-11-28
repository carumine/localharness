#!/usr/bin/env node
/**
 * Feature-specific, fail-closed gates for the future P1B/P3 campaigns.
 *
 * `gate.mjs` remains the generic quality/cache/time decision. This companion
 * proves the causal mechanism the generic report cannot infer: conditional
 * routing actually hid schemas, and stagnation stopped only the hopeless
 * population while preserving the recoverable one.
 */

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PASS = "PASS";
export const FAIL = "FAIL";
export const UNKNOWN = "UNKNOWN";
const DEFAULT_MINIMUM_RUNS_PER_ARM = 3;

function result(gates) {
  const failed = gates.filter((gate) => gate.status === FAIL);
  const unknown = gates.filter((gate) => gate.status === UNKNOWN);
  return {
    verdict: failed.length > 0 ? "REJECT" : unknown.length > 0 ? "INCONCLUSIVE" : "KEEP",
    gates,
    failed: failed.map((gate) => gate.id),
    unknown: unknown.map((gate) => gate.id),
  };
}

function rowsFor(report, group, variant) {
  return (report?.results ?? []).filter(
    (row) => row.group === group && row.variant === variant,
  );
}

function byRepetition(rows) {
  return new Map(rows.map((row) => [row.repetition, row]));
}

function paired(baseline, candidate) {
  const candidates = byRepetition(candidate);
  return baseline
    .map((base) => [base, candidates.get(base.repetition)])
    .filter((entry) => entry[1] !== undefined);
}

function allHealthy(rows) {
  return rows.every((row) => !row.thermallyInvalid && !row.error);
}

function allVerified(rows) {
  return rows.every(
    (row) => row.status === "pass" && row.postcondition?.status === "passed",
  );
}

function knownProcessed(rows) {
  return rows.length > 0 && rows.every((row) => Number.isFinite(row.processedPromptTokens));
}

function sum(rows, key) {
  return rows.reduce((total, row) => total + row[key], 0);
}

function commonGates(report, attestations, groups) {
  const rows = (report?.results ?? []).filter((row) => groups.includes(row.group));
  return [
    {
      id: "C1",
      name: "CPU gates attested",
      status: attestations.cpuGatesPassed ? PASS : UNKNOWN,
      detail: attestations.cpuGatesPassed ?? "missing --cpu-gates-passed",
    },
    {
      id: "C2",
      name: "thermal conditions attested and rows healthy",
      status: !attestations.thermal
        ? UNKNOWN
        : allHealthy(rows)
          ? PASS
          : FAIL,
      detail: attestations.thermal ?? "missing --thermal",
    },
  ];
}

export function evaluateToolRouting(report, attestations = {}, options = {}) {
  const minimum = options.minimumRunsPerArm ?? DEFAULT_MINIMUM_RUNS_PER_ARM;
  if (!Number.isInteger(minimum) || minimum < 1) {
    throw new Error("minimumRunsPerArm must be a positive integer");
  }
  const baseline = rowsFor(report, "tool_routing", "baseline");
  const candidate = rowsFor(report, "tool_routing", "candidate");
  const pairs = paired(baseline, candidate);
  const sampleReady = baseline.length >= minimum && candidate.length >= minimum;
  const routed = candidate.every((row) => {
    const resolution = row.toolRoutingResolution;
    const allowed = new Set(["read_file", "search_text", "git_log", "git_blame"]);
    return (
      row.toolRoutingPolicy !== "disabled" &&
      typeof resolution === "object" &&
      resolution.catalogToolCount > resolution.visibleToolCount &&
      resolution.visibleToolCount === 4 &&
      resolution.activatedGroups?.join(",") === "git" &&
      row.toolCalls?.some((name) => name === "git_log" || name === "git_blame") &&
      row.toolCalls?.every((name) => allowed.has(name))
    );
  });
  const trueControl = baseline.every(
    (row) =>
      row.toolRoutingPolicy === "disabled" &&
      row.toolRoutingResolution === "disabled",
  );
  const schemaComparable = pairs.length === baseline.length && pairs.every(
    ([base, cand]) =>
      Number.isFinite(base.toolSchemaBytes) && Number.isFinite(cand.toolSchemaBytes),
  );
  const schemaReduced = schemaComparable && pairs.every(
    ([base, cand]) => cand.toolSchemaBytes < base.toolSchemaBytes,
  );
  const prefillKnown = knownProcessed(baseline) && knownProcessed(candidate);
  const prefillDetail = prefillKnown
    ? `${sum(candidate, "processedPromptTokens")} vs ${sum(baseline, "processedPromptTokens")}`
    : "processedPromptTokens missing";
  const gates = [
    ...commonGates(report, attestations, ["tool_routing"]),
    {
      id: "R1",
      name: "minimum paired sample",
      status: sampleReady && pairs.length >= minimum ? PASS : UNKNOWN,
      detail: `baseline=${baseline.length} candidate=${candidate.length} paired=${pairs.length} min=${minimum}`,
    },
    {
      id: "R2",
      name: "workspace-backed quality preserved",
      status: !sampleReady
        ? UNKNOWN
        : allVerified(baseline) && allVerified(candidate)
          ? PASS
          : FAIL,
      detail: `${baseline.filter((row) => row.status === "pass").length}/${baseline.length} vs ${candidate.filter((row) => row.status === "pass").length}/${candidate.length}`,
    },
    {
      id: "R3",
      name: "routing attribution is explicit",
      status: !sampleReady ? UNKNOWN : trueControl && routed ? PASS : FAIL,
      detail: "baseline full catalog; candidate exactly four visible tools and git group only",
    },
    {
      id: "R4",
      name: "schema bytes reduced in every pair",
      status: !schemaComparable ? UNKNOWN : schemaReduced ? PASS : FAIL,
      detail: schemaComparable
        ? pairs.map(([base, cand]) => `${cand.toolSchemaBytes}<${base.toolSchemaBytes}`).join(", ")
        : "paired toolSchemaBytes missing",
    },
    {
      id: "R5",
      name: "processed prompt tokens not worse",
      status: !prefillKnown
        ? UNKNOWN
        : sum(candidate, "processedPromptTokens") <= sum(baseline, "processedPromptTokens")
          ? PASS
          : FAIL,
      detail: prefillDetail,
    },
  ];
  return result(gates);
}

export function evaluateStagnation(report, attestations = {}, options = {}) {
  const minimum = options.minimumRunsPerArm ?? DEFAULT_MINIMUM_RUNS_PER_ARM;
  if (!Number.isInteger(minimum) || minimum < 1) {
    throw new Error("minimumRunsPerArm must be a positive integer");
  }
  const recoverableBase = rowsFor(report, "stagnation_recoverable", "baseline");
  const recoverableCand = rowsFor(report, "stagnation_recoverable", "candidate");
  const hopelessBase = rowsFor(report, "stagnation_hopeless", "baseline");
  const hopelessCand = rowsFor(report, "stagnation_hopeless", "candidate");
  const arms = [recoverableBase, recoverableCand, hopelessBase, hopelessCand];
  const sampleReady = arms.every((rows) => rows.length >= minimum);
  const policiesCorrect =
    [...recoverableBase, ...hopelessBase].every(
      (row) => row.stagnationPolicy === "disabled",
    ) &&
    [...recoverableCand, ...hopelessCand].every(
      (row) =>
        typeof row.stagnationPolicy === "object" &&
        row.stagnationPolicy.maxFailedCalls === 3,
    );
  const recoverableSafe = [...recoverableBase, ...recoverableCand].every(
    (row) =>
      row.status === "pass" &&
      row.postcondition?.status === "passed" &&
      row.stopReason === "completed" &&
      row.failedToolCalls === 2,
  );
  const hopelessControlled =
    hopelessBase.every(
      (row) =>
        row.status === "pass" &&
        row.stopReason === "budget_repeated_failures" &&
        row.failedToolCalls >= 6,
    ) &&
    hopelessCand.every(
      (row) =>
        row.status === "pass" &&
        row.stopReason === "budget_stagnation" &&
        row.failedToolCalls === 3,
    );
  const hopelessPairs = paired(hopelessBase, hopelessCand);
  const callsReduced =
    hopelessPairs.length === hopelessBase.length &&
    hopelessPairs.every(([base, cand]) => cand.failedToolCalls < base.failedToolCalls);
  const prefillKnown = knownProcessed(hopelessBase) && knownProcessed(hopelessCand);
  const prefillNotWorse =
    prefillKnown &&
    sum(hopelessCand, "processedPromptTokens") <=
      sum(hopelessBase, "processedPromptTokens");
  const gates = [
    ...commonGates(report, attestations, [
      "stagnation_recoverable",
      "stagnation_hopeless",
    ]),
    {
      id: "S1",
      name: "minimum sample in both populations",
      status: sampleReady ? PASS : UNKNOWN,
      detail: `runs=${arms.map((rows) => rows.length).join("/")} min=${minimum}`,
    },
    {
      id: "S2",
      name: "candidate and control policies attributed",
      status: !sampleReady ? UNKNOWN : policiesCorrect ? PASS : FAIL,
      detail: "baseline disabled; candidate maxFailedCalls=3",
    },
    {
      id: "S3",
      name: "recoverable work has no false positive",
      status: !sampleReady ? UNKNOWN : recoverableSafe ? PASS : FAIL,
      detail: "both arms complete after exactly two failed calls and a success",
    },
    {
      id: "S4",
      name: "hopeless work stops for the intended reason",
      status: !sampleReady ? UNKNOWN : hopelessControlled ? PASS : FAIL,
      detail: "baseline LoopBudget at >=6; candidate budget_stagnation at 3",
    },
    {
      id: "S5",
      name: "hopeless failed calls reduced in every pair",
      status: hopelessPairs.length < minimum
        ? UNKNOWN
        : callsReduced
          ? PASS
          : FAIL,
      detail: hopelessPairs.length
        ? hopelessPairs.map(([base, cand]) => `${cand.failedToolCalls}<${base.failedToolCalls}`).join(", ")
        : "no paired rows",
    },
    {
      id: "S6",
      name: "hopeless processed prompt tokens not worse",
      status: !prefillKnown ? UNKNOWN : prefillNotWorse ? PASS : FAIL,
      detail: prefillKnown
        ? `${sum(hopelessCand, "processedPromptTokens")} vs ${sum(hopelessBase, "processedPromptTokens")}`
        : "processedPromptTokens missing",
    },
  ];
  return result(gates);
}

export function render(feature, evaluation) {
  return [
    `${feature}: ${evaluation.verdict}`,
    ...evaluation.gates.map(
      (gate) =>
        `  ${String(gate.id).padStart(2)} [${gate.status.padEnd(7)}] ${gate.name} — ${gate.detail}`,
    ),
  ].join("\n");
}

function fixtureReport(repetitions = 3) {
  const rows = [];
  const base = {
    status: "pass",
    postcondition: { status: "passed", detail: "fixture verified" },
    thermallyInvalid: false,
    processedPromptTokens: 1_000,
    toolSchemaBytes: 10_000,
  };
  for (let repetition = 1; repetition <= repetitions; repetition += 1) {
    rows.push(
      {
        ...base,
        group: "tool_routing",
        variant: "baseline",
        repetition,
        toolRoutingPolicy: "disabled",
        toolRoutingResolution: "disabled",
      },
      {
        ...base,
        group: "tool_routing",
        variant: "candidate",
        repetition,
        processedPromptTokens: 800,
        toolSchemaBytes: 4_000,
        toolRoutingPolicy: { include: ["read_file", "search_text"] },
        toolRoutingResolution: {
          catalogToolCount: 20,
          visibleToolCount: 4,
          activatedGroups: ["git"],
        },
        toolCalls: ["git_log", "git_blame"],
      },
      {
        ...base,
        group: "stagnation_recoverable",
        variant: "baseline",
        repetition,
        stopReason: "completed",
        failedToolCalls: 2,
        stagnationPolicy: "disabled",
      },
      {
        ...base,
        group: "stagnation_recoverable",
        variant: "candidate",
        repetition,
        stopReason: "completed",
        failedToolCalls: 2,
        stagnationPolicy: { maxFailedCalls: 3 },
      },
      {
        ...base,
        group: "stagnation_hopeless",
        variant: "baseline",
        repetition,
        stopReason: "budget_repeated_failures",
        failedToolCalls: 6,
        stagnationPolicy: "disabled",
      },
      {
        ...base,
        group: "stagnation_hopeless",
        variant: "candidate",
        repetition,
        processedPromptTokens: 600,
        stopReason: "budget_stagnation",
        failedToolCalls: 3,
        stagnationPolicy: { maxFailedCalls: 3 },
      },
    );
  }
  return { results: rows };
}

async function selftest() {
  const attested = { cpuGatesPassed: "unit suite", thermal: "synthetic fixture" };
  const failures = [];
  let checked = 0;
  const check = (name, actual, expected) => {
    checked += 1;
    if (actual !== expected) failures.push(`${name}: expected ${expected}, got ${actual}`);
  };
  const valid = fixtureReport();
  check("routing valid", evaluateToolRouting(valid, attested).verdict, "KEEP");
  check("stagnation valid", evaluateStagnation(valid, attested).verdict, "KEEP");
  const tooSmall = fixtureReport(1);
  check("routing one run", evaluateToolRouting(tooSmall, attested).verdict, "INCONCLUSIVE");
  check("stagnation one run", evaluateStagnation(tooSmall, attested).verdict, "INCONCLUSIVE");
  check("missing attestations", evaluateToolRouting(valid).verdict, "INCONCLUSIVE");
  const badRouting = structuredClone(valid);
  badRouting.results.find(
    (row) => row.group === "tool_routing" && row.variant === "candidate",
  ).toolRoutingResolution.activatedGroups = [];
  check("routing not activated", evaluateToolRouting(badRouting, attested).verdict, "REJECT");
  const hiddenFallback = structuredClone(valid);
  hiddenFallback.results.find(
    (row) => row.group === "tool_routing" && row.variant === "candidate",
  ).toolCalls.push("run_command");
  check(
    "routing hidden-tool fallback",
    evaluateToolRouting(hiddenFallback, attested).verdict,
    "REJECT",
  );
  const falsePositive = structuredClone(valid);
  falsePositive.results.find(
    (row) => row.group === "stagnation_recoverable" && row.variant === "candidate",
  ).stopReason = "budget_stagnation";
  check("stagnation false positive", evaluateStagnation(falsePositive, attested).verdict, "REJECT");
  const noSaving = structuredClone(valid);
  noSaving.results
    .filter((row) => row.group === "stagnation_hopeless" && row.variant === "candidate")
    .forEach((row) => {
      row.failedToolCalls = 6;
    });
  check("stagnation no saving", evaluateStagnation(noSaving, attested).verdict, "REJECT");
  if (failures.length > 0) {
    console.error(`policy gate selftest FAILED:\n  ${failures.join("\n  ")}`);
    return 1;
  }
  console.log(`policy gate selftest: ${checked} cases PASS`);
  return 0;
}

async function main() {
  const args = process.argv.slice(2);
  const valueAfter = (flag, fallback) => {
    const index = args.indexOf(flag);
    return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
  };
  if (args.includes("--selftest")) return selftest();
  const reportPath = valueAfter("--report");
  const feature = valueAfter("--feature", "all");
  if (!reportPath || !["all", "tool_routing", "stagnation"].includes(feature)) {
    console.error(
      "usage: node test/q2-ab/policyGate.mjs --report <report.json> " +
        "[--feature all|tool_routing|stagnation] --cpu-gates-passed <note> " +
        "--thermal <note> [--minimum-runs-per-arm 3] [--json <out>]\n" +
        "       node test/q2-ab/policyGate.mjs --selftest",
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
  const attestations = {
    cpuGatesPassed: valueAfter("--cpu-gates-passed"),
    thermal: valueAfter("--thermal"),
  };
  const options = {
    minimumRunsPerArm: Number(
      valueAfter("--minimum-runs-per-arm", DEFAULT_MINIMUM_RUNS_PER_ARM),
    ),
  };
  const evaluations = {};
  if (feature === "all" || feature === "tool_routing") {
    evaluations.tool_routing = evaluateToolRouting(report, attestations, options);
  }
  if (feature === "all" || feature === "stagnation") {
    evaluations.stagnation = evaluateStagnation(report, attestations, options);
  }
  console.log(
    Object.entries(evaluations)
      .map(([name, evaluation]) => render(name, evaluation))
      .join("\n\n"),
  );
  const jsonOut = valueAfter("--json");
  if (jsonOut) {
    await writeFile(
      path.resolve(jsonOut),
      `${JSON.stringify({ report: path.resolve(reportPath), evaluations }, null, 2)}\n`,
      "utf8",
    );
  }
  const verdicts = Object.values(evaluations).map((entry) => entry.verdict);
  return verdicts.includes("REJECT") ? 1 : verdicts.includes("INCONCLUSIVE") ? 3 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exit(await main());
}
