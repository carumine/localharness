/**
 * Loop budget — a hard host-side requirement, not an option: without it an
 * unattended agent can burn hundreds of consecutive failed calls (observed:
 * 152 failed reads in a row) with nothing to stop it.
 *
 * The host stops the turn when, since the last human message:
 * - `stopAfterRepeatedFailure` consecutive tool calls fail with no
 *   intermediate success; or
 * - the same call (tool + identical arguments) repeats more than
 *   `maxIdenticalCalls` times, even when it succeeds.
 *
 * There is no ceiling on how MANY calls a turn makes. There were two, one for
 * calls that can change something and one for reads, and neither measured
 * what this file exists to catch: a long turn of distinct, successful calls
 * is work, not a loop, and in recorded runs the count ended exactly such
 * turns. The loop guards bound repeated failure and repetition; they do not
 * impose a spending ceiling on an otherwise productive turn.
 *
 * A call that already FAILED, sent again unchanged while the workspace has not
 * moved, is a third case and not a stop: it is refused — answered with the
 * failure it already earned, without running — and counted like any other
 * failure and any other repeat. It used to end the turn at the first
 * repetition, whatever `maxIdenticalCalls` said: with that key at 20, three
 * turns in five of one run closed this way and each needed a
 * human to type "continue". The two ceilings above are what bound it now.
 *
 * The refusal rests on one claim — run again, the call would fail the same
 * way — and the host may only make it where it is true:
 *
 * - never of a tool whose answer depends on more than its arguments and the
 *   workspace. A command is the plain case: a build killed by its timeout
 *   finishes on the second run because the first warmed its cache, a server
 *   that was not up is up now. Terminal, MCP and network calls are therefore
 *   run again, however they failed, and only counted;
 * - never after something ran that the host cannot see the whole effect of.
 *   `npm install` succeeds and changes nothing the footprint tracks, yet the
 *   build that failed before it will now pass; a command that exits non-zero
 *   may have rewritten files on its way out. Every such call wipes the memory
 *   of earlier failures, and so does any outcome that reports changed paths.
 *
 * Counters reset ONLY on a new human message — never on the model's word.
 */

import { canonicalJson } from "./turn/duplicateCalls.js";
import { TURN_GUARDS } from "./autotune.js";

/**
 * Render the arguments of a call the way the within-generation duplicate
 * collapse already does: object keys sorted at every depth.
 *
 * Without this the two guards disagreed about what "the same call" means. The
 * collapse inside one assistant message was key-order-insensitive, while the
 * cross-generation breaker here compared the serialized text, so a model that
 * re-emitted `{"path":"a","start":1}` as `{"start":1,"path":"a"}` produced a
 * different signature and reset a breaker that exists precisely to notice the
 * repetition. Property order is unobservable to every adapter, so treating it
 * as identity was never right.
 *
 * Text that is not a JSON object is kept verbatim: it cannot be canonicalized,
 * and a raw string must never collide with a rendered object.
 */
function canonicalArguments(argsJson: string): string {
  try {
    const parsed: unknown = JSON.parse(argsJson);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return argsJson;
    }
    return canonicalJson(parsed);
  } catch {
    return argsJson;
  }
}

export interface LoopBudgetConfig {
  stopAfterRepeatedFailure: number;
  maxIdenticalCalls: number;
}

export const DEFAULT_BUDGET: LoopBudgetConfig = {
  stopAfterRepeatedFailure: TURN_GUARDS.stopAfterRepeatedFailure,
  // Re-running the same test command after each fix is an ordinary rhythm of
  // a coding turn; the workspace revision distinguishes a repeat after a
  // change from a repeat without one.
  maxIdenticalCalls: TURN_GUARDS.maxIdenticalCalls,
};

export interface BudgetViolation {
  reason:
    | "budget_repeated_failures"
    | "budget_identical_calls";
  detail: string;
}

/** What an adapter said when a call failed, kept to answer its repetition. */
export interface CallFailure {
  code: string;
  message: string;
}

/**
 * The call must not run, and the turn goes on: it is the exact call that
 * already failed, in the same state of the workspace.
 */
export interface BudgetRefusal {
  refusal: "identical_failed_call";
  /** The failure the first attempt ended with, when one was recorded. */
  original?: CallFailure;
  /** How many times the call has been sent again since it failed. */
  repeats: number;
}

export class LoopBudget {
  private readonly config: LoopBudgetConfig;
  private consecutiveFailures = 0;
  private callCounts = new Map<string, number>();
  private failedCalls = new Map<string, { failure?: CallFailure; repeats: number }>();
  private workspaceRevision = 0;
  private pendingSignature: string | undefined;
  private pendingExternal = false;

  /**
   * Build a fresh, turn-local circuit breaker. Partial configuration is
   * deliberately merged over conservative defaults here, in one place, so
   * every host (CLI, VS Code, future adapters) gets identical stopping
   * semantics instead of reimplementing its own idea of a safe loop.
   */
  constructor(config?: Partial<LoopBudgetConfig>) {
    this.config = { ...DEFAULT_BUDGET, ...config };
  }

  /**
   * Start a new accounting epoch. Only a human message earns a clean budget:
   * assistant prose, a successful tool call, or a provider retry must never
   * erase evidence that the current autonomous turn is looping.
   */
  reset(): void {
    this.consecutiveFailures = 0;
    this.callCounts.clear();
    this.failedCalls.clear();
    this.workspaceRevision = 0;
    this.pendingSignature = undefined;
    this.pendingExternal = false;
  }

  /**
   * Charge a proposed call before policy and execution. Invalid arguments,
   * unknown tools and denied calls still consume autonomy because they are
   * all model decisions; charging only successful executions would let a
   * confused model loop forever without spending its budget.
   */
  checkBeforeCall(
    toolName: string,
    argsJson: string,
    /** The spec's readonly flag: with `external`, what marks a watch. */
    readonly = false,
    /**
     * True for a tool that reaches outside the workspace — a terminal, an MCP
     * server, the network: what it answers can change with nothing the host
     * sees changing, and what it does the host cannot fully observe.
     */
    external = false,
  ): BudgetViolation | BudgetRefusal | null {
    this.pendingExternal = external;
    const signature = `${this.workspaceRevision}:${toolName} ${canonicalArguments(argsJson)}`;
    this.pendingSignature = signature;
    // The ceiling first: a refused repetition is still a repetition, and
    // this is what finally ends a model that never changes the call.
    //
    // One kind of call is not counted: watching something that moves on its
    // own. Reading or awaiting the output of a running process IS the same
    // call again by design — the tool tells the model to re-arm the watch —
    // and at six repetitions of a two-minute wait a twelve-minute build would
    // end the turn. Nothing here bounds them: a watch ends when the process
    // does, when the user stops the turn, or at the turn's cost ceiling.
    const count = external && readonly ? 0 : (this.callCounts.get(signature) ?? 0) + 1;
    if (count > 0) this.callCounts.set(signature, count);
    if (count > this.config.maxIdenticalCalls) {
      return {
        reason: "budget_identical_calls",
        detail: `"${toolName}" repeated ${count} times with identical arguments (max ${this.config.maxIdenticalCalls})`,
      };
    }
    // Only matches while nothing can have changed (see recordOutcome), and
    // only for a call whose answer the workspace alone decides: running it
    // again could not end differently.
    const failed = external ? undefined : this.failedCalls.get(signature);
    if (failed) {
      failed.repeats += 1;
      return {
        refusal: "identical_failed_call",
        ...(failed.failure ? { original: failed.failure } : {}),
        repeats: failed.repeats,
      };
    }
    return null;
  }

  /**
   * Feed the verified outcome back into the failure circuit breaker. A real
   * success breaks the failure streak, while any failed or cancelled outcome
   * advances it; the returned violation tells the orchestrator to stop before
   * asking the model for another recovery attempt.
   */
  recordOutcome(
    succeeded: boolean,
    workspaceChanged = false,
    details: {
      /** What a failed call reported, so its repetition can be told the same. */
      failure?: CallFailure;
      /** The outcome names changed paths, whether or not the call succeeded. */
      pathsChanged?: boolean;
    } = {},
  ): BudgetViolation | null {
    const { failure } = details;
    const external = this.pendingExternal;
    this.pendingExternal = false;
    // "It would fail the same way" stops being knowable the moment something
    // may have changed: an external call ran, or paths were reported.
    if (external || details.pathsChanged || workspaceChanged) this.failedCalls.clear();
    if (succeeded) {
      this.consecutiveFailures = 0;
      if (workspaceChanged) {
        this.workspaceRevision += 1;
      }
      this.pendingSignature = undefined;
      return null;
    }
    // A refused repetition fails too, and must not overwrite what the real
    // attempt reported. An external call is not remembered: it is never the
    // one refused.
    if (!external && this.pendingSignature && !this.failedCalls.has(this.pendingSignature)) {
      this.failedCalls.set(this.pendingSignature, {
        ...(failure ? { failure } : {}),
        repeats: 0,
      });
    }
    this.pendingSignature = undefined;
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.config.stopAfterRepeatedFailure) {
      return {
        reason: "budget_repeated_failures",
        detail: `${this.consecutiveFailures} consecutive tool failures (stopAfterRepeatedFailure=${this.config.stopAfterRepeatedFailure})`,
      };
    }
    return null;
  }
}
