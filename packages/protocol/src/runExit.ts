/**
 * The one place that turns a run outcome into a process exit code.
 *
 * The CLI and the VS Code adapter each used to carry their own copy of this
 * table, and the copies had already drifted: the extension had no `timed_out`
 * branch at all and sent `unresolved_warnings` to 14 while the CLI sent it to
 * 15. A caller that asks for the pair gets a pair that agrees, because the
 * pair is computed here and nowhere else.
 *
 * `runFinished` is the entry point hosts should use — it returns the whole
 * `run_finished` payload, so an adapter cannot pick an outcome and then attach
 * an exit code of its own choosing. `allowedExitCodes` is the inverse the
 * validator uses to reject a transcript whose two halves disagree.
 */

import type { RunOutcome } from "./runEvents.js";

/**
 * Why a `failed` run failed, mapped to the code that says so. The outcome
 * alone is too coarse: a provider that never answered, a tool that returned
 * garbage and a mutation that could not be verified are three different
 * things to whoever reads the exit code from a script.
 */
const FAILURE_EXIT_CODES: Record<string, number> = {
  provider_error: 13,
  context_exhausted: 13,
  mutation_verification_failed: 15,
  mutation_verification_unavailable: 15,
  rollback_failed: 15,
  unresolved_warnings: 15,
};

/** Generic tool/turn failure: a `failed` run with no more specific reason. */
const GENERIC_FAILURE_EXIT_CODE = 14;

const OUTCOME_EXIT_CODES: Record<Exclude<RunOutcome, "failed">, number> = {
  succeeded: 0,
  denied: 10,
  cancelled: 11,
  timed_out: 12,
  aborted: 17,
};

/** The payload of a `run_finished` event, with the exit code already fixed. */
export interface RunFinishedDecision {
  outcome: RunOutcome;
  reason: string;
  exitCode: number;
}

/**
 * The exit code for one finished run. `reason` only matters for `failed`,
 * where it selects between provider/context (13), generic tool or turn
 * failure (14) and unverified mutation, rollback or warning (15).
 */
export function runExitCode(outcome: RunOutcome, reason: string): number {
  if (outcome !== "failed") return OUTCOME_EXIT_CODES[outcome];
  return FAILURE_EXIT_CODES[reason] ?? GENERIC_FAILURE_EXIT_CODE;
}

/**
 * Build a `run_finished` payload. Hosts call this instead of assembling the
 * three fields by hand, which is what let the two copies drift apart.
 */
export function runFinished(outcome: RunOutcome, reason: string): RunFinishedDecision {
  return { outcome, reason, exitCode: runExitCode(outcome, reason) };
}

/**
 * Every exit code an outcome may legitimately carry. A single-valued outcome
 * has exactly one; `failed` has the three failure codes, because the reason
 * string that selects between them is free-form and a validator must not
 * reject a reason it has not been taught.
 */
export function allowedExitCodes(outcome: RunOutcome): readonly number[] {
  if (outcome !== "failed") return [OUTCOME_EXIT_CODES[outcome]];
  return [...new Set([...Object.values(FAILURE_EXIT_CODES), GENERIC_FAILURE_EXIT_CODE])].sort(
    (left, right) => left - right,
  );
}
