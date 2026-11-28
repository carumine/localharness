#!/usr/bin/env node
/**
 * Counterfactual replay for the stagnation ceilings over preserved real-task
 * benchmark runs.
 *
 * A ceiling here is passive: it does not enter the provider prompt and cannot
 * change a trajectory before it fires. Replaying transcript outcomes is thus
 * exact up to the threshold call and is the cheapest safe admission gate for
 * a live GPU A/B. Only status=failed counts, matching StagnationBudget;
 * cancelled policy/sibling calls are deliberately separate.
 *
 * Two modes, selected with --mode:
 *
 * - `total` (default) replays `maxFailedCalls`: every failure the turn ever
 *   made, which is what the archived campaigns were scored against.
 * - `since-mutation` replays `maxFailedCallsSinceMutation`: only the failures
 *   standing since the last VERIFIED mutation. The reset condition is not a
 *   heuristic invented here. It is recomputed from the same two facts
 *   TurnProgressTracker.record uses, `outcome.status === "succeeded"` and a
 *   non-empty `outcome.changedPaths` with the .tsbuildinfo build side effect
 *   of run_command excluded. A transcript that cannot supply the tool name for
 *   a finished call cannot supply that decision either, so the task is marked
 *   unresolved and any cutoff on it is downgraded to uncertain, never guessed.
 *   Failed calls that changed meaningful paths also mirror the runtime safety
 *   barrier: no ceiling may stop until verified mutations reconcile those
 *   paths. A cutoff that would discard later verified progress is unsafe and
 *   rejects the threshold even when the final task status was failed.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);

function valuesAfter(flag) {
  const values = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag && args[index + 1]) values.push(args[index + 1]);
  }
  return values;
}

function valueAfter(flag, fallback) {
  const index = args.indexOf(flag);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
}

export function parseThresholds(raw = "8,12,16") {
  const thresholds = String(raw)
    .split(",")
    .map((value) => Number(value.trim()))
    .filter((value) => Number.isFinite(value));
  if (
    thresholds.length === 0 ||
    thresholds.some((value) => !Number.isInteger(value) || value < 1) ||
    new Set(thresholds).size !== thresholds.length
  ) {
    throw new Error("--thresholds needs unique positive integers, for example 8,12,16");
  }
  return thresholds.sort((left, right) => left - right);
}

export const MODES = ["total", "since-mutation"];

export function parseMode(raw = "total") {
  if (!MODES.includes(raw)) {
    throw new Error(`--mode must be one of ${MODES.join(", ")}`);
  }
  return raw;
}

/**
 * Tool name per callId, from the proposal that opened each call.
 *
 * A finished call whose name cannot be resolved is left absent rather than
 * defaulted: the run_command exclusion below depends on the name, and a wrong
 * guess would silently invent or destroy a mutation.
 */
function toolNamesByCallId(events) {
  const names = new Map();
  for (const event of events) {
    if (event.type === "tool_call_proposed" && event.request?.callId) {
      names.set(event.request.callId, event.request.name);
    }
  }
  return names;
}

/**
 * Recompute the runtime's `mutated` for one finished call.
 *
 * Mirrors TurnProgressTracker.record exactly, including the rule that a FAILED
 * call reporting changed paths is not a mutation (a half-applied patch is
 * evidence of damage, not of progress) and that a run_command touching only
 * TypeScript incremental metadata changed nothing that matters.
 *
 * Returns `undefined` when the tool name is unknown and the answer would
 * depend on it.
 */
export function meaningfulChangedPaths(event, toolName) {
  const changedPaths = event.outcome?.changedPaths ?? [];
  if (changedPaths.length === 0) return [];
  if (toolName === undefined) return undefined;
  return changedPaths
    .filter((entry) =>
      toolName === "run_command" ? !String(entry.path).endsWith(".tsbuildinfo") : true,
    )
    .map((entry) => String(entry.path));
}

export function mutationFromFinishedEvent(event, toolName) {
  const changedPaths = meaningfulChangedPaths(event, toolName);
  if (changedPaths === undefined) return undefined;
  return event.outcome?.status === "succeeded" && changedPaths.length > 0;
}

/**
 * Replay `maxFailedCallsSinceMutation` over one task.
 *
 * Events are walked in transcript order so a mutation clears only the debt
 * that preceded it. `maxDebt` is threshold-independent and is the number the
 * selection actually turns on: a threshold is safe for a task exactly when it
 * exceeds that task's peak debt.
 */
export function analyzeTaskEventsSinceMutation(events, result, threshold) {
  const ordered = [...events].sort((left, right) => (left.seq ?? 0) - (right.seq ?? 0));
  const names = toolNamesByCallId(ordered);
  const finished = ordered.filter((event) => event.type === "tool_call_finished");
  const failed = finished.filter((event) => event.outcome?.status === "failed");
  const cancelled = finished.filter((event) => event.outcome?.status === "cancelled");

  let debt = 0;
  let maxDebt = 0;
  let mutations = 0;
  let unresolvedToolNames = 0;
  const unreconciledFailedChangePaths = new Set();
  let thresholdEvent;
  let debtAtThreshold;
  for (const event of finished) {
    const changedPaths = meaningfulChangedPaths(event, names.get(event.callId));
    const mutated =
      changedPaths === undefined
        ? undefined
        : event.outcome?.status === "succeeded" && changedPaths.length > 0;
    if (changedPaths === undefined) {
      // Unknown, never zero and never "no mutation": the task is flagged and
      // any cutoff on it is demoted below.
      unresolvedToolNames += 1;
    } else {
      if (event.outcome?.status === "failed") {
        for (const path of changedPaths) unreconciledFailedChangePaths.add(path);
      }
      if (mutated) {
        for (const path of changedPaths) unreconciledFailedChangePaths.delete(path);
      }
    }
    if (mutated) {
      mutations += 1;
      debt = 0;
    }
    if (event.outcome?.status !== "failed") continue;
    debt += 1;
    if (debt > maxDebt) maxDebt = debt;
    if (
      thresholdEvent === undefined &&
      debt >= threshold &&
      unreconciledFailedChangePaths.size === 0
    ) {
      thresholdEvent = event;
      debtAtThreshold = debt;
    }
  }

  const laterFinished = thresholdEvent
    ? finished.filter((event) => event.seq > thresholdEvent.seq)
    : [];
  const laterGenerations = thresholdEvent
    ? ordered.filter(
        (event) => event.type === "generation_metrics" && event.seq > thresholdEvent.seq,
      )
    : [];
  const laterMutations = thresholdEvent
    ? laterFinished.filter(
        (event) => mutationFromFinishedEvent(event, names.get(event.callId)) === true,
      ).length
    : 0;
  const status = result.status;
  const fires = Boolean(thresholdEvent);
  const trustworthy = unresolvedToolNames === 0;
  const classification = !fires
    ? "unaffected"
    : !trustworthy
      ? "uncertain_cutoff"
      : status === "passed"
        ? "false_positive"
        : status === "failed"
          ? laterMutations > 0
            ? "unsafe_cutoff"
            : "failed_cutoff"
          : "uncertain_cutoff";
  const sumGenerationMetric = (name) => {
    const values = laterGenerations.map((event) => Number(event.metrics?.[name]));
    return values.every(Number.isFinite)
      ? values.reduce((sum, value) => sum + value, 0)
      : undefined;
  };
  const reportedFailedCalls = Number(result.metrics?.failedToolCalls);
  return {
    taskId: result.taskId,
    status,
    stopReason: result.stopReason,
    mode: "since-mutation",
    threshold,
    classification,
    actualFailedCalls: failed.length,
    cancelledCalls: cancelled.length,
    verifiedMutations: mutations,
    maxDebt,
    finalDebt: debt,
    debtAtThreshold,
    unresolvedToolNames,
    unreconciledFailedChangePaths: unreconciledFailedChangePaths.size,
    reportedFailedCalls: Number.isFinite(reportedFailedCalls) ? reportedFailedCalls : undefined,
    reportedMinusActual: Number.isFinite(reportedFailedCalls)
      ? reportedFailedCalls - failed.length
      : undefined,
    potentialLaterToolCalls: laterFinished.length,
    potentialLaterGenerations: laterGenerations.length,
    // A cutoff that discards verified mutations is not a saving; the selection
    // must be able to see that it happened.
    potentialLaterMutations: laterMutations,
    potentialLaterPromptTokens: sumGenerationMetric("promptTokens"),
    potentialLaterProcessedPromptTokens: sumGenerationMetric("processedPromptTokens"),
    potentialLaterCompletionTokens: sumGenerationMetric("completionTokens"),
    potentialLaterModelTimeMs: sumGenerationMetric("modelTimeMs"),
  };
}

export function analyzeTaskEvents(events, result, threshold) {
  const ordered = [...events].sort((left, right) => (left.seq ?? 0) - (right.seq ?? 0));
  const names = toolNamesByCallId(ordered);
  const finished = ordered.filter((event) => event.type === "tool_call_finished");
  const failed = finished.filter((event) => event.outcome?.status === "failed");
  const cancelled = finished.filter((event) => event.outcome?.status === "cancelled");
  const unreconciledFailedChangePaths = new Set();
  let unresolvedToolNames = 0;
  let failuresSeen = 0;
  let thresholdEvent;
  for (const event of finished) {
    const changedPaths = meaningfulChangedPaths(event, names.get(event.callId));
    if (changedPaths === undefined) {
      unresolvedToolNames += 1;
    } else {
      if (event.outcome?.status === "failed") {
        for (const path of changedPaths) unreconciledFailedChangePaths.add(path);
      }
      if (event.outcome?.status === "succeeded" && changedPaths.length > 0) {
        for (const path of changedPaths) unreconciledFailedChangePaths.delete(path);
      }
    }
    if (event.outcome?.status === "failed") failuresSeen += 1;
    if (
      thresholdEvent === undefined &&
      failuresSeen >= threshold &&
      unreconciledFailedChangePaths.size === 0
    ) {
      thresholdEvent = event;
    }
  }
  const laterFinished = thresholdEvent
    ? finished.filter((event) => event.seq > thresholdEvent.seq)
    : [];
  const laterGenerations = thresholdEvent
    ? ordered.filter(
        (event) => event.type === "generation_metrics" && event.seq > thresholdEvent.seq,
      )
    : [];
  const laterMutations = thresholdEvent
    ? laterFinished.filter(
        (event) => mutationFromFinishedEvent(event, names.get(event.callId)) === true,
      ).length
    : 0;
  const status = result.status;
  const fires = Boolean(thresholdEvent);
  const trustworthy = unresolvedToolNames === 0;
  const classification = !fires
    ? "unaffected"
    : !trustworthy
      ? "uncertain_cutoff"
      : status === "passed"
        ? "false_positive"
        : status === "failed"
          ? laterMutations > 0
            ? "unsafe_cutoff"
            : "failed_cutoff"
          : "uncertain_cutoff";
  const sumGenerationMetric = (name) => {
    const values = laterGenerations.map((event) => Number(event.metrics?.[name]));
    return values.every(Number.isFinite)
      ? values.reduce((sum, value) => sum + value, 0)
      : undefined;
  };
  const reportedFailedCalls = Number(result.metrics?.failedToolCalls);
  return {
    taskId: result.taskId,
    status,
    stopReason: result.stopReason,
    threshold,
    classification,
    actualFailedCalls: failed.length,
    cancelledCalls: cancelled.length,
    unresolvedToolNames,
    unreconciledFailedChangePaths: unreconciledFailedChangePaths.size,
    reportedFailedCalls: Number.isFinite(reportedFailedCalls)
      ? reportedFailedCalls
      : undefined,
    reportedMinusActual: Number.isFinite(reportedFailedCalls)
      ? reportedFailedCalls - failed.length
      : undefined,
    potentialLaterToolCalls: laterFinished.length,
    potentialLaterGenerations: laterGenerations.length,
    potentialLaterMutations: laterMutations,
    potentialLaterPromptTokens: sumGenerationMetric("promptTokens"),
    potentialLaterProcessedPromptTokens: sumGenerationMetric("processedPromptTokens"),
    potentialLaterCompletionTokens: sumGenerationMetric("completionTokens"),
    potentialLaterModelTimeMs: sumGenerationMetric("modelTimeMs"),
  };
}

/** Fail-closed verdict for one population of classified rows. */
function verdictFor(rows) {
  const falsePositives = rows.filter((row) => row.classification === "false_positive");
  const uncertain = rows.filter((row) => row.classification === "uncertain_cutoff");
  const unsafe = rows.filter((row) => row.classification === "unsafe_cutoff");
  const failedCutoffs = rows.filter((row) => row.classification === "failed_cutoff");
  if (falsePositives.length > 0 || uncertain.length > 0 || unsafe.length > 0) {
    return "REJECT";
  }
  return failedCutoffs.length > 0 ? "ELIGIBLE_FOR_LIVE_AB" : "INCONCLUSIVE";
}

/**
 * Largest debt (or total, in `total` mode) any PASSED task ever carried.
 *
 * This is the number a threshold has to clear to be safe, and reporting it
 * next to the verdict is what keeps the choice from being read off a single
 * campaign: a threshold one above the observed peak is admissible and fragile,
 * a threshold several above it is admissible and has room.
 */
function peakAmongPassed(rows) {
  const peaks = rows
    .filter((row) => row.status === "passed")
    .map((row) => (row.maxDebt === undefined ? row.actualFailedCalls : row.maxDebt));
  return peaks.length === 0 ? undefined : Math.max(...peaks);
}

export function summarizeThreshold(rows, threshold) {
  const arm = rows.filter((row) => row.threshold === threshold);
  const falsePositives = arm.filter((row) => row.classification === "false_positive");
  const failedCutoffs = arm.filter((row) => row.classification === "failed_cutoff");
  const uncertainCutoffs = arm.filter((row) => row.classification === "uncertain_cutoff");
  const unsafeCutoffs = arm.filter((row) => row.classification === "unsafe_cutoff");
  const verdict = verdictFor(arm);
  const runIds = [...new Set(arm.map((row) => row.runId))];
  // Per-campaign verdicts, and the verdict each campaign would have produced
  // had it been the only one measured. A threshold whose admission depends on
  // one campaign is visible here as a disagreement between the two columns.
  const perRun = runIds.map((runId) => {
    const own = arm.filter((row) => row.runId === runId);
    const others = arm.filter((row) => row.runId !== runId);
    return {
      runId,
      tasks: own.length,
      verdict: verdictFor(own),
      verdictWithoutThisRun: others.length === 0 ? undefined : verdictFor(others),
      falsePositives: own
        .filter((row) => row.classification === "false_positive")
        .map((row) => row.taskId),
      failedCutoffs: own
        .filter((row) => row.classification === "failed_cutoff")
        .map((row) => row.taskId),
      uncertainCutoffs: own
        .filter((row) => row.classification === "uncertain_cutoff")
        .map((row) => row.taskId),
      unsafeCutoffs: own
        .filter((row) => row.classification === "unsafe_cutoff")
        .map((row) => row.taskId),
      peakAmongPassed: peakAmongPassed(own),
    };
  });
  const peakPassed = peakAmongPassed(arm);
  const leaveOneRunOut = perRun.every(
    (run) => run.verdictWithoutThisRun === undefined || run.verdictWithoutThisRun === verdict,
  );
  const sumKnown = (name) => {
    const values = failedCutoffs.map((row) => row[name]);
    return values.every(Number.isFinite)
      ? values.reduce((sum, value) => sum + value, 0)
      : undefined;
  };
  return {
    threshold,
    mode: arm[0]?.mode ?? "total",
    verdict,
    tasks: arm.length,
    runs: runIds,
    perRun,
    // True when no single campaign is load-bearing for this verdict.
    leaveOneRunOutStable: leaveOneRunOut,
    // Distance between the threshold and the worst debt a passed task survived.
    peakAmongPassed: peakPassed,
    safetyMargin: peakPassed === undefined ? undefined : threshold - peakPassed,
    discardedVerifiedMutations: unsafeCutoffs.reduce(
      (sum, row) => sum + (row.potentialLaterMutations ?? 0),
      0,
    ),
    falsePositives: falsePositives.map((row) => `${row.runId}/${row.taskId}`),
    failedCutoffs: failedCutoffs.map((row) => `${row.runId}/${row.taskId}`),
    uncertainCutoffs: uncertainCutoffs.map((row) => `${row.runId}/${row.taskId}`),
    unsafeCutoffs: unsafeCutoffs.map((row) => `${row.runId}/${row.taskId}`),
    potentialLaterToolCalls: failedCutoffs.reduce(
      (sum, row) => sum + row.potentialLaterToolCalls,
      0,
    ),
    potentialLaterGenerations: failedCutoffs.reduce(
      (sum, row) => sum + row.potentialLaterGenerations,
      0,
    ),
    potentialLaterPromptTokens: sumKnown("potentialLaterPromptTokens"),
    potentialLaterProcessedPromptTokens: sumKnown("potentialLaterProcessedPromptTokens"),
    potentialLaterCompletionTokens: sumKnown("potentialLaterCompletionTokens"),
    potentialLaterModelTimeMs: sumKnown("potentialLaterModelTimeMs"),
  };
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

async function readJsonLines(file) {
  const text = await readFile(file, "utf8");
  return {
    sha256: sha256(text),
    events: text
      .split(/\r?\n/u)
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
  };
}

export async function replaySummaries(summaryPaths, thresholds, mode = "total") {
  const analyze =
    parseMode(mode) === "since-mutation"
      ? analyzeTaskEventsSinceMutation
      : analyzeTaskEvents;
  const rows = [];
  const sources = [];
  for (const summaryPath of summaryPaths) {
    const absolute = path.resolve(summaryPath);
    const summaryText = await readFile(absolute, "utf8");
    const summary = JSON.parse(summaryText);
    if (!Array.isArray(summary.results) || summary.results.length === 0) {
      throw new Error(`${absolute}: summary has no results`);
    }
    const runRoot = path.dirname(absolute);
    const transcripts = [];
    for (const result of summary.results) {
      const transcript = path.join(runRoot, "tasks", result.taskId, "transcript.jsonl");
      const loadedTranscript = await readJsonLines(transcript);
      transcripts.push({ taskId: result.taskId, sha256: loadedTranscript.sha256 });
      for (const threshold of thresholds) {
        rows.push({
          runId: summary.runId ?? path.basename(runRoot),
          ...analyze(loadedTranscript.events, result, threshold),
        });
      }
    }
    sources.push({
      runId: summary.runId ?? path.basename(runRoot),
      summarySha256: sha256(summaryText),
      catalogFingerprint: summary.catalogFingerprint,
      harness: summary.agentInfo?.harness,
      transcripts,
    });
  }
  return {
    schemaVersion: 2,
    createdAt: new Date().toISOString(),
    mode,
    policy:
      mode === "since-mutation"
        ? "agent.stagnation.maxFailedCallsSinceMutation"
        : "agent.stagnation.maxFailedCalls",
    thresholds,
    runs: [...new Set(rows.map((row) => row.runId))],
    sources,
    summaries: thresholds.map((threshold) => summarizeThreshold(rows, threshold)),
    rows,
  };
}

function selftest() {
  const metric = (seq, promptTokens = 100) => ({
    type: "generation_metrics",
    seq,
    metrics: {
      promptTokens,
      processedPromptTokens: 10,
      completionTokens: 5,
      modelTimeMs: 20,
    },
  });
  const finished = (seq, status) => ({
    type: "tool_call_finished",
    seq,
    callId: `call${seq}`,
    outcome: { status, changedPaths: [] },
  });
  const proposed = (seq, callId, name) => ({
    type: "tool_call_proposed",
    seq,
    request: { callId, name },
  });
  /** A finished call that reports a changed path. */
  const touched = (seq, status, name, filePath = "src/a.ts") => ({
    type: "tool_call_finished",
    seq,
    callId: `call${seq}`,
    outcome: { status, changedPaths: [{ path: filePath }] },
  });
  const withNames = (events) =>
    events.flatMap((event) =>
      event.type === "tool_call_finished" && event.toolName !== undefined
        ? [proposed(event.seq - 0.5, event.callId, event.toolName), event]
        : [event],
    );
  const named = (event, toolName) => ({ ...event, toolName });
  const events = [
    metric(1),
    finished(2, "failed"),
    finished(3, "cancelled"),
    metric(4, 200),
    finished(5, "failed"),
    metric(6, 300),
    finished(7, "succeeded"),
  ];
  const passed = analyzeTaskEvents(
    events,
    { taskId: "pass", status: "passed", metrics: { failedToolCalls: 3 } },
    2,
  );
  const failed = analyzeTaskEvents(
    events,
    { taskId: "fail", status: "failed", metrics: { failedToolCalls: 3 } },
    2,
  );
  const rows = [
    { runId: "r", ...passed },
    { runId: "r", ...failed },
  ];
  const checks = [
    ["cancelled excluded", passed.actualFailedCalls, 2],
    ["metric discrepancy retained", passed.reportedMinusActual, 1],
    ["passed cutoff is false positive", passed.classification, "false_positive"],
    ["failed cutoff is useful", failed.classification, "failed_cutoff"],
    [
      "unscored cutoff blocks admission",
      analyzeTaskEvents(events, { taskId: "skip", status: "skipped" }, 2).classification,
      "uncertain_cutoff",
    ],
    ["later generation counted", failed.potentialLaterGenerations, 1],
    ["false positive rejects", summarizeThreshold(rows, 2).verdict, "REJECT"],
    [
      "no firing is inconclusive",
      summarizeThreshold(
        [{ runId: "r", ...analyzeTaskEvents(events, { taskId: "x", status: "failed" }, 3) }],
        3,
      ).verdict,
      "INCONCLUSIVE",
    ],
    ["threshold parsing", parseThresholds("16,8,12").join(","), "8,12,16"],
  ];

  // --- since-mutation --------------------------------------------------
  // Two failures, a verified patch, two more failures. The total is four; the
  // standing debt never exceeds two, which is the whole point of the policy.
  const cycle = withNames([
    named(finished(1, "failed"), "edit_file"),
    named(finished(2, "failed"), "edit_file"),
    named(touched(3, "succeeded", "edit_file"), "edit_file"),
    named(finished(4, "failed"), "edit_file"),
    named(finished(5, "failed"), "edit_file"),
    metric(6),
  ]);
  const cycleAt3 = analyzeTaskEventsSinceMutation(
    cycle,
    { taskId: "cycle", status: "failed" },
    3,
  );
  const cycleAt2 = analyzeTaskEventsSinceMutation(
    cycle,
    { taskId: "cycle", status: "failed" },
    2,
  );
  const safeFailures = withNames([
    named(finished(1, "failed"), "edit_file"),
    named(finished(2, "failed"), "edit_file"),
    metric(3),
  ]);
  // A patch that FAILED while reporting a changed path must not pay the debt:
  // a half-applied edit is damage, not progress.
  const failedTouch = withNames([
    named(touched(1, "failed", "edit_file"), "edit_file"),
    named(touched(2, "failed", "edit_file"), "edit_file"),
  ]);
  // A build that only refreshed .tsbuildinfo changed nothing that matters.
  const buildOnly = withNames([
    named(finished(1, "failed"), "run_command"),
    named(touched(2, "succeeded", "run_command", "dist/x.tsbuildinfo"), "run_command"),
    named(finished(3, "failed"), "run_command"),
  ]);
  // The same path under any other tool IS a mutation.
  const buildOnlyOtherTool = withNames([
    named(finished(1, "failed"), "edit_file"),
    named(touched(2, "succeeded", "edit_file", "dist/x.tsbuildinfo"), "edit_file"),
    named(finished(3, "failed"), "edit_file"),
  ]);
  // No proposal for the mutating call: the tool name cannot be resolved, so
  // the answer is unknown and the cutoff must not be credited.
  const unresolved = [
    named(finished(1, "failed"), "edit_file"),
    touched(2, "succeeded", undefined),
    named(finished(3, "failed"), "edit_file"),
  ].flatMap((event) =>
    event.toolName === undefined
      ? [event]
      : [proposed(event.seq - 0.5, event.callId, event.toolName), event],
  );
  const unresolvedRow = analyzeTaskEventsSinceMutation(
    unresolved,
    { taskId: "unknown", status: "failed" },
    2,
  );
  checks.push(
    ["debt survives across a mutation only up to it", cycleAt3.classification, "unaffected"],
    ["peak debt is threshold-independent", cycleAt2.maxDebt, 2],
    ["mutation counted once", cycleAt2.verifiedMutations, 1],
    ["total failures still counted", cycleAt2.actualFailedCalls, 4],
    ["later verified progress makes a cutoff unsafe", cycleAt2.classification, "unsafe_cutoff"],
    [
      "discarded verified progress rejects admission",
      summarizeThreshold([{ runId: "r", ...cycleAt2 }], 2).verdict,
      "REJECT",
    ],
    [
      "failed changed paths block an unsafe cutoff",
      analyzeTaskEventsSinceMutation(failedTouch, { taskId: "t", status: "failed" }, 2)
        .classification,
      "unaffected",
    ],
    [
      "tsbuildinfo-only build pays nothing",
      analyzeTaskEventsSinceMutation(buildOnly, { taskId: "b", status: "failed" }, 2)
        .classification,
      "failed_cutoff",
    ],
    [
      "same path under another tool does pay",
      analyzeTaskEventsSinceMutation(buildOnlyOtherTool, { taskId: "o", status: "failed" }, 2)
        .classification,
      "unaffected",
    ],
    [
      "cancelled never enters the debt",
      analyzeTaskEventsSinceMutation(
        withNames([
          named(finished(1, "cancelled"), "edit_file"),
          named(finished(2, "cancelled"), "edit_file"),
          named(finished(3, "failed"), "edit_file"),
        ]),
        { taskId: "c", status: "failed" },
        2,
      ).classification,
      "unaffected",
    ],
    ["unresolved tool name is counted", unresolvedRow.unresolvedToolNames, 1],
    ["unresolved evidence downgrades a cutoff", unresolvedRow.classification, "uncertain_cutoff"],
    [
      "a passed task stopped is still a false positive",
      analyzeTaskEventsSinceMutation(cycle, { taskId: "p", status: "passed" }, 2)
        .classification,
      "false_positive",
    ],
    ["mode parsing", parseMode("since-mutation"), "since-mutation"],
    [
      "unknown mode rejected",
      (() => {
        try {
          parseMode("whatever");
          return "accepted";
        } catch {
          return "rejected";
        }
      })(),
      "rejected",
    ],
  );

  // Leave-one-run-out: a threshold admitted only because one campaign carries
  // it must be visible as unstable rather than quietly averaged in.
  const eligible = { runId: "a", ...analyzeTaskEventsSinceMutation(safeFailures, { taskId: "x", status: "failed" }, 2) };
  const quiet = { runId: "b", ...analyzeTaskEventsSinceMutation(cycle, { taskId: "y", status: "failed" }, 9) };
  const mixed = summarizeThreshold([eligible, { ...quiet, threshold: 2, classification: "unaffected" }], 2);
  checks.push(
    ["per-run breakdown present", mixed.perRun.length, 2],
    ["single-campaign admission is unstable", mixed.leaveOneRunOutStable, false],
    ["safety margin reported", summarizeThreshold([{ runId: "a", ...analyzeTaskEventsSinceMutation(cycle, { taskId: "p", status: "passed" }, 5) }], 5).safetyMargin, 3],
  );
  const failures = checks.filter(([, actual, expected]) => actual !== expected);
  for (const [name, actual, expected] of failures) {
    console.error(`FAIL ${name}: expected ${expected}, got ${actual}`);
  }
  if (failures.length > 0) process.exitCode = 1;
  else console.log(`stagnation replay selftest: ${checks.length} cases PASS`);
}

async function main() {
  if (args.includes("--selftest")) return selftest();
  const summaries = valuesAfter("--summary");
  if (summaries.length === 0) {
    console.error(
      "usage: node test/q2-ab/stagnationReplay.mjs --summary <summary.json> " +
        "[--summary <summary.json>] [--mode total|since-mutation] " +
        "[--thresholds 8,12,16] [--json <out>]",
    );
    return 2;
  }
  const mode = parseMode(valueAfter("--mode", "total"));
  const report = await replaySummaries(
    summaries,
    parseThresholds(valueAfter("--thresholds")),
    mode,
  );
  const knob =
    mode === "since-mutation" ? "maxFailedCallsSinceMutation" : "maxFailedCalls";
  console.log(`policy: agent.stagnation.${knob} | runs: ${report.runs.join(", ")}`);
  for (const row of report.summaries) {
    console.log(
      [
        `${knob}=${row.threshold}: ${row.verdict}`,
        `tasks=${row.tasks}`,
        `false-positive=${row.falsePositives.length}`,
        `failed-cutoff=${row.failedCutoffs.length}`,
        `uncertain-cutoff=${row.uncertainCutoffs.length}`,
        `unsafe-cutoff=${row.unsafeCutoffs.length}`,
        `peak-among-passed=${row.peakAmongPassed ?? "n/a"}`,
        `safety-margin=${row.safetyMargin ?? "n/a"}`,
        `loro-stable=${row.leaveOneRunOutStable}`,
        `discarded-mutations=${row.discardedVerifiedMutations}`,
        `potential-later-generations=${row.potentialLaterGenerations}`,
        `potential-later-model-ms=${Number.isFinite(row.potentialLaterModelTimeMs) ? Math.round(row.potentialLaterModelTimeMs) : "n/a"}`,
      ].join(" | "),
    );
    for (const task of row.falsePositives) console.log(`  FALSE_POSITIVE ${task}`);
    for (const task of row.failedCutoffs) console.log(`  FAILED_CUTOFF ${task}`);
    for (const task of row.uncertainCutoffs) console.log(`  UNCERTAIN_CUTOFF ${task}`);
    for (const task of row.unsafeCutoffs) console.log(`  UNSAFE_CUTOFF ${task}`);
    for (const run of row.perRun) {
      if (run.verdictWithoutThisRun !== undefined && run.verdictWithoutThisRun !== row.verdict) {
        console.log(
          `  LEAVE_ONE_RUN_OUT ${run.runId}: without it the verdict would be ` +
            `${run.verdictWithoutThisRun}`,
        );
      }
    }
  }
  const jsonPath = valueAfter("--json");
  if (jsonPath) {
    const absolute = path.resolve(jsonPath);
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.log(`report: ${absolute}`);
  }
  return report.summaries.some((row) => row.verdict === "REJECT") ? 1 : 0;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().then(
    (code) => {
      if (typeof code === "number") process.exitCode = code;
    },
    (error) => {
      console.error(error instanceof Error ? error.stack : String(error));
      process.exitCode = 2;
    },
  );
}
