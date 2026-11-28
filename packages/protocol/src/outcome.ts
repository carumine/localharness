/**
 * Discriminated tool outcome contract.
 *
 * Design rule (see the README's Architecture section): a tool result is never "succeeded" by
 * declaration. `succeeded` requires a `verification` produced by checking the
 * postcondition against the real workspace state. A non-zero exit code or a
 * failed verification always yields `failed` — free-text status fields must
 * never be the source of truth.
 */

export type Path = string;

/** Raw, append-only record of what the execution produced (stdout/stderr/host notes). */
export interface Observation {
  /** ISO-8601 timestamp of when the observation was recorded. */
  timestamp: string;
  message: string;
  /**
   * Where the text came from, and who needs to read it.
   *
   * `stdout`/`stderr` are the process's own bytes. `system` is detail the model
   * needs and a human rarely does — anchors, digests, machine payloads — which
   * a host may hide. `notice` is the host speaking about the call itself: a
   * repair it applied to the request, a warning it raised about the result, a
   * match it had to relax. The model is given all of them; a host that hides a
   * notice removes the only place a human could learn that the host changed
   * what the model asked for, so notices are meant to be displayed.
   */
  source: "stdout" | "stderr" | "system" | "notice";
}

/** Result of checking the declared postcondition against the real state. */
export interface Verification {
  status: "success" | "failure";
  /** Human-readable description of what was checked. */
  details: string;
  /** Optional raw evidence (e.g. stat output, matched content snippet). */
  evidence?: string;
}

/** A workspace mutation the tool claims to have performed. */
export interface PathChange {
  path: Path;
  expectedKind: "file" | "directory";
  operation: "create" | "update" | "move" | "delete";
}

export interface ToolError {
  /** Stable machine-readable code (e.g. "ENOENT", "NOT_UNIQUE", "EXIT_NONZERO"). */
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

/**
 * The one code that means "the user pressed Stop", shared by the adapters that
 * raise it and the orchestrator that reads it. It lives in the protocol
 * because it crosses that boundary: an adapter returning this code gets a
 * `cancelled` outcome, not a `failed` one — the tool did not break, and the
 * model must not be invited to retry a decision the human made.
 */
export const CANCELLED_CODE = "CANCELLED";

/**
 * Did the tool *promise* these paths, or merely *notice* them?
 *
 * `declared` — the tool set out to change exactly these paths and checked the
 * result. `write_file` and `edit_file` work this way, and a failure means the
 * workspace may be half-changed: that is an unverified mutation, and a run must
 * report it as one.
 *
 * `observed` — the tool ran something and reported what changed while it ran.
 * `run_command` diffs a filesystem footprint before and after; it promised
 * nothing about those paths. A non-zero exit means the command failed, not that
 * a mutation is in doubt.
 *
 * The distinction exists because a red test used to report the wrong thing. A
 * BigCodeBench task whose test writes `test.xlsx` and then fails produced
 * `mutation_verification_failed` and exit 15 — which tells a reader "unverified
 * mutation or failed rollback", i.e. suspect the workspace — when the fact was
 * that a test was red. Exit 14, "tool or turn failure", is the truth.
 *
 * Absent means `declared`: every tool that promises a change keeps the stricter
 * treatment without having to say so, which is the safe default for a field
 * that decides how loudly a failure is reported.
 */
export type ChangedPathsOrigin = "declared" | "observed";

export type ToolOutcome =
  | {
      status: "succeeded";
      observations: Observation[];
      changedPaths: PathChange[];
      changedPathsOrigin?: ChangedPathsOrigin;
      verification: Verification;
    }
  | {
      status: "failed" | "cancelled";
      observations: Observation[];
      changedPaths: PathChange[];
      changedPathsOrigin?: ChangedPathsOrigin;
      error: ToolError;
    };
