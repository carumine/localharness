/**
 * Turn-scoped detection of work that repeats without advancing (P3).
 *
 * The census that opened this line of work found the expensive tasks were not
 * the intrinsically large ones: they were failing loops. One Qwen task burned
 * roughly 572k tokens on `bash-release-prune` without finishing, another 233k
 * on `bash-access-log`. Cost tracked the inability to stop, re-plan and avoid
 * redoing work — not difficulty.
 *
 * ## Why every ceiling here is opt-in, and stays that way
 *
 * The obvious guard is a ceiling on failed calls per turn. It was measured
 * against 45 preserved real-task runs before being given a default. The old
 * benchmark aggregate labelled every non-success as a failed call, including
 * `cancelled` siblings and policy denials; this runtime deliberately does not.
 * Replaying the canonical transcript status gives the decision-relevant
 * result:
 *
 * | maxFailedCalls | Passed tasks stopped | Failed tasks cut | Verdict      |
 * |---------------:|---------------------:|-----------------:|--------------|
 * |              8 |                    2 |                2 | REJECT       |
 * |             12 |                    0 |                0 | INCONCLUSIVE |
 * |             16 |                    0 |                0 | INCONCLUSIVE |
 *
 * Eight kills `sql-transfer-procedure` and `python-async-pool`, which both
 * recovered. Twelve and sixteen preserve them but never fire, so they have no
 * measured benefit. On this bench no useful hard threshold separates
 * persistence that works from persistence that does not. The mechanism is
 * therefore armed only by a profile that explicitly wants a hard cap — an
 * unattended or paid run, typically — or by an A/B that first passes the
 * transcript replay in `test/q2-ab/stagnationReplay.mjs`.
 *
 * ## Why counting failures SINCE THE LAST MUTATION separates them
 *
 * The total is the wrong quantity. It charges a turn for failures it already
 * recovered from, so the two tasks above — which failed nine and ten times
 * while landing six and nine verified mutations — look identical to a runaway.
 * Counting only the debt standing since the work last moved tells them apart.
 * Replaying the same 45 preserved turns from three benchmark campaigns (a
 * baseline and two A/B arms):
 *
 * | maxFailedCallsSinceMutation | Passed stopped | Safe cuts | Unsafe cuts | Verdict              |
 * |----------------------------:|---------------:|----------:|------------:|----------------------|
 * |                         1–4 |           17–3 |       5–2 |        11–1 | REJECT               |
 * |                           5 |              0 |         2 |           0 | ELIGIBLE_FOR_LIVE_AB |
 * |                         6–9 |              0 |         1 |           0 | ELIGIBLE, single-run |
 * |                        10–16 |              0 |         0 |           0 | INCONCLUSIVE         |
 *
 * The deciding number is the peak debt a PASSED task ever carried: 4, reached
 * by `python-async-pool` and `python-retry-backoff`. Five is the smallest
 * threshold above it, and the only admissible one whose verdict survives
 * dropping any single campaign — 6 through 9 keep their one cutoff in a single
 * campaign and go INCONCLUSIVE without it.
 *
 * A failed call may still leave files behind. Those paths do not clear the
 * debt, but neither ceiling may stop the turn until verified mutations have
 * touched them all. The replay applies the same barrier and rejects any
 * counterfactual cutoff that would discard a later verified mutation.
 *
 * What this does NOT buy, stated because the number invites the opposite
 * reading: `bash-release-prune`, the 572k-token runaway, peaks at a debt of 2
 * across 13 verified mutations. It mutates constantly and never stands still
 * long enough for any debt ceiling to fire. A budget that resets on progress
 * cannot stop work that keeps producing progress; that is the price of not
 * killing the tasks that recover, and it is why this ceiling still has no
 * default.
 *
 * ## What is NOT here, because it already exists
 *
 * - Consecutive failures, identical calls and tool depth belong to LoopBudget.
 *   This module counts what that one cannot see: TOTAL failures across
 *   interleaved successes, and generations that produced nothing new.
 * - "Do not force a finalization that declares success without verification"
 *   is not a counter at all: the warning gate refuses to record a defective
 *   change as completed, and a tool outcome is `succeeded` only when its
 *   postcondition verified. Nothing here may weaken that.
 */

import type { ToolOutcome } from "@localharness/protocol";
import { ConfigError } from "../config/primitives.js";

/** Ceilings for one human turn. An absent field disables that ceiling. */
export interface StagnationLimits {
  /**
   * Total failed tool calls in one turn, counted across successes rather than
   * consecutively — the shape LoopBudget's failure breaker cannot see, and the
   * one the 572k-token task actually had.
   */
  maxFailedCalls?: number;
  /**
   * Failed tool calls since the last VERIFIED workspace mutation, reset by
   * that mutation rather than only by the turn boundary.
   *
   * The total ceiling above charges a turn for every failure it ever made, so
   * a long task that repeatedly fails, repairs and advances keeps paying for
   * debt it already cleared. This one charges only the debt standing since the
   * work last demonstrably moved, which is the difference between a turn that
   * is stuck and one that is merely long. A success is not a payment: only a
   * mutation the runtime verified is (see `recordCall`).
   */
  maxFailedCallsSinceMutation?: number;
  /**
   * Consecutive generations that produced neither a verified workspace change
   * nor a single successful call the turn had not already made at the current
   * workspace revision.
   */
  maxSterileGenerations?: number;
}

export interface StagnationViolation {
  reason: "budget_stagnation";
  detail: string;
}

/**
 * Count progress, not effort.
 *
 * Identity is the canonical (tool, arguments) rendering the duplicate collapse
 * already uses, scoped by workspace revision: after a verified mutation the
 * same call is legitimately new information, which is why re-reading a file
 * that was just patched is not stagnation while re-reading an untouched one
 * twice is.
 */
export class StagnationBudget {
  private failedCalls = 0;
  private failedCallsSinceMutation = 0;
  /** Paths changed by failed calls and not yet touched by a verified mutation. */
  private readonly unreconciledFailedChangePaths = new Set<string>();
  private sterileGenerations = 0;
  private revision = 0;
  private readonly seen = new Set<string>();
  private productiveGeneration = false;

  constructor(private readonly limits: StagnationLimits | undefined) {
    if (limits === undefined) return;
    const entries = Object.entries(limits) as Array<
      [keyof StagnationLimits, number | undefined]
    >;
    if (entries.every(([, value]) => value === undefined)) {
      throw new ConfigError(
        "agent.stagnation must set maxFailedCalls, " +
          "maxFailedCallsSinceMutation or maxSterileGenerations",
      );
    }
    for (const [name, value] of entries) {
      if (
        value !== undefined &&
        (!Number.isInteger(value) || value < 1)
      ) {
        throw new ConfigError(`agent.stagnation.${name} must be an integer >= 1`);
      }
    }
  }

  /**
   * Record one finished call. Returns a violation as soon as a ceiling is
   * crossed, so the turn stops on the call that crossed it rather than at the
   * end of a batch that keeps spending.
   */
  recordCall(
    identity: string,
    status: ToolOutcome["status"],
    mutated: boolean,
    changedPaths: readonly string[] = [],
  ): StagnationViolation | null {
    const key = `${this.revision}\u0000${identity}`;
    const firstTime = !this.seen.has(key);
    this.seen.add(key);
    // Only a call that BOTH succeeded and asked something new counts as
    // progress. A repeat that succeeds returns knowledge the turn already had.
    if (status === "succeeded" && firstTime) this.productiveGeneration = true;
    if (status === "failed") {
      // A failed process may still have changed the workspace. Stopping on
      // that same call could strand generated or half-written artifacts. Do
      // not treat those changes as progress, but remember that a stagnation
      // stop is unsafe until a verified mutation touches every affected path.
      for (const path of changedPaths) this.unreconciledFailedChangePaths.add(path);
    }
    if (mutated) {
      this.productiveGeneration = true;
      for (const path of changedPaths) this.unreconciledFailedChangePaths.delete(path);
      // A changed workspace makes every previous answer potentially stale, so
      // identities restart rather than being carried across the change.
      this.revision += 1;
      // The only event that clears standing failure debt. `mutated` arrives
      // from TurnProgressTracker.record, so "verified mutation" here is the
      // SAME fact the rest of the turn acts on. A successful read, a passing
      // command or a build that touched nothing pays none of it down, because
      // none of them is evidence that the work advanced.
      this.failedCallsSinceMutation = 0;
    }
    // A cancellation (policy denial, user stop, undispatched sibling) is not a
    // failed execution. It can make the generation sterile, but must not spend
    // a ceiling explicitly named maxFailedCalls.
    if (status === "failed") {
      this.failedCalls += 1;
      this.failedCallsSinceMutation += 1;
    }
    // A ceiling may already have been crossed, but it is safer to keep the
    // turn alive than to terminate while failed side effects remain. A later
    // verified cleanup either clears the debt ceiling (since-mutation) or lets
    // the total ceiling stop immediately after the workspace is reconciled.
    if (this.unreconciledFailedChangePaths.size > 0) return null;
    // Whichever ceiling is reached first ends the turn. The total is examined
    // first only to settle the tie the two counters produce when both are
    // armed at the same value and no mutation has happened yet: the debt
    // counter can never exceed the total, so any other ordering would let the
    // newer, finer ceiling rename a stop the older one had equally earned.
    const totalLimit = this.limits?.maxFailedCalls ?? 0;
    if (totalLimit > 0 && this.failedCalls >= totalLimit) {
      return {
        reason: "budget_stagnation",
        detail: `${this.failedCalls} failed tool calls in this turn (maxFailedCalls=${totalLimit})`,
      };
    }
    const sinceMutationLimit = this.limits?.maxFailedCallsSinceMutation ?? 0;
    if (
      sinceMutationLimit > 0 &&
      this.failedCallsSinceMutation >= sinceMutationLimit
    ) {
      return {
        reason: "budget_stagnation",
        detail:
          `${this.failedCallsSinceMutation} failed tool calls since the last verified mutation ` +
          `(maxFailedCallsSinceMutation=${sinceMutationLimit})`,
      };
    }
    return null;
  }

  /**
   * Close one generation whose batch ran to completion. Recovery paths do not
   * call this: a continuation is already bounded by its own allowance, and
   * counting it here would spend two budgets for one event.
   */
  endGeneration(): StagnationViolation | null {
    const productive = this.productiveGeneration;
    this.productiveGeneration = false;
    if (productive) {
      this.sterileGenerations = 0;
      return null;
    }
    this.sterileGenerations += 1;
    const limit = this.limits?.maxSterileGenerations ?? 0;
    if (limit > 0 && this.sterileGenerations >= limit) {
      return {
        reason: "budget_stagnation",
        detail:
          `${this.sterileGenerations} consecutive generations produced no workspace change ` +
          `and no new observation (maxSterileGenerations=${limit})`,
      };
    }
    return null;
  }
}
