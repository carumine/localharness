/** Ephemeral execution state and decision loop for one human turn. */

import type {
  ChatMessage,
  GenerationMetrics,
  StopReason,
  ToolAdapter,
  ToolDefinition,
  TranscriptEvent,
} from "@localharness/protocol";
import { toToolDefinition } from "@localharness/protocol";
import { LoopBudget } from "../budget.js";
import { utf8Bytes } from "../bytes.js";
import { DegenerateOutputError } from "../degeneration.js";
import type { PersistentPlan } from "../plan.js";
import { CONTEXT_STOP_RATIO, contextUsage } from "./context.js";
import {
  compactionFocus,
  handoffNoteProblem,
  MAX_RESTORED_FILES,
  type ContextHandoffController,
  type HandoffReason,
  type HandoffRefusal,
  type HandoffRequest,
  type HandoffUsage,
  type RestoredFile,
  type UnseenResult,
} from "./contextHandoff.js";
import {
  COPIED_REASONING_RECOVERY,
  DEGENERATE_OUTPUT_RECOVERY,
  EMPTY_ANSWER_RECOVERY,
  INCOMPLETE_PLAN_RECOVERY,
  TEXTUAL_TOOL_CALL,
  TEXTUAL_TOOL_CALL_RECOVERY,
  MALFORMED_TOOL_CALL_RECOVERY,
} from "./continuation.js";
import {
  isTransientProviderError,
  messageText,
  providerContextOverflow,
  providerErrorCode,
  providerErrorStatus,
  replaceToolMessageText,
  userMessageContent,
  withoutImageParts,
} from "./messages.js";
import type {
  DuringTurnMessagesFn,
  OrchestratorOptions,
  TurnResult,
} from "./options.js";
import type {
  ProviderExchange,
  ProviderExchangeResult,
} from "./providerExchange.js";
import { RecoveryAllowance } from "./recovery.js";
import {
  capToolMessage,
  MINIMUM_TOOL_RESULT_CAP_BYTES,
  TOOL_RESULT_BYTES_PER_TOKEN,
} from "./resultCap.js";
import { SessionCost } from "./sessionCost.js";
import { TurnPhaseMachine } from "./stateMachine.js";
import { ToolBatchCoordinator } from "./toolBatchCoordinator.js";
import { toolIsAvailable, ToolCallPipeline } from "./toolCallPipeline.js";
import { WarningGate } from "./warningGate.js";
import { unresolvedWarningsMessage } from "./warnings.js";

/**
 * Wait before a provider retry, ending early on the user's Stop. Resolves
 * false when the turn was cancelled: a Stop pressed during the back-off must
 * not be answered with one more request.
 */
function waitUnlessAborted(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** The status a tool message carries, as outcomeForModel serialized it. */
function outcomeStatus(content: string): string {
  try {
    const status = (JSON.parse(content) as { status?: unknown }).status;
    return typeof status === "string" ? status : "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * What stands in for a tool result while the handoff note is asked for: the
 * status the call ended with, and that its text never arrived. Shaped like
 * outcomeForModel's output so the model reads it as the answer to its call.
 */
function undeliveredResult(content: string): string {
  return JSON.stringify({
    status: outcomeStatus(content),
    output:
      "[LocalHarness host: this result was not delivered. The provider refused the " +
      `request that carried it as larger than the context window (${utf8Bytes(content)} bytes).]`,
  });
}

/** A `/compact` that could not produce a summary, and so changed nothing. */
class CompactionDeclined extends Error {}

/** The adapter a compaction reads files through, when the session has it. */
const RESTORE_READER = "read_file";

/**
 * The newest messages that fit in `budget` bytes, kept verbatim by a
 * compaction. The tail starts at an assistant message: every tool result in
 * it then has its call, and the compaction message before it — a user
 * message — is followed by the assistant's turn, as chat templates expect.
 * It never starts at the first answer, because then nothing would have been
 * summarized; and it is empty when not even the last exchange fits.
 */
function recentTail(messages: readonly ChatMessage[], budget: number): ChatMessage[] {
  if (budget <= 0) return [];
  // Image bytes are provider transport, not text retained by compaction. Drop
  // them before both measuring and carrying the tail; the textual observation
  // stays with its tool message.
  const visible = messages.map(withoutImageParts);
  const firstAnswer = visible.findIndex((message) => message.role === "assistant");
  let size = 0;
  let start = visible.length;
  for (let index = visible.length - 1; index > firstAnswer; index -= 1) {
    size += utf8Bytes(JSON.stringify(visible[index]));
    if (size > budget) break;
    if (visible[index]!.role === "assistant") start = index;
  }
  return visible.slice(start);
}

interface CompactionCarryCandidate {
  keptMessages: ChatMessage[];
  restored: readonly RestoredFile[];
}

interface CompactionCandidateEstimate {
  message: string;
  bytes: number;
  limit: number;
}

interface CompactionCandidateSelection extends CompactionCandidateEstimate {
  carry: CompactionCarryCandidate;
  fits: boolean;
}

/**
 * The compaction carry steps, from most to least retained. Files are read
 * once before this list is built; after the no-files step they stay dropped,
 * so every later step is a smaller replacement and needs no second read.
 */
function compactionCarryCandidates(
  messages: readonly ChatMessage[],
  tailBudget: number,
  restored: readonly RestoredFile[],
): CompactionCarryCandidate[] {
  const full = recentTail(messages, tailBudget);
  return [
    { keptMessages: full, restored },
    { keptMessages: full, restored: [] },
    { keptMessages: recentTail(messages, Math.floor(tailBudget / 2)), restored: [] },
    { keptMessages: recentTail(messages, Math.floor(tailBudget / 4)), restored: [] },
    { keptMessages: [], restored: [] },
  ];
}

/** Try the carry steps in order and stop at the first estimate that fits. */
function selectCompactionCandidate(
  candidates: readonly CompactionCarryCandidate[],
  estimate: (candidate: CompactionCarryCandidate) => CompactionCandidateEstimate,
): CompactionCandidateSelection | undefined {
  let last: CompactionCandidateSelection | undefined;
  for (const candidate of candidates) {
    const current = estimate(candidate);
    last = { carry: candidate, ...current, fits: current.bytes <= current.limit };
    if (last.fits) return last;
  }
  return last;
}

/** Put files mentioned by a user request ahead of other recently read files. */
function requestedFileOrder(messages: readonly ChatMessage[], candidates: readonly string[]): string[] {
  const requests = messages
    .filter((message) => message.role === "user")
    .map(messageText)
    .filter((text) => !text.startsWith("[LocalHarness host"))
    .join("\n");
  const named = candidates.filter((path) => {
    const basename = path.split("/").at(-1);
    return requests.includes(path) || (basename !== undefined && requests.includes(basename));
  });
  return [...named, ...candidates.filter((path) => !named.includes(path))];
}

/** Full read results whose actual bytes are still present, not digest/diff pointers. */
function pathsNamedIn(messages: readonly ChatMessage[], events: readonly TranscriptEvent[]): Set<string> {
  const paths = new Set<string>();
  for (const message of messages) {
    for (const call of message.tool_calls ?? []) {
      if (call.function.name !== RESTORE_READER) continue;
      const result = messages.find((m) => m.role === "tool" && m.tool_call_id === call.id);
      const finished = events.findLast((e) => e.type === "tool_call_finished" && e.callId === call.id);
      if (!result || finished?.type !== "tool_call_finished" || finished.outcome.status !== "succeeded") continue;
      // read_file emits system observations for pointers, diffs and line ranges.
      if (!finished.outcome.observations.length || finished.outcome.observations.some((o) => o.source !== "stdout" || o.message.includes("[... read_file truncated"))) continue;
      try {
        const args = JSON.parse(call.function.arguments);
        if (typeof args.path !== "string" || args.start_line !== undefined || args.end_line !== undefined) continue;
        const path = args.path.trim();
        if (events.some((e) => e.seq > finished.seq && e.type === "tool_call_finished" && e.outcome.changedPaths.some((c) => c.path === path))) continue;
        paths.add(path);
      } catch { /* Not a complete, identifiable read. */ }
    }
  }
  return paths;
}

export interface TurnExecutionServices {
  options: OrchestratorOptions;
  toolsByName: Map<string, ToolAdapter>;
  plan: PersistentPlan;
  history: ChatMessage[];
  provider: ProviderExchange;
  /** Session-scoped handoff state; inert unless the profile enabled it. */
  handoff: ContextHandoffController;
}

/**
 * Execute one externally initiated turn. Every mutable field owned here dies
 * with that turn; chat history, plan and provider generation numbering are
 * explicit session services supplied by TurnOrchestrator.
 */
export class TurnExecution {
  private readonly budget: LoopBudget;
  private readonly toolCalls: ToolCallPipeline;
  private readonly warnings: WarningGate;

  constructor(private readonly services: TurnExecutionServices) {
    this.budget = new LoopBudget(services.options.budget);
    this.toolCalls = new ToolCallPipeline(
      services.options,
      this.budget,
      services.toolsByName,
      services.history,
    );
    this.warnings = new WarningGate(services.options);
  }

  private get options(): OrchestratorOptions {
    return this.services.options;
  }

  private get toolsByName(): Map<string, ToolAdapter> {
    return this.services.toolsByName;
  }

  private get plan(): PersistentPlan {
    return this.services.plan;
  }

  private get history(): ChatMessage[] {
    return this.services.history;
  }

  private get provider(): ProviderExchange {
    return this.services.provider;
  }

  async run(
    userText: string,
    images?: readonly string[],
    signal?: AbortSignal,
    duringTurnMessages?: DuringTurnMessagesFn,
  ): Promise<TurnResult> {
    const { transcript } = this.options;
    this.provider.beginTurn();
    const planRevisionAtStart = this.plan.snapshot().revision;

    // Budget and warnings are constructed with this execution, so no mutable
    // guard state can leak from the preceding human turn.
    this.options.selfCorrection?.beginTurn();
    transcript.append(
      images?.length
        ? { type: "user_message", text: userText, images: [...images] }
        : { type: "user_message", text: userText },
    );
    this.history.push({
      role: "user",
      content: userMessageContent(userText, images),
    });

    let lastText: string | undefined;
    // A discarded answer was never adopted, so recovery must not remove an
    // older assistant message while cleaning up an empty generation.
    let lastGenerationWasDiscarded = false;
    // Every recovery allowance in one place; the branches that spend them stay
    // where they fire, which is at different points of the loop.
    const recovery = new RecoveryAllowance({
      malformed_tool_call: this.options.maxMalformedToolCallRetries ?? 0,
      degenerate_output: this.options.maxDegenerateOutputRetries ?? 0,
      provider_retry: this.options.maxProviderRetries ?? 0,
      // The only allowance with a non-zero default: it is spent solely when a
      // detector says the change is defective and still says so after a
      // re-check, and the alternative to pushing back is recording that
      // defect as a completed turn.
      unresolved_warnings: this.options.maxUnresolvedWarningRetries ?? 1,
      // One more generation, once a turn, for what a tool says the answer
      // may rest on without the model having seen it (ToolAdapter.pendingNotice).
      pending_tool_notice: 1,
      // Per turn, never reset: an empty generation "completes", so a counter
      // reset by completed generations (as degenerate_output is) would never run out.
      empty_answer: this.options.maxDegenerateOutputRetries ?? 1,
    });
    // The host asks once per turn when this turn's plan update leaves steps open.
    let planContinuationUsed = false;
    // Session-level accounting: accumulates across turns — prompt, completion,
    // turn count, generation count. The surfaces read this at turn end.
    const sessionCost = new SessionCost();
    sessionCost.beginTurn();
    let turnGeneration = 0;
    const toolBatch = new ToolBatchCoordinator({
      pipeline: this.toolCalls,
      warnings: this.warnings,
      recovery,
    });
    const phase = new TurnPhaseMachine();
    phase.move("human_input");
    const handoff = this.services.handoff;
    handoff.beginTurn();
    // True from a handoff until a generation completes in the context it
    // started. A refusal in between is the fresh context itself not fitting,
    // which another handoff cannot change.
    let freshContextUntried = false;
    // True until a generation of this turn completes: until then no model has
    // read the request that opened it.
    let requestUnread = true;
    let unreadRequests = 1;
    /** Append messages drained from the host queue at a safe loop boundary. */
    const takeDuringTurnMessages = async (): Promise<boolean> => {
      if (!duringTurnMessages || signal?.aborted) return false;
      const pending = await duringTurnMessages();
      if (!pending?.length) return false;
      // A new human request starts a fresh recovery budget even though the
      // model turn is still the same one. Without this, a long turn with many
      // messages exhausts the allowances and closes with an error instead of
      // delivering each message at the next safe step.
      for (const reason of [
        "malformed_tool_call",
        "unresolved_warnings",
        "pending_tool_notice",
        "empty_answer",
      ] as const) {
        recovery.reset(reason);
      }
      unreadRequests += pending.length;
      handoff.carryRequestsWhole(pending.length);
      for (const message of pending) {
        const attached = message.images?.length ? [...message.images] : undefined;
        transcript.append({
          type: "user_message",
          text: message.text,
          ...(attached ? { images: attached } : {}),
          duringTurn: true,
        });
        this.history.push({
          role: "user",
          content: userMessageContent(message.text, attached),
        });
      }
      // None of these messages has reached a provider yet. In particular, a
      // context refusal must carry the newest request whole during handoff.
      requestUnread = true;
      return true;
    };
    // Set once a request was refused for the results of a tool batch, for the
    // rest of the turn. The trigger is compared with the usage of a completed
    // generation, and a batch puts several results between two of them; taken
    // one at a time, every result is followed by a measurement. Measured:
    // told in the handoff message that three reads together were
    // larger than the window, the model asked for the same three together.
    let oneResultAtATime = false;
    // True from a refusal answered by cutting the unseen results until a
    // generation completes. A second refusal in between means the cut was not
    // enough, and the turn goes on to the handoff it would have taken at once.
    let resultsRecut = false;
    // Handoffs on a refusal since a generation last read tool results. A
    // second one means the fresh context asked for the same work and the
    // provider refused its results again: without a cap on handoffs this
    // repeated forever (measured: 60 rounds out of 60).
    let rejectedSinceRead = 0;
    let resultsPending = false;
    /** Continue in a fresh context; false only when the user cancelled. */
    const handOff = async (
      reason: HandoffReason,
      usage: HandoffUsage,
      refusal?: HandoffRefusal,
    ): Promise<boolean> => {
      try {
        const refused = await this.handOff(
          reason,
          usage,
          () => (turnGeneration += 1),
          sessionCost,
          signal,
          refusal,
        );
        if (refused !== undefined && refused.unseen.length > 0) oneResultAtATime = true;
        freshContextUntried = true;
        return true;
      } catch (error) {
        if (signal?.aborted) return false;
        throw error;
      }
    };
    const stopTurn = (reason: StopReason, detail: string): TurnResult => {
      phase.move("stop");
      transcript.append({ type: "turn_stopped", reason, detail });
      return { stopReason: reason, detail, finalText: lastText, sessionCost };
    };
    /** Inject a host-authored nudge and run one more generation. */
    const continueWith = (
      reason:
        | "malformed_tool_call"
        | "degenerate_output"
        | "unresolved_warnings"
        | "pending_tool_notice"
        | "empty_answer"
        | "incomplete_plan",
      attempt: number,
      message: string,
    ): void => {
      phase.move("recovery");
      transcript.append({
        type: "turn_continuation",
        reason,
        attempt,
        message,
      });
      // A generation with no text and no call leaves no event: dropped here, so
      // the live history stays the one replay rebuilds. A copied answer was
      // discarded before adoption and therefore needs no cleanup at all.
      if (!lastGenerationWasDiscarded) {
        const last = this.history[this.history.length - 1];
        if (last?.role === "assistant" && !last.content && !last.tool_calls?.length) this.history.pop();
      }
      this.history.push({ role: "user", content: message });
    };

    // A session that ended its last turn past the trigger starts this one
    // fresh, before the first generation adds to a window already that full.
    const carried = handoff.previousUsage;
    if (handoff.due(carried)) {
      // The request of this turn has not reached the model yet.
      handoff.carryNewestWhole();
      if (!(await handOff("turn_start", carried))) {
        return stopTurn("cancelled", "user cancelled during the context handoff");
      }
    }

    while (true) {
      if (signal?.aborted) {
        return stopTurn("cancelled", "user cancelled the turn");
      }
      await takeDuringTurnMessages();
      if (signal?.aborted) {
        return stopTurn("cancelled", "user cancelled the turn");
      }
      const providerTools = this.toolDefinitions();
      turnGeneration += 1;
      lastGenerationWasDiscarded = false;
      let result: ProviderExchangeResult;
      try {
        result = await this.provider.generate({
          tools: providerTools,
          turnGeneration,
          tailReminder: this.tailReminderText(),
          sessionCost,
          ...(oneResultAtATime ? { maxToolCalls: 1 } : {}),
          ...(signal ? { signal } : {}),
        });
      } catch (error) {
        // An abort surfaces as a transport error; report the user's decision,
        // not a provider fault. Nothing dangles: the aborted generation never
        // contributed an assistant message to the history.
        if (signal?.aborted) {
          return stopTurn("cancelled", "user cancelled during generation");
        }
        // A host generate function aborts a stream whose text degenerated
        // into a verbatim loop (see degeneration.ts). Same shape as a user
        // cancel: the aborted generation contributed no assistant message.
        if (error instanceof DegenerateOutputError) {
          const attempt = recovery.take("degenerate_output");
          const hit = error.hit;
          transcript.append({
            type: "degeneration_detected",
            kind: hit.kind ?? "verbatim",
            ...(hit.channel ? { channel: hit.channel } : {}),
            period: hit.period,
            repeats: hit.repeats,
            span: hit.span,
            recovered: attempt !== undefined,
            tail: hit.tail,
          });
          if (attempt !== undefined) {
            continueWith("degenerate_output", attempt, DEGENERATE_OUTPUT_RECOVERY);
            continue;
          }
          return stopTurn("degenerate_output", error.message);
        }
        if (providerErrorCode(error) === "PROVIDER_MALFORMED_TOOL_CALL") {
          const attempt = recovery.take("malformed_tool_call");
          if (attempt !== undefined) {
            continueWith("malformed_tool_call", attempt, MALFORMED_TOOL_CALL_RECOVERY);
            continue;
          }
        }
        if (providerErrorCode(error) === "PROVIDER_CONTEXT_EXCEEDED") {
          // The stop below is decided on the usage of the LAST generation,
          // and a tool batch can add more than that left of the window: one
          // read_file returns up to 96 KiB. Ending the turn here also ended
          // the chat, because the next turn sent the same history and was
          // refused the same way. With a handoff left, the refusal takes the
          // place of the measurement nobody could make.
          // Before anything is thrown away: what made the request too large
          // is usually the newest tool results, which no model has read and
          // no cache holds. Cut to what the window has room for, the same
          // request is sent again and the conversation stays whole. Measured
          // with GLM-5.3-Flash and a 48K window: a 107 KB repository status result took the
          // request to 60,590 tokens; the 88 KB of history behind it fitted,
          // and were replaced by a host-written note all the same.
          if (!resultsRecut && this.recutUnseenResults(error)) {
            resultsRecut = true;
            phase.move("recovery");
            continue;
          }
          if (freshContextUntried) {
            return stopTurn(
              "context_exhausted",
              "provider rejected the fresh context as well: the system prompt, the tool " +
                `catalogue and the handoff message alone exceed its window: ${String(error)}`,
            );
          }
          const refused = handoff.available
            ? this.refusedRequest(error, requestUnread, unreadRequests)
            : undefined;
          if (refused !== undefined && rejectedSinceRead >= 1) {
            return stopTurn(
              "context_exhausted",
              "provider refused the tool results again after a handoff: the work does not fit the window " +
                `even from a fresh context: ${String(error)}`,
            );
          }
          if (refused !== undefined) {
            rejectedSinceRead += 1;
            resultsPending = false;
            if (!(await handOff("provider_rejected", refused.usage, refused.refusal))) {
              return stopTurn("cancelled", "user cancelled during the context handoff");
            }
            phase.move("recovery");
            continue;
          }
          return stopTurn(
            "context_exhausted",
            `provider rejected the request at its context-window limit: ${String(error)}`,
          );
        }
        if (isTransientProviderError(error)) {
          const attempt = recovery.take("provider_retry");
          if (attempt !== undefined) {
            const delayMs =
              (this.options.providerRetryBaseDelayMs ?? 2_000) * 4 ** (attempt - 1);
            const status = providerErrorStatus(error);
            transcript.append({
              type: "provider_retry",
              attempt,
              maxAttempts: this.options.maxProviderRetries ?? 0,
              code: providerErrorCode(error) ?? "PROVIDER_ERROR",
              ...(status === undefined ? {} : { status }),
              delayMs,
              detail: String(error),
            });
            // No continuation message: the failed generation added nothing to
            // the history, so the retry is exactly the request that failed.
            if (!(await waitUnlessAborted(delayMs, signal))) {
              return stopTurn("cancelled", "user cancelled while waiting to retry the provider");
            }
            phase.move("recovery");
            continue;
          }
        }
        return stopTurn("provider_error", `provider error: ${String(error)}`);
      }

      lastGenerationWasDiscarded = result.copiedReasoning === true;
      phase.move("provider_message");
      if (resultsPending) {
        rejectedSinceRead = 0;
        resultsPending = false;
      }
      freshContextUntried = false;
      resultsRecut = false;
      requestUnread = false;
      unreadRequests = 0;
      handoff.markRequestsRead();
      // Collapses are counted in a row: one generation that completed proves
      // the model is out of the loop, so a later collapse in a long turn gets
      // the full allowance again instead of ending it.
      recovery.reset("degenerate_output");
      // Likewise for the connection: one answer that arrived whole restores
      // the full allowance for the next network failure.
      recovery.reset("provider_retry");
      if (result.assistantText && !result.copiedReasoning) lastText = result.assistantText;
      const usage = this.usageOf(result.metrics);
      handoff.observe(usage);
      const contextDetail = this.handleContextPressure(result.metrics);
      const pressureStop: { reason: StopReason; detail: string } | undefined =
        contextDetail !== undefined
          ? { reason: "context_exhausted", detail: contextDetail }
          : undefined;

      const toolCalls = result.toolCalls;
      if (toolCalls.length === 0) {
        // A copied answer is not a deliverable. Keep the existing output
        // truncation gate, and let pressure win when another generation would
        // only overflow the context. The event keeps `empty_answer` for old
        // readers with closed reason unions; its message states the real cause.
        if (result.copiedReasoning && result.finishReason !== "length") {
          if (pressureStop) return stopTurn(pressureStop.reason, pressureStop.detail);
          const attempt = recovery.take("empty_answer");
          if (attempt === undefined) {
            return stopTurn(
              "interrupted",
              `finish_reason=${result.finishReason}; copied reasoning after ${recovery.used("empty_answer")} host reminder(s)`,
            );
          }
          if (await takeDuringTurnMessages()) {
            phase.move("recovery");
            continue;
          }
          continueWith("empty_answer", attempt, COPIED_REASONING_RECOVERY);
          continue;
        }
        // Last gate before "completed": a change the detector still calls
        // defective may not be recorded as finished work. Pressure stops win
        // over it — a full window is a more urgent truth than a bad route, and
        // pushing for another generation there would only make it worse.
        const blocking = this.warnings.blocking();
        if (blocking.length > 0 && !pressureStop) {
          const attempt = recovery.take("unresolved_warnings");
          if (attempt !== undefined) {
            continueWith(
              "unresolved_warnings",
              attempt,
              unresolvedWarningsMessage(blocking),
            );
            continue;
          }
          // The model has had its chance to fix it. The only thing left that
          // can end this turn honestly is a human accepting the change.
          if (!(await this.warnings.acknowledge(blocking))) {
            return stopTurn(
              "unresolved_warnings",
              this.warnings.unresolvedDetail(),
            );
          }
        }
        // No tool calls is not the same as a finished answer: a provider that
        // hit the automatic output allowance also returns none, with text that
        // ends wherever the limit fell. In one recorded run a 30 KB analysis
        // stopped mid-sentence and was recorded as completed.
        if (result.finishReason === "length") {
          return stopTurn(
            "output_truncated",
            "finish_reason=length: the answer reached the automatic output token " +
              "limit and is incomplete",
          );
        }
        // Tool-call markup as plain text is not an answer: the call never ran
        // (seen with GLM in a benchmark task). Same allowance as a malformed call.
        if (!pressureStop && TEXTUAL_TOOL_CALL.test(result.assistantText ?? "")) {
          const attempt = recovery.take("malformed_tool_call");
          if (attempt !== undefined) {
            continueWith(
              "malformed_tool_call",
              attempt,
              TEXTUAL_TOOL_CALL_RECOVERY,
            );
            continue;
          }
        }
        // An answer is about to be recorded as the turn's result. What a tool
        // knows the model never looked at — a background run it started and
        // did not read — is said once, while the answer can still be corrected.
        if (!pressureStop) {
          const notice = this.pendingToolNotices();
          const attempt = notice === undefined ? undefined : recovery.take("pending_tool_notice");
          if (notice !== undefined && attempt !== undefined) {
            continueWith("pending_tool_notice", attempt, notice);
            continue;
          }
        }
        // A final-looking answer cannot silently retire a plan updated in this
        // turn. A plan left unfinished by an earlier turn is not a new request.
        // Ask once; the next no-tool answer is accepted by the gates below.
        const plan = this.plan.snapshot();
        if (
          !pressureStop &&
          !planContinuationUsed &&
          plan.revision !== planRevisionAtStart &&
          plan.items.some((item) => item.status !== "done")
        ) {
          planContinuationUsed = true;
          continueWith("incomplete_plan", 1, INCOMPLETE_PLAN_RECOVERY);
          continue;
        }
        // Last gate before "completed": a generation with neither text nor a
        // call delivered nothing (seen with Qwen in a benchmark task). Once the
        // reminders run out the turn is interrupted, never recorded as finished.
        if (!pressureStop && !result.assistantText?.trim()) {
          // A queued human message can replace a reminder only while recovery
          // remains. Once it is exhausted, leave the queue untouched and stop.
          const attempt = recovery.take("empty_answer");
          if (attempt === undefined) {
            return stopTurn(
              "interrupted",
              `finish_reason=${result.finishReason}; empty answer after ${recovery.used("empty_answer")} host reminder(s)`,
            );
          }
          if (await takeDuringTurnMessages()) {
            phase.move("recovery");
            continue;
          }
          continueWith(
            "empty_answer",
            attempt,
            EMPTY_ANSWER_RECOVERY,
          );
          continue;
        }
        // A normal final answer stays in history; queued messages make this
        // the same turn continue rather than starting a second human turn.
        if (!pressureStop && (await takeDuringTurnMessages())) {
          phase.move("recovery");
          continue;
        }
        return stopTurn("completed", `finish_reason=${result.finishReason}`);
      }
      if (pressureStop) {
        this.toolCalls.cancelRemaining(toolCalls, pressureStop.reason);
        // A full window no longer has to end the work: with a handoff left,
        // the calls that could not run are answered as cancelled and the
        // turn goes on in a fresh context instead of stopping.
        if (pressureStop.reason === "context_exhausted" && handoff.due(usage)) {
          if (!(await handOff("context_exhausted", usage))) {
            return stopTurn("cancelled", "user cancelled during the context handoff");
          }
          phase.move("recovery");
          continue;
        }
        return stopTurn(pressureStop.reason, pressureStop.detail);
      }

      phase.move("tool_batch");
      const batchDecision = await toolBatch.run(toolCalls, signal);
      resultsPending = toolCalls.length > 0;
      if (batchDecision.kind === "stop") {
        return stopTurn(batchDecision.reason, batchDecision.detail);
      }
      if (batchDecision.kind === "recover") {
        continueWith(
          batchDecision.reason,
          batchDecision.attempt,
          batchDecision.message,
        );
        continue;
      }
      phase.move("next_generation");
      // The safe checkpoint: every call of the batch is answered, so the
      // history can be replaced without leaving a call without its outcome.
      if (handoff.due(usage)) {
        if (!(await handOff("context_pressure", usage))) {
          return stopTurn("cancelled", "user cancelled during the context handoff");
        }
      }
      // Consecutive, not total: one productive iteration restores the full
      // allowance for empty generations.
    }
  }

  /**
   * Project adapters into the provider-facing JSON schema. A new array is
   * produced for every generation so providers cannot mutate the canonical
   * ToolSpec objects stored by the host. The catalog is always the complete
   * registry, in its insertion order and with its original serialization.
   */
  private toolDefinitions(): ToolDefinition[] {
    return [...this.toolsByName.values()]
      .filter((tool) => toolIsAvailable(tool))
      .map((tool) => toToolDefinition(tool.spec));
  }

  /** What the adapters still have to say before the turn closes, joined. */
  private pendingToolNotices(): string | undefined {
    const notices: string[] = [];
    for (const tool of this.toolsByName.values()) {
      if (!toolIsAvailable(tool)) continue;
      try {
        const notice = tool.pendingNotice?.();
        if (notice) notices.push(notice);
      } catch {
        // A notice is additive: a tool that cannot state one says nothing.
      }
    }
    return notices.length > 0 ? notices.join("\n\n") : undefined;
  }

  /** The current plan reminder, kept out of canonical history. */
  private tailReminderText(): string | undefined {
    return this.plan.reminder();
  }

  /** Occupancy with the window it was measured against, when both are known. */
  private usageOf(metrics: GenerationMetrics | undefined): HandoffUsage | undefined {
    const contextSize = this.options.getContextSize?.();
    const usage = contextUsage(metrics, contextSize);
    return usage && contextSize ? { used: usage.used, contextSize } : undefined;
  }

  /**
   * Replace the conversation with a fresh context (see turn/contextHandoff.ts).
   *
   * The model is asked for its note with tools withheld, against the prefix
   * the provider already has cached. If it cannot write one — the window is
   * too full even for that, or the generation degenerates — the host's own
   * facts still make a usable start, and the event says the note is missing.
   * An answer that is not a note (see handoffNoteProblem) is asked for once
   * more and then treated the same way: the fresh context is better served by
   * the host's facts and plan than by text that only looks like guidance.
   * Only the user's Stop is allowed to end this early.
   *
   * A history the provider has refused cannot be asked anything, and neither
   * can one whose request for the note is refused in turn. The note is then
   * asked against what the provider last accepted (see
   * askForNoteWithoutUnseen), so the work done before the request that did
   * not fit still reaches the fresh context in the model's own words.
   */
  private async handOff(
    reason: HandoffReason,
    usage: HandoffUsage,
    /** Numbers each generation spent here; a rejected note costs a second. */
    nextTurnGeneration: () => number,
    sessionCost: SessionCost,
    signal?: AbortSignal,
    refused?: HandoffRefusal,
    request: HandoffRequest = { style: this.services.handoff.style },
  ): Promise<HandoffRefusal | undefined> {
    const { handoff } = this.services;
    const { transcript } = this.options;
    handoff.collect(transcript.all());
    const compact = request.style === "compact";
    // Measured before the note is asked for, which adds two messages of its own.
    const charsPerToken = this.charsPerToken(usage);
    const historyBeforeNote = this.history.length;
    let refusal = refused;
    let asked: { note?: string; noteRejected?: string } = {};
    if (refusal === undefined) {
      const first = await this.askForNote(usage, nextTurnGeneration, sessionCost, signal, false, request);
      if (first.refused === undefined) asked = first;
      // The request for the note is the one that did not fit: from here on
      // this is a refusal like any other, with its own numbers.
      else refusal = this.refusedRequest(first.refused, false, 0)?.refusal;
    }
    if (refusal !== undefined) {
      asked = await this.askForNoteWithoutUnseen(usage, nextTurnGeneration, sessionCost, signal, request);
    }
    const { note, noteRejected } = asked;
    // An automatic handoff goes on with host facts alone, because the
    // alternative is a stop. Nothing forces a compaction the user asked for:
    // without a summary it would throw the conversation away for nothing.
    if (request.manual && !note) {
      throw new CompactionDeclined(
        `the model did not write a usable summary${noteRejected ? ` (${noteRejected})` : ""}`,
      );
    }

    const system = this.history[0]?.role === "system" ? this.history[0] : undefined;
    const offset = system ? 1 : 0;
    // A refused history is the one thing a compaction must not keep a tail
    // of: its newest messages are what did not fit.
    const tailMessages =
      compact && refusal === undefined
        ? this.history.slice(offset, historyBeforeNote)
        : [];
    const keepRecentRatio = request.manual
      ? handoff.keepRecentRatio
      : handoff.automaticKeepRecentRatio;
    const restoreRatio = request.manual ? handoff.restoreRatio : handoff.automaticRestoreRatio;
    const tailBudget = this.budgetChars(keepRecentRatio, usage, charsPerToken);
    const fullTail = compact ? recentTail(tailMessages, tailBudget) : [];
    // Forgotten before the files are read again: the copies about to be
    // carried are the ones a later read may point back to. The files are read
    // once here and reused by every carry candidate below.
    for (const tool of this.toolsByName.values()) tool.forgetConversation?.();
    const restoredFiles = compact
      ? await this.restoreFiles(
          requestedFileOrder(this.history.slice(0, historyBeforeNote), handoff.recentFiles()),
          pathsNamedIn(fullTail, transcript.all()),
          this.budgetChars(restoreRatio, usage, charsPerToken),
        )
      : [];
    const dropped = this.history.slice(offset);
    const refreshed = await this.refreshedSystemMessage(system);
    const estimateReplacement = compact && usage.contextSize > 0;
    const candidates = estimateReplacement
      ? compactionCarryCandidates(tailMessages, tailBudget, restoredFiles)
      : [{ keptMessages: fullTail, restored: restoredFiles }];
    const plan = this.plan.snapshot();
    const composeCandidate = (candidate: CompactionCarryCandidate): string =>
      handoff.compose(note, usage, plan, refusal, request, {
        restored: candidate.restored,
        keptMessages: candidate.keptMessages.length,
      });
    // This is a byte estimate, not tokenization. Include fixed prompt/tool/reminder
    // overhead and keep a generation reserve. Compact tries smaller carries first;
    // only a manual compaction declines when even the summary-only one does not fit.
    const limit = Math.floor(usage.contextSize * Math.min(2, charsPerToken) * 0.7);
    const toolDefinitions = estimateReplacement ? this.toolDefinitions() : [];
    const tailReminder = estimateReplacement ? this.tailReminderText() ?? "" : "";
    const selection = estimateReplacement
      ? selectCompactionCandidate(candidates, (candidate) => {
          const message = composeCandidate(candidate);
          const projected = [
            ...(refreshed ? [refreshed] : []),
            { role: "user", content: message },
            ...candidate.keptMessages,
          ];
          const bytes =
            utf8Bytes(JSON.stringify(projected)) +
            utf8Bytes(JSON.stringify(toolDefinitions)) +
            utf8Bytes(tailReminder);
          return { message, bytes, limit };
        })
      : undefined;
    if (selection && !selection.fits && request.manual) {
      this.history.splice(historyBeforeNote);
      this.provider.resetReminders();
      throw new CompactionDeclined(`replacement exceeds estimated context budget (${selection.bytes} bytes > ${selection.limit}); history retained`);
    }
    const carry = selection?.carry ?? candidates[0]!;
    const keptMessages = carry.keptMessages;
    const restored = carry.restored;
    const message = selection?.message ?? composeCandidate(carry);
    this.history.splice(
      0,
      this.history.length,
      ...(refreshed ? [refreshed] : []),
      { role: "user", content: message },
      ...keptMessages,
    );
    this.provider.resetReminders();
    transcript.append({
      type: "context_handoff",
      handoff: handoff.record(),
      reason,
      ...(compact ? { style: "compact" as const } : {}),
      ...(request.focus === undefined ? {} : { focus: request.focus }),
      usedTokens: usage.used,
      contextSize: usage.contextSize,
      ...(refusal?.requestTokens === undefined
        ? {}
        : { requestTokens: refusal.requestTokens }),
      triggerRatio: handoff.triggerRatioFor(usage.contextSize),
      noteSource: note ? "model" : "host",
      ...(noteRejected === undefined ? {} : { noteRejected }),
      removedMessages: dropped.length - keptMessages.length,
      removedBytes: utf8Bytes(JSON.stringify(dropped)) - utf8Bytes(JSON.stringify(keptMessages)),
      message,
      ...(keptMessages.length > 0 ? { keptMessages } : {}),
      ...(restored.length > 0 ? { restoredFiles: restored.map((file) => file.path) } : {}),
    });
    if (note && this.options.onContextSummary) {
      try {
        await this.options.onContextSummary(note);
      } catch {
        // The long-term record is the host's to keep; the turn goes on.
      }
    }
    return refusal;
  }

  /**
   * Compact the conversation now, between turns: what `/compact` does.
   * Nothing happens when there is nothing to compact — no answer yet.
   */
  async compact(
    focus?: string,
    signal?: AbortSignal,
  ): Promise<{ compacted: boolean; detail: string }> {
    // Compaction note requests are a fresh generation sequence, not a continuation
    // of the previous human turn's reasoning history.
    this.provider.beginTurn();
    const answered = this.history.some((message) => message.role === "assistant");
    if (!answered) return { compacted: false, detail: "nothing to compact yet" };
    const contextSize = this.options.getContextSize?.() ?? 0;
    const usage = this.services.handoff.previousUsage ?? { used: 0, contextSize };
    let generation = 0;
    const normalizedFocus = compactionFocus(focus);
    const before = this.history.length;
    try {
      await this.handOff(
        "manual",
        usage,
        () => (generation += 1),
        new SessionCost(),
        signal,
        undefined,
        { style: "compact", manual: true, ...(normalizedFocus ? { focus: normalizedFocus } : {}) },
      );
    } catch (error) {
      // The request for the summary is all that was added: take it back, so
      // the conversation goes on exactly as it was.
      this.history.splice(before);
      if (signal?.aborted) return { compacted: false, detail: "cancelled" };
      if (error instanceof CompactionDeclined) return { compacted: false, detail: error.message };
      throw error;
    }
    const event = this.options.transcript.all().at(-1);
    return {
      compacted: true,
      detail:
        event?.type === "context_handoff"
          ? `${event.removedMessages} messages summarized` +
            (event.keptMessages?.length ? `, ${event.keptMessages.length} kept` : "") +
            (event.restoredFiles?.length ? `, ${event.restoredFiles.length} files reloaded` : "")
          : "compacted",
    };
  }

  /**
   * Bytes of provider history per token, as the last measurement had them,
   * so a share of the window can be turned into characters to keep. Bounded,
   * and 3.5 — ordinary code and prose — when nothing was measured.
   */
  private charsPerToken(usage: HandoffUsage): number {
    if (usage.used <= 0) return 3.5;
    const measured = utf8Bytes(JSON.stringify(this.history)) / usage.used;
    return Math.min(6, Math.max(2, measured));
  }

  /** A share of the window in characters; a fixed 24,000 when no window is known. */
  private budgetChars(ratio: number, usage: HandoffUsage, charsPerToken: number): number {
    if (ratio <= 0) return 0;
    return usage.contextSize > 0
      ? Math.floor(ratio * usage.contextSize * charsPerToken)
      : 24_000;
  }

  /**
   * The current text of recently used files, read through the session's own
   * `read_file` so it is confined and bounded like any read, newest first,
   * within `budget` characters. A file that cannot be read, or that alone
   * would not fit, is left out: it will be read again when it is needed.
   */
  private async restoreFiles(
    candidates: readonly string[],
    exclude: ReadonlySet<string>,
    budget: number,
  ): Promise<RestoredFile[]> {
    const reader = this.toolsByName.get(RESTORE_READER);
    if (!reader || budget <= 0) return [];
    const restored: RestoredFile[] = [];
    let left = budget;
    for (const path of candidates) {
      if (restored.length >= MAX_RESTORED_FILES) break;
      if (exclude.has(path)) continue;
      try {
        const raw = await reader.execute({ path });
        if (raw.error) continue;
        const text = raw.observations
          .filter((observation) => observation.source === "stdout")
          .map((observation) => observation.message)
          .join("\n");
        // A truncated read is not the file: carried, it would read as current text.
        if (text === "" || text.includes("[... read_file truncated") || text.length > left) continue;
        restored.push({ path, text });
        left -= text.length;
      } catch {
        // Gone or unreadable since it was used: nothing to carry.
      }
    }
    // execute() memoizes even a read discarded by the carry budget. Reset so a
    // later model read cannot point at bytes that never entered its context.
    reader.forgetConversation?.();
    return restored;
  }

  /** The system message composed again, or the one in use when nothing changed. */
  private async refreshedSystemMessage(
    current: ChatMessage | undefined,
  ): Promise<ChatMessage | undefined> {
    if (!current || !this.options.refreshSystemPrompt) return current;
    try {
      const fresh = await this.options.refreshSystemPrompt();
      if (!fresh || fresh.message === current.content) return current;
      this.provider.systemPromptReplaced(fresh.sourceBytes);
      return { role: "system", content: fresh.message };
    } catch {
      // A prompt that cannot be rebuilt is no reason to lose the compaction.
      return current;
    }
  }

  /**
   * Ask the model for its handoff note. `noteRejected` is why a first answer
   * was not one; `refused` is the provider's error when the request asking
   * for the note was itself turned away as too large.
   */
  private async askForNote(
    usage: HandoffUsage,
    nextTurnGeneration: () => number,
    sessionCost: SessionCost,
    signal?: AbortSignal,
    afterRefusal = false,
    request: HandoffRequest = { style: "handoff" },
  ): Promise<{ note?: string; noteRejected?: string; refused?: unknown }> {
    const { handoff } = this.services;
    this.history.push({ role: "user", content: handoff.instruction(usage, afterRefusal, request) });
    /** One attempt: the note, or why what came back cannot serve as one. */
    const ask = async (): Promise<{ note?: string; problem?: string; refused?: unknown }> => {
      try {
        const result = await this.provider.generate({
          // The same schemas as every other generation: the prompt then keeps
          // the prefix llama-server already holds, and only the instruction is
          // new. With tools: [] the template dropped them and the whole context
          // (about 16K tokens in a 24K window) was read again, 45 s per summary.
          // A call that comes back anyway is refused just below.
          tools: this.toolDefinitions(),
          turnGeneration: nextTurnGeneration(),
          tailReminder: this.tailReminderText(),
          sessionCost,
          ...(signal ? { signal } : {}),
        });
        if (result.toolCalls.length > 0) {
          // A provider that parsed a call although none was offered. It can
          // be neither run nor left unanswered in a history about to be
          // asked again, so the message that carries it goes.
          this.history.pop();
          return { problem: "it is a tool call, and no tool can run during the handoff" };
        }
        if (result.finishReason === "length") {
          return { problem: "the summary hit the output token limit and is incomplete" };
        }
        const text = result.assistantText?.trim();
        // Seen with Qwen3.8-Flash-Next in a 24K window: 281 tokens of
        // reasoning and no text. Asking again costs little, with the prefix
        // still cached; without it the handoff went on with host facts alone.
        if (!text) return { problem: "it had no text, only reasoning or nothing at all" };
        const problem = handoffNoteProblem(text);
        return problem ? { problem } : { note: text };
      } catch (error) {
        if (signal?.aborted) throw error;
        return providerErrorCode(error) === "PROVIDER_CONTEXT_EXCEEDED"
          ? { refused: error }
          : {};
      }
    };
    let attempt = await ask();
    if (attempt.refused !== undefined) return { refused: attempt.refused };
    const noteRejected = attempt.problem;
    // Asked again once, and only of a model that answered with something
    // else: a generation that failed outright is not going to do better
    // against a window that is one message fuller.
    if (attempt.problem !== undefined) {
      this.history.push({
        role: "user",
        content: handoff.retryInstruction(
          attempt.problem,
          request.style,
          usage.contextSize,
          request,
        ),
      });
      attempt = await ask();
    }
    return {
      ...(attempt.note === undefined ? {} : { note: attempt.note }),
      ...(noteRejected === undefined ? {} : { noteRejected }),
    };
  }

  /**
   * Ask for the note against what the provider last accepted.
   *
   * Everything up to the last assistant message went through: it is the
   * request that produced that message, plus the message. What came after —
   * the results of its calls, the request that opened this turn — is what did
   * not fit, and waits outside while the note is written. The results are
   * stood in for by their status alone, so that every call still has its
   * answer and the model knows which of its edits went through.
   *
   * Measured with Qwen3.6-35B-A3B and a 32k window: without a note the
   * fresh context asked for the same three reads again and was refused again,
   * five times, until the allowance ran out.
   *
   * The history is put back as it was before returning, whatever happened:
   * the handoff then replaces it whole, and a turn the user stopped here has
   * to leave the chat as a transcript replay would rebuild it.
   */
  private async askForNoteWithoutUnseen(
    usage: HandoffUsage,
    nextTurnGeneration: () => number,
    sessionCost: SessionCost,
    signal?: AbortSignal,
    request?: HandoffRequest,
  ): Promise<{ note?: string; noteRejected?: string }> {
    let last = this.history.length - 1;
    while (last >= 0 && this.history[last]!.role !== "assistant") last -= 1;
    // Nothing was ever answered, so there is nothing to write a note about.
    if (last < 0) return {};
    const withheld = this.history.splice(last + 1);
    for (const message of withheld) {
      if (message.role !== "tool") continue;
      // An undelivered image is not replaced by a placeholder: only the
      // textual status stands in for a result the provider never accepted.
      this.history.push({ ...message, content: undeliveredResult(messageText(message)) });
    }
    try {
      const { note, noteRejected } = await this.askForNote(
        usage,
        nextTurnGeneration,
        sessionCost,
        signal,
        true,
        request,
      );
      return {
        ...(note === undefined ? {} : { note }),
        ...(noteRejected === undefined ? {} : { noteRejected }),
      };
    } finally {
      this.history.splice(last + 1, this.history.length, ...withheld);
    }
  }

  /**
   * The facts of a request the provider refused for its size, or undefined
   * when no window is known to hand over against: neither the host's nor one
   * the provider stated in its refusal.
   */
  private refusedRequest(
    error: unknown,
    requestUnread: boolean,
    unreadRequests = requestUnread ? 1 : 0,
  ): { usage: HandoffUsage; refusal: HandoffRefusal } | undefined {
    const stated = providerContextOverflow(error);
    const contextSize = stated.contextSize ?? this.options.getContextSize?.();
    if (!contextSize || contextSize <= 0) return undefined;
    return {
      // The last occupancy anyone measured: the one this request overtook.
      usage: { used: this.services.handoff.previousUsage?.used ?? 0, contextSize },
      refusal: {
        ...(stated.promptTokens === undefined ? {} : { requestTokens: stated.promptTokens }),
        unseen: this.unseenResults(),
        requestUnread,
        ...(unreadRequests > 0 ? { unreadRequests } : {}),
      },
    };
  }

  /**
   * Cut the results no model has read so that the refused request fits, and
   * say whether anything was cut — the caller then sends the request again.
   *
   * Only the `tool` messages after the last assistant message are touched:
   * the provider refused the one request that carried them, so they are in no
   * cache and no prefix is rewritten. Each cut is recorded as a
   * `tool_result_capped` event, which is how replay rebuilds the same bytes.
   *
   * The budget is shared so that small results stay whole and the large ones
   * take what is left; a result keeps its head and tail and is told how to
   * get the rest. False — and nothing changed — when there is no result to
   * cut or no room worth keeping: the handoff is then the right answer.
   */
  private recutUnseenResults(error: unknown): boolean {
    let last = this.history.length - 1;
    while (last >= 0 && this.history[last]!.role !== "assistant") last -= 1;
    if (last < 0) return false;
    const tools = new Map(
      (this.history[last]!.tool_calls ?? []).map((call) => [call.id, call.function.name] as const),
    );
    const unseen: { message: ChatMessage; bytes: number; tool: string | undefined }[] = [];
    for (const message of this.history.slice(last + 1)) {
      if (message.role !== "tool") continue;
      // Only the serialized text outcome is cuttable. Image URL bytes stay
      // out of this budget and remain attached to the tool message.
      const text = messageText(message);
      unseen.push({
        message,
        bytes: utf8Bytes(text),
        tool: tools.get(message.tool_call_id ?? ""),
      });
    }
    if (unseen.length === 0) return false;
    const total = unseen.reduce((sum, result) => sum + result.bytes, 0);
    const budget = this.unseenResultsBudget(error, total);
    if (budget >= total || budget < (MINIMUM_TOOL_RESULT_CAP_BYTES / 2) * unseen.length) {
      return false;
    }
    // Smallest first: a result under its even share stays whole and leaves
    // the difference to the larger ones.
    const cuts: { result: (typeof unseen)[number]; content: string; capBytes: number; cappedBytes: number }[] = [];
    let left = budget;
    let remaining = unseen.length;
    for (const result of [...unseen].sort((a, b) => a.bytes - b.bytes)) {
      const share = Math.floor(left / remaining);
      remaining -= 1;
      if (result.bytes <= share) {
        left -= result.bytes;
        continue;
      }
      const capped = capToolMessage(messageText(result.message), share, result.tool);
      // A result that cannot be cut — not the host's own serialization — is
      // one the request cannot be made to fit around.
      if (capped === undefined || capped.cappedBytes > share) return false;
      cuts.push({ result, content: capped.content, capBytes: share, cappedBytes: capped.cappedBytes });
      left -= capped.cappedBytes;
    }
    if (cuts.length === 0) return false;
    // In history order, so the transcript reads like the batch it describes.
    for (const result of unseen) {
      const cut = cuts.find((candidate) => candidate.result === result);
      if (cut === undefined) continue;
      result.message.content = replaceToolMessageText(result.message, cut.content).content;
      this.options.transcript.append({
        type: "tool_result_capped",
        callId: result.message.tool_call_id ?? "",
        tool: result.tool ?? "unknown",
        reason: "provider_rejected",
        capBytes: cut.capBytes,
        originalBytes: result.bytes,
        cappedBytes: cut.cappedBytes,
      });
    }
    return true;
  }

  /**
   * UTF-8 bytes the unseen results may keep for the refused request to fit.
   *
   * The target is under the handoff trigger when a handoff is configured —
   * a request that fits only to be handed over at the next checkpoint has
   * saved the refusal and not the conversation — and 85% of the window
   * otherwise, which leaves the answer room. The provider's own count of the
   * refused request says how much has to go; set against the last measured
   * occupancy it also says how many bytes one token of these results is.
   */
  private unseenResultsBudget(error: unknown, unseenBytes: number): number {
    const stated = providerContextOverflow(error);
    const contextSize = this.options.getContextSize?.() ?? stated.contextSize;
    // Nothing to measure against: half is a cut that can be tried once.
    if (!contextSize || contextSize <= 0) return Math.floor(unseenBytes / 2);
    const { handoff } = this.services;
    const targetRatio = handoff.available
      ? Math.max(0.5, handoff.triggerRatioFor(contextSize) - 0.05)
      : 0.85;
    const target = Math.floor(contextSize * targetRatio);
    const used = handoff.previousUsage?.used;
    if (stated.promptTokens !== undefined) {
      // A refusal of a request under the target still means it did not fit:
      // take at least a twentieth of the window off.
      const excess = Math.max(stated.promptTokens - target, Math.ceil(contextSize * 0.05));
      const resultTokens =
        used !== undefined && stated.promptTokens > used ? stated.promptTokens - used : undefined;
      const bytesPerToken =
        resultTokens === undefined
          ? TOOL_RESULT_BYTES_PER_TOKEN
          : Math.min(6, Math.max(2, unseenBytes / resultTokens));
      // 15% over the estimate: the cut is tried once.
      return unseenBytes - Math.ceil(excess * bytesPerToken * 1.15);
    }
    if (used !== undefined) return Math.floor((target - used) * 3);
    return Math.floor(unseenBytes / 2);
  }

  /**
   * Results of the last tool batch: the `tool` messages after the last
   * assistant message. Any generation that completed would have added an
   * assistant message after them, so no model has read these.
   */
  private unseenResults(): UnseenResult[] {
    let last = this.history.length - 1;
    while (last >= 0 && this.history[last]!.role !== "assistant") last -= 1;
    if (last < 0) return [];
    const calls = new Map(
      (this.history[last]!.tool_calls ?? []).map(
        (call) => [call.id, call.function] as const,
      ),
    );
    const unseen: UnseenResult[] = [];
    for (const message of this.history.slice(last + 1)) {
      if (message.role !== "tool") continue;
      const call = calls.get(message.tool_call_id ?? "");
      if (!call) continue;
      const text = messageText(message);
      unseen.push({
        tool: call.name,
        arguments: call.arguments,
        status: outcomeStatus(text),
        bytes: utf8Bytes(text),
      });
    }
    return unseen;
  }

  /**
   * Evaluate context pressure from the provider's own usage numbers and act
   * on it. Nothing is reclaimed: history compaction was removed
   * (see turn/context.ts) and so was the wrap-up notice to the model,
   * so all that is left is the STOP: a detail returned once the next
   * generation would overflow n_ctx. Without a probed n_ctx or server usage
   * there is no evidence — no action.
   */
  private handleContextPressure(
    metrics: GenerationMetrics | undefined,
  ): string | undefined {
    const contextSize = this.options.getContextSize?.();
    const usage = contextUsage(metrics, contextSize);
    if (!usage || !contextSize) return undefined;
    const { used, percent } = usage;

    /*
     * The context warning to the model was REMOVED, with the
     * cost notice, for the same reason: host text at the tail steers the model
     * toward caution nobody asked for, and whether to keep going is the user's
     * call. Replayed evidence — the identical-call recovery
     * message at nine real stall points — showed exactly that drift, moving
     * the model from attempting an edit to reading more.
     *
     * One difference is worth recording, because it was argued and decided
     * rather than overlooked. Context is a PHYSICAL limit, not a budget: when
     * the window fills the turn is cut off regardless, and the warning was the
     * model's only chance to wrap up first. Cost is a choice, context is a
     * wall. The wall stays (the stop below), the nudge does not.
     */

    if (used < contextSize * CONTEXT_STOP_RATIO) return undefined;
    return (
      `context nearly exhausted: ${used}/${contextSize} tokens (${percent}%); ` +
      "another generation would overflow n_ctx"
    );
  }
}
