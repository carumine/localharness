/**
 * How hard a turn may insist, for each recovery path.
 *
 * A turn has several ways to ask the model for another generation instead of
 * closing, and each was a local variable carrying the same hand-written
 * pattern: "if I have not run out, increment and retry". Five copies, with the
 * limits scattered between the host options and a module constant.
 *
 * Here the pattern lives in one place and the limits are read together. The
 * branches stay next to the evidence that triggers them: provider errors and
 * completions in TurnExecution, and tool outcomes, warnings and malformed-call
 * recovery in ToolBatchCoordinator.
 */

/** The recovery paths that consume an allowance. */
export type RecoveryReason =
  | "malformed_tool_call"
  | "degenerate_output"
  | "unresolved_warnings"
  | "pending_tool_notice"
  | "empty_answer"
  | "provider_retry";

export type RecoveryLimits = Partial<Record<RecoveryReason, number>>;

/**
 * Per-turn counters. A missing allowance counts as zero: an unconfigured
 * recovery path never activates, which is the prudent behaviour and the
 * historical one for every `max*` option the host did not pass.
 */
export class RecoveryAllowance {
  private readonly spent = new Map<RecoveryReason, number>();

  constructor(private readonly limits: RecoveryLimits) {}

  /**
   * Charge one attempt. Returns the number of the attempt just taken — the one
   * that ends up in the `turn_continuation` event — or `undefined` when the
   * allowance is exhausted and the caller must close the turn.
   */
  take(reason: RecoveryReason): number | undefined {
    const used = this.spent.get(reason) ?? 0;
    if (used >= (this.limits[reason] ?? 0)) return undefined;
    const attempt = used + 1;
    this.spent.set(reason, attempt);
    return attempt;
  }

  /**
   * Reset one counter. The CONSECUTIVE paths need it: `degenerate_output`
   * counts empty generations in a row, not in total, so a successful iteration
   * must restore the full allowance.
   */
  reset(reason: RecoveryReason): void {
    this.spent.delete(reason);
  }

  /** Attempts already spent, for diagnostics and tests. */
  used(reason: RecoveryReason): number {
    return this.spent.get(reason) ?? 0;
  }
}
