/**
 * Cumulative accounting for an entire chat session.
 *
 * TurnCost watches a single turn: how much prompt space it eats, whether it
 * has passed anything ever observed to end well. SessionCost sits one level
 * above and accumulates every generation's usage across all turns — prompt
 * tokens, completion tokens, how many turns and generations happened.
 *
 * This is the only place that knows the session total. The three surfaces
 * (CLI, VS Code, web) share a formatter from @localharness/host that reads
 * SessionCost and produces one string; no surface renders numbers on its own
 * anymore.
 *
 * ## Cumulative spend is not window occupancy
 *
 * `spent` is a bill, not a level. Every generation re-sends the whole prefix,
 * so the same context tokens are counted again at every round-trip: a session
 * of seven generations inside a 32k window reports hundreds of thousands of
 * prompt tokens without the window ever having been more than half full. On a
 * llama.cpp endpoint most of that total was never even prefilled — the server
 * served it from its KV cache and says so in `cachedPromptTokens`.
 *
 * The session line once divided `spent` by n_ctx and labelled the
 * result `ctx`, which is how a half-full window came to be displayed at 376%.
 * `contextTokens` is the other quantity, kept apart on purpose and measured
 * the same way the context guard measures it (turn/context.ts): prompt plus
 * completion of the LAST generation, which is what the window actually holds.
 */

import type { GenerationMetrics } from "@localharness/protocol";

export interface SessionCostSnapshot {
  /** Cumulative prompt tokens across all turns. */
  spent: number;
  /** Cumulative completion (output) tokens across all turns. */
  outputSpent: number;
  /** spent + outputSpent — the full token bill. */
  totalTokens: number;
  /** Number of human turns that have been run. */
  turnCount: number;
  /** Number of model generations (a turn may contain several). */
  generationCount: number;
  /**
   * Window occupancy implied by the last generation — prompt + completion,
   * the same sum the context guard stops on. Absent until one generation has
   * reported usage; absent is not zero, and it must never be replaced by the
   * cumulative `spent`.
   */
  contextTokens?: number;
  /**
   * Cumulative prompt tokens the server reused from its KV cache, and the
   * ones it actually prefilled. These are the two halves of `spent` on an
   * endpoint that reports them; both absent on one that does not.
   */
  cachedPrompt?: number;
  processedPrompt?: number;
}

/**
 * Running total of what the provider has charged the session so far.
 *
 * Only prompt tokens are tracked by TurnCost; this class adds completion
 * tokens, turn count and generation count — the numbers that matter for a
 * session-level view.
 */
export class SessionCost {
  private promptTokens = 0;
  private completionTokens = 0;
  private _turnCount = 0;
  private _generationCount = 0;
  private lastContextTokens: number | undefined;
  private cachedPromptTokens: number | undefined;
  private processedPromptTokens: number | undefined;

  /**
   * Fold in one generation's usage. Missing numbers cost nothing — the
   * provider may omit fields for prefill-only events.
   */
  add(metrics: GenerationMetrics | undefined): void {
    if (!metrics) return;
    // One rule for every field below: a reported zero is a measurement, only
    // absence is silence. The threshold used to be `> 0` for these two, which
    // put the occupancy line half a token out of step with the context guard —
    // contextUsage (turn/context.ts) stops on `promptTokens === undefined` and
    // takes a reported 0 at face value. The two read the same numbers and must
    // read them the same way, or the comment below this class is not true.
    const pt = metrics.promptTokens;
    const countedPrompt = typeof pt === "number" && Number.isFinite(pt) && pt >= 0;
    if (countedPrompt) {
      this.promptTokens += pt;
    }
    const ct = metrics.completionTokens;
    const countedCompletion = typeof ct === "number" && Number.isFinite(ct) && ct >= 0;
    if (countedCompletion) {
      this.completionTokens += ct;
    }

    // Occupancy is a level, so it is REPLACED, never accumulated. A
    // generation that reported no prompt tokens leaves the last known level
    // standing rather than resetting it to a number nobody measured.
    if (countedPrompt) {
      this.lastContextTokens = pt + (countedCompletion ? ct : 0);
    }

    // The same rule, stated where it was already being followed: zero reuse is
    // a real answer ("this generation reused nothing").
    const cached = metrics.cachedPromptTokens;
    if (typeof cached === "number" && Number.isFinite(cached) && cached >= 0) {
      this.cachedPromptTokens = (this.cachedPromptTokens ?? 0) + cached;
    }
    const processed = metrics.processedPromptTokens;
    if (typeof processed === "number" && Number.isFinite(processed) && processed >= 0) {
      this.processedPromptTokens = (this.processedPromptTokens ?? 0) + processed;
    }
  }

  /** Bump the turn counter — call once per human turn. */
  beginTurn(): void {
    this._turnCount += 1;
  }

  /** Bump the generation counter — call once per model round-trip. */
  bumpGeneration(): void {
    this._generationCount += 1;
  }

  get spent(): number {
    return this.promptTokens;
  }

  get outputSpent(): number {
    return this.completionTokens;
  }

  get totalTokens(): number {
    return this.promptTokens + this.completionTokens;
  }

  get turnCount(): number {
    return this._turnCount;
  }

  get generationCount(): number {
    return this._generationCount;
  }

  /** Window occupancy after the last generation, or undefined if unmeasured. */
  get contextTokens(): number | undefined {
    return this.lastContextTokens;
  }

  /** Readable snapshot — used by tests and by the host formatter. */
  snapshot(): SessionCostSnapshot {
    return {
      spent: this.promptTokens,
      outputSpent: this.completionTokens,
      totalTokens: this.promptTokens + this.completionTokens,
      turnCount: this._turnCount,
      generationCount: this._generationCount,
      ...(this.lastContextTokens !== undefined
        ? { contextTokens: this.lastContextTokens }
        : {}),
      ...(this.cachedPromptTokens !== undefined
        ? { cachedPrompt: this.cachedPromptTokens }
        : {}),
      ...(this.processedPromptTokens !== undefined
        ? { processedPrompt: this.processedPromptTokens }
        : {}),
    };
  }
}
