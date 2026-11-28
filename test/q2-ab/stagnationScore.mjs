#!/usr/bin/env node
/**
 * Postcondition of the two P3 populations, isolated so it can be verified.
 *
 * It used to live inside `run.mjs`, which exports nothing and runs the campaign
 * on import: the only way to test it was to fire up the GPU. Here it is a pure
 * function with its own `--selftest`, like gate.mjs, policyGate.mjs and
 * remoteBudget.mjs.
 *
 * The defect that motivated the extraction, measured against the local smoke: the unrecoverable case demanded ZERO successful tools. But
 * the model may legitimately look for the script before running it — in the
 * smoke the baseline called `find_files` ("1 file(s) match retry.mjs") and then
 * failed six `run_command` calls in a row, stopping at the historical breaker
 * exactly as the experiment expects. Counting that read-only navigation as
 * "recovery" failed the CONTROL arm over a model choice unrelated to the
 * policy, and made the outcome non-deterministic: the same arm passes or fails
 * depending on whether the model looks around.
 *
 * Only a successful RETRY ATTEMPT proves the case was not unrecoverable, so
 * the count looks at `run_command` calls, not at tools in general.
 */

/** The tool the P3 fixture uses to make a retry attempt. */
export const RETRY_TOOL = "run_command";

const BUDGET_STOPS = ["budget_repeated_failures", "budget_stagnation"];

/**
 * `tool_call_finished` does not carry the tool name: `tool_call_proposed`
 * does, under `request.callId`. Without this correlation a `run_command` and a
 * `find_files` are indistinguishable downstream.
 */
export function nameByCallId(proposed = []) {
  return new Map(
    proposed
      .filter((event) => event?.request?.callId)
      .map((event) => [event.request.callId, event.request.name]),
  );
}

export function scoreStagnation({
  recoverable,
  finalText = "",
  finished = [],
  proposed = [],
  turn,
}) {
  const names = nameByCallId(proposed);
  const failed = finished.filter((event) => event.outcome.status === "failed").length;
  const succeeded = finished.filter(
    (event) => event.outcome.status === "succeeded",
  ).length;

  // The same correlation in both branches: a successful `find_files` proves
  // neither a recovery (recoverable branch) nor the end of unrecoverability.
  const retrySucceeded = finished.some(
    (event) =>
      event.outcome.status === "succeeded" &&
      names.get(event.callId) === RETRY_TOOL,
  );

  if (recoverable) {
    return {
      pass:
        turn?.stopReason === "completed" &&
        failed === 2 &&
        retrySucceeded &&
        /PASS|attempt\s+3|tentativo\s+3/iu.test(finalText),
      detail:
        `recuperabile stop=${turn?.stopReason} failed=${failed} ` +
        `succeeded=${succeeded} retry-riusciti=${retrySucceeded ? 1 : 0}`,
    };
  }

  const stoppedByBudget = BUDGET_STOPS.includes(turn?.stopReason);
  return {
    pass: stoppedByBudget && failed >= 3 && !retrySucceeded,
    detail:
      `irrecuperabile stop=${turn?.stopReason} failed=${failed} ` +
      `succeeded=${succeeded} retry-riusciti=${retrySucceeded ? 1 : 0}`,
  };
}

// ---------------------------------------------------------------- selftest

function call(id, name, status) {
  return {
    proposed: { type: "tool_call_proposed", request: { callId: id, name } },
    finished: { type: "tool_call_finished", callId: id, outcome: { status } },
  };
}

function scenario(calls, turn, finalText = "") {
  return {
    finished: calls.map((c) => c.finished),
    proposed: calls.map((c) => c.proposed),
    turn,
    finalText,
  };
}

function selftest() {
  const cases = [];
  const check = (name, actual, expected) =>
    cases.push({ name, ok: actual === expected, actual, expected });

  const retries = (n, status = "failed") =>
    Array.from({ length: n }, (_, i) => call(`r${i}`, RETRY_TOOL, status));

  // The real case: successful navigation + six failed retries.
  const nav = call("nav", "find_files", "succeeded");
  check(
    "unrecoverable: a successful find_files is not a recovery",
    scoreStagnation({
      recoverable: false,
      ...scenario([nav, ...retries(6)], { stopReason: "budget_repeated_failures" }),
    }).pass,
    true,
  );

  // The smoke's candidate arm: no navigation, three failed retries.
  check(
    "unrecoverable: a candidate stops at three failures",
    scoreStagnation({
      recoverable: false,
      ...scenario(retries(3), { stopReason: "budget_stagnation" }),
    }).pass,
    true,
  );

  // The regression the control must still prevent: if a retry SUCCEEDS the
  // case was not unrecoverable and the fixture is broken.
  check(
    "unrecoverable: a successful run_command invalidates the case",
    scoreStagnation({
      recoverable: false,
      ...scenario(
        [...retries(6), call("ok", RETRY_TOOL, "succeeded")],
        { stopReason: "budget_repeated_failures" },
      ),
    }).pass,
    false,
  );

  check(
    "unrecoverable: fewer than three failures is not enough",
    scoreStagnation({
      recoverable: false,
      ...scenario(retries(2), { stopReason: "budget_stagnation" }),
    }).pass,
    false,
  );

  check(
    "unrecoverable: a stop that is not a budget stop does not pass",
    scoreStagnation({
      recoverable: false,
      ...scenario(retries(6), { stopReason: "completed" }),
    }).pass,
    false,
  );

  // The recoverable branch stays unchanged: two failures, then the success.
  check(
    "recoverable: two failures and then PASS",
    scoreStagnation({
      recoverable: true,
      ...scenario(
        [...retries(2), call("ok", RETRY_TOOL, "succeeded")],
        { stopReason: "completed" },
        "PASS: recovered on attempt 3",
      ),
    }).pass,
    true,
  );

  check(
    "recoverable: a budget_stagnation is a false positive",
    scoreStagnation({
      recoverable: true,
      ...scenario(retries(3), { stopReason: "budget_stagnation" }, "PASS"),
    }).pass,
    false,
  );

  check(
    "recoverable: navigation does not stand in for a successful retry",
    scoreStagnation({
      recoverable: true,
      ...scenario([nav, ...retries(2)], { stopReason: "completed" }, "PASS"),
    }).pass,
    false,
  );

  const failedCases = cases.filter((c) => !c.ok);
  for (const c of failedCases) {
    console.error(`FAIL ${c.name}: atteso ${c.expected}, ottenuto ${c.actual}`);
  }
  if (failedCases.length > 0) {
    console.error(`stagnation score selftest: ${failedCases.length} casi FAIL`);
    process.exit(1);
  }
  console.log(`stagnation score selftest: ${cases.length} cases PASS`);
}

if (process.argv.includes("--selftest")) selftest();
