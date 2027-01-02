/**
 * Restart budget shared by the MCP and LSP server supervisors. A crashed
 * server may be relaunched a bounded number of times per session: attempt n
 * is admitted no sooner than backoffMs[n] after the death that made it
 * necessary. The first window is 0 so a one-off crash recovers transparently
 * on the next use; a server that keeps dying costs progressively more and
 * finally stays down for the session.
 */

/** Default ladder: immediate, then 5s, then 25s; after that the budget ends. */
export const DEFAULT_RESTART_BACKOFF_MS: readonly number[] = [0, 5_000, 25_000];

/** Lifecycle notification a host can surface as a banner. */
export interface ServerLifecycleEvent {
  server: string;
  kind: "died" | "restarted" | "gave_up" | "failed";
  detail: string;
}

export type RestartVerdict =
  | { verdict: "go" }
  | { verdict: "wait"; remainingMs: number }
  | { verdict: "exhausted" };

export class RestartGate {
  private strikes = 0;
  private diedAt: number | undefined;

  constructor(
    private readonly backoffMs: readonly number[] = DEFAULT_RESTART_BACKOFF_MS,
  ) {}

  /** Record a death; while already down the original timestamp is kept. */
  noteDeath(): void {
    this.diedAt ??= Date.now();
  }

  /** A relaunch attempt failed: the cooldown restarts from now. */
  noteFailedAttempt(): void {
    this.diedAt = Date.now();
  }

  /** A relaunch succeeded; consumed strikes remain spent for the session. */
  noteAlive(): void {
    this.diedAt = undefined;
  }

  /** May a relaunch start now? */
  admit(): RestartVerdict {
    if (this.strikes >= this.backoffMs.length) return { verdict: "exhausted" };
    const elapsed = Date.now() - (this.diedAt ?? 0);
    const remaining = this.backoffMs[this.strikes]! - elapsed;
    return remaining > 0
      ? { verdict: "wait", remainingMs: remaining }
      : { verdict: "go" };
  }

  /** Consume one attempt; call exactly when a relaunch actually starts. */
  consume(): void {
    this.strikes += 1;
  }

  /** 1-based ordinal of the attempt that consume() just paid for. */
  get attempt(): number {
    return this.strikes;
  }

  /** Total attempts this gate will ever admit. */
  get budget(): number {
    return this.backoffMs.length;
  }
}
