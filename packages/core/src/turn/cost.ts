/**
 * What the turn has cost so far, which is not the same question as how full the
 * context window is.
 *
 * The context guard next door watches occupancy: it fires when the next
 * generation would overflow n_ctx. That misses the failure this file is for.
 * A model that reads, edits, re-reads and edits again keeps each individual
 * prompt small while the turn as a whole runs away — occupancy stays low
 * precisely because nothing accumulates.
 *
 * Measured on a 12-task benchmark run. The two Bash tasks burned 576k
 * and 522k cumulative prompt tokens at 58% and 84% occupancy: both under the
 * 95% stop ratio, so nothing intervened, and both ran into the harness timeout
 * at fifteen minutes. One of them left eleven regressions behind on its way.
 *
 * A first calibration read those twelve tasks as if they were the population
 * and put the stop at 220k, "above any observed success". Over the full bench —
 * 210 successes and 147 failures — the two distributions overlap heavily and
 * that line was inside the successes:
 *
 *     stop at    successes killed    failures truncated
 *      220k        5 / 210 (2.4%)         48 / 147
 *      300k        2 / 210                25 / 147
 *      500k        0 / 210                 6 / 147
 *
 * The most expensive turn ever observed to succeed cost 480,883 tokens, so no
 * threshold under half a million buys anything without paying in successes.
 *
 * The stop therefore sits at 500k, and what it is for narrows accordingly. Most
 * runaways already have a terminator — a loop on identical calls, an exhausted
 * context, a provider error. Above 500k that stops being true: of the six
 * failures up there, three ended only because the bench cancelled them at its
 * own timeout, which in real use does not exist. That class, and not cost in
 * general, is what this stop catches.
 *
 * The warning stays low, at 150k, because it costs nothing: 20 of the 210
 * successes crossed it and simply carried on. The margin above the record
 * success is only 4% — thin, and honestly so: a legitimate turn can still be
 * cut, and if that starts happening the number moves, not the evidence.
 *
 * The signal is one-way and the defaults respect that: crossing the line means
 * the turn is going badly, staying under it means nothing in particular — one
 * benchmark task failed at 60k. So this stops runaways; it does not predict
 * success, and no part of the loop should read it as approval.
 *
 * DISARMED BY DEFAULT, by operator decision. The measurement
 * above is unchanged and COST_STOP_TOKENS still carries it, but a threshold
 * calibrated on a local 35B bench is not a fact about a remote engine with a
 * different price and a different context window — and the failure mode it
 * caught (a runaway that only the bench timeout ended) is one the operator can
 * see and stop by hand in an interactive session. So the number is now a knob
 * (`agent.turnCost` in the config) instead of a wall: set `stopTokens` to a
 * positive number to re-arm it, and 0 to leave it off. The warning stays on in
 * both cases — it costs nothing and it is the only half of this guard that
 * never cost a success.
 */

import type { GenerationMetrics } from "@localharness/protocol";

/** Cumulative prompt tokens after which the model is told to wrap up. */
export const COST_WARN_TOKENS = 150_000;
/**
 * The measured stop: above the most expensive turn ever observed to succeed
 * (480,883). No longer the default — it is what an operator re-arming the
 * guard should reach for, because it is the only value backed by the bench.
 */
export const COST_STOP_TOKENS = 500_000;
/** `stopTokens` value that means "never end a turn on spend alone". */
export const COST_STOP_DISABLED = 0;

export interface TurnCostLimits {
  warnTokens: number;
  /** Zero (or any non-positive/non-finite value) disables the stop. */
  stopTokens: number;
}

export const DEFAULT_TURN_COST: TurnCostLimits = {
  warnTokens: COST_WARN_TOKENS,
  stopTokens: COST_STOP_DISABLED,
};

/**
 * Running total of what the provider says it has processed for this turn.
 *
 * Only prompt tokens are counted. Completion tokens are bounded per generation
 * and are not where a runaway shows up: the pathology is re-sending an ever
 * longer conversation, not writing more.
 */
export class TurnCost {
  private prompt = 0;
  private readonly limits: TurnCostLimits;

  constructor(limits: TurnCostLimits = DEFAULT_TURN_COST) {
    this.limits = limits;
  }

  /** Fold in one generation's usage; missing numbers cost nothing. */
  add(metrics: GenerationMetrics | undefined): void {
    const tokens = metrics?.promptTokens;
    if (typeof tokens === "number" && Number.isFinite(tokens) && tokens > 0) {
      this.prompt += tokens;
    }
  }

  get spent(): number {
    return this.prompt;
  }

  /** Whether spend alone may end a turn under the configured limits. */
  private get stopArmed(): boolean {
    const stop = this.limits.stopTokens;
    return Number.isFinite(stop) && stop > 0;
  }

  /**
   * "warn" once the turn is expensive enough to be worth finishing quickly,
   * "stop" once it has passed anything ever observed to end well — and only
   * when the operator armed a stop at all.
   */
  pressure(): "none" | "warn" | "stop" {
    if (this.stopArmed && this.prompt >= this.limits.stopTokens) return "stop";
    if (this.prompt >= this.limits.warnTokens) return "warn";
    return "none";
  }

  /*
   * The wrap-up notice to the model was REMOVED.
   *
   * It told the model "this turn has already cost N prompt tokens; finish with
   * what you have". The objection that removed it is behavioural, not
   * budgetary: a notice like that makes a model tighten up — hurry, settle,
   * stop exploring — and whether a turn is worth continuing is the USER's call,
   * not something the host should push the model into from the side.
   *
   * Measured support came from a neighbouring mechanism. The
   * identical-call recovery message, replayed at nine real stall points with
   * eight samples per arm, did not reduce repetition of the blocked call
   * (21% -> 24%) but did shift the model from attempting an edit toward
   * reading more (read_file 29% -> 47%, apply_patch attempts halved). Host
   * text injected at the tail steers behaviour in ways nobody asked for, and
   * steers it toward caution.
   *
   * The STOP survives untouched. It ends the turn without telling the model
   * anything, which is a budget control rather than a nudge, and on a paid
   * endpoint it is the only thing between a runaway and the bill.
   */

  /** Stop detail for the transcript, or undefined while under the limit. */
  exhausted(): string | undefined {
    if (this.pressure() !== "stop") return undefined;
    return (
      `turn cost ${this.prompt.toLocaleString("en-US")} prompt tokens, past the ` +
      `${this.limits.stopTokens.toLocaleString("en-US")} limit; no turn observed to ` +
      "succeed has ever cost this much, so this one is not converging"
    );
  }
}
