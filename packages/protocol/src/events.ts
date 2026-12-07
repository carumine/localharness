/**
 * Append-only transcript events.
 *
 * The transcript is the single source of truth for what happened in a turn:
 * UI rendering, telemetry and the context sent back to the model must all be
 * derived from these events, so they cannot disagree — a UI that shows
 * "done" while the transcript recorded a failure is the exact class of bug
 * this project exists to prevent.
 */

import type { ChatMessage } from "./messages.js";
import type { ToolOutcome } from "./outcome.js";
import type { PolicyDecision, ToolCallRequest } from "./tools.js";
import type { WorkspaceWarning } from "./warnings.js";

/** Why the host stopped a turn. Only the host emits this — never the model. */
export type StopReason =
  /** The model produced a final answer with no pending tool calls or promises. */
  | "completed"
  /**
   * The model stopped calling tools, but the provider cut the answer at the
   * output token limit (`finish_reason=length`). Not `completed`: the text the
   * user reads ends mid-sentence, and a truncated report recorded as finished
   * work is a success the host did not observe.
   */
  | "output_truncated"
  /** N consecutive tool failures without an intermediate success. */
  | "budget_repeated_failures"
  /** The same call (tool + identical arguments) repeated too many times. */
  | "budget_identical_calls"
  /** No longer emitted: the depth ceilings are gone. Kept so older transcripts replay. */
  | "budget_max_depth"
  /** The user cancelled the turn. */
  | "cancelled"
  /** Provider/transport error made continuing impossible. */
  | "provider_error"
  /** The host aborted a generation whose text degenerated into a verbatim loop. */
  | "degenerate_output"
  /** Continuing would overflow the server context window (n_ctx). */
  | "context_exhausted"
  /**
   * The turn cost more than any turn observed to end well, so the host
   * stopped it. Distinct from context_exhausted: the window was not full —
   * a read-edit-reread loop keeps occupancy low while the spend runs away.
   */
  | "budget_cost"
  /**
   * The model stopped calling tools while a blocking warning was still open
   * and the detector still found it. Not `completed`: the work is defective in
   * a way the host can name, so it must not be recorded as finished.
   */
  | "unresolved_warnings"
  /**
   * The turn kept spending without advancing: total failures across
   * interleaved successes, or generations that produced neither a change nor a
   * new observation. Distinct from the LoopBudget reasons, which count
   * CONSECUTIVE failures and byte-identical repeats; this one is the shape
   * those cannot see. Opt-in — see turn/stagnation.ts for why no ceiling here
   * has a default.
   */
  | "budget_stagnation";

interface EventBase {
  /** Monotonic sequence number within the session transcript. */
  seq: number;
  /** ISO-8601 timestamp. */
  timestamp: string;
}

/** Why the host asked a second, paid model for advice. */
export type AdvisorTrigger =
  | "manual"
  | "local_stop"
  | "verification_failed";

/**
 * The model/profile bound to a persisted chat at this point in its history.
 * Secrets and full endpoints are deliberately absent: this is audit metadata,
 * not configuration.
 */
export interface ChatProfileEvent extends EventBase {
  type: "chat_profile";
  profile: string;
  model?: string;
  location: "local" | "remote";
}

/**
 * A human-triggered undo — the CLI's `/undo`, or the Undo a client of the web
 * host sends (`POST /api/changes/undo`); a completed restore becomes host
 * context on replay.
 */
export interface WorkspaceUndoEvent extends EventBase {
  type: "workspace_undo";
  status: "restored" | "empty" | "conflict" | "failed";
  /**
   * Host commit that was reversed; absent when no undoable commit existed, and
   * for the web host, which restores its change journal rather than a commit.
   */
  commit?: string;
  /** Workspace-relative paths considered by the conditional restore. */
  paths: string[];
  detail: string;
}

/** A host-authored model input, distinct from something the human typed. */
export interface HostMessageEvent extends EventBase {
  type: "host_message";
  kind: "advisor_request" | "advisor_feedback";
  referenceId: string;
  text: string;
}

/**
 * Link the primary chat and the advisor chat. Written into both transcripts;
 * either side therefore explains where the paid call came from.
 */
export interface AdvisorRequestedEvent extends EventBase {
  type: "advisor_requested";
  role: "source" | "advisor";
  adviceId: string;
  sourceChatId: string;
  advisorChatId: string;
  primaryProfile: string;
  advisorProfile: string;
  trigger: AdvisorTrigger;
  reason: string;
  evidenceChars: number;
}

/** Advisor prose is attributed and remains advice, never verification. */
export interface AdvisorResponseEvent extends EventBase {
  type: "advisor_response";
  /** Both copies are legacy display/audit data and are never replayed to a model. */
  role: "source" | "advisor";
  adviceId: string;
  advisorProfile: string;
  advisorModel?: string;
  text: string;
  promptTokens?: number;
  completionTokens?: number;
}

export interface UserMessageEvent extends EventBase {
  type: "user_message";
  text: string;
  /**
   * Inline `data:` image URLs the user attached (e.g. pasted screenshots).
   * Persisted with the message so a resumed chat rebuilds the exact multimodal
   * turn and the UI redraws the same thumbnails — the transcript stays the
   * single source of truth. Absent for ordinary text-only messages.
   */
  images?: string[];
}

export interface AssistantTextEvent extends EventBase {
  type: "assistant_text";
  text: string;
}

/**
 * The provider's reasoning channel (`reasoning_content`) of one completed
 * generation, recorded for audit and failure analysis only when the profile
 * asks for it (`transcripts.reasoning: true`).
 *
 * Written right after the generation's `context_accounting` and before its
 * `assistant_text`, `generation_metrics` and `tool_call_proposed` events, and
 * linked to them by `generation`. It is a record, never an input: replay
 * skips it (a chat rebuilt on the same endpoint takes its reasoning from
 * `reasoning_replay`, never from here), and neither a compaction nor the
 * shared work history reads it. What the live session
 * sends back to the model is decided by the in-memory history alone and does
 * not change when this event is switched on.
 *
 * The text is masked with the secret rules before it is stored and bounded by
 * `transcripts.reasoningMaxBytes`; a cut keeps the head and the tail and says
 * so here. A generation aborted mid-stream (cancel, loop guard, transport)
 * leaves no event: only completed generations are recorded.
 */
export interface AssistantReasoningEvent extends EventBase {
  type: "assistant_reasoning";
  /** Same counter as `context_accounting.generation` and `generation_metrics.generation`. */
  generation: number;
  /** The reasoning as stored: masked, and cut when `truncated`. */
  text: string;
  /** UTF-8 bytes of the reasoning the provider sent, before masking and cutting. */
  originalBytes: number;
  /** True when the stored text is shorter than the masked reasoning. */
  truncated: boolean;
  /** Secret-looking values replaced by the masking rules. */
  redactions: number;
}

/**
 * The reasoning (`reasoning_content`) the assistant message of one generation
 * carries in the live provider history, byte for byte: not masked, not cut.
 *
 * It exists so that a chat rebuilt from its transcript (reopened from the
 * history, the host reloaded, the session permissions changed) sends the
 * provider the same prefix it already holds in its cache, instead of a history
 * without reasoning that llama-server reads again from the first divergence.
 * Written right after the generation's `assistant_reasoning` (when that one is
 * on) and before its `assistant_text`; for a non-empty reasoning, and with an
 * empty `text` for a message that has neither text nor calls (`bare`). Unlike
 * `assistant_reasoning`, which is an audit record and never an input, replay
 * reads this one, and only where the rebuild keeps the same endpoint: a
 * profile switch and an undo rebuild without it, as before. A reasoning in
 * which the secret patterns find something is not written here at all (see
 * `reasoning_withheld`). It follows `storage` (recording and encryption) like
 * every other event and never leaves the file (see isTranscriptOnlyEvent).
 */
export interface ReasoningReplayEvent extends EventBase {
  type: "reasoning_replay";
  /** Same counter as `context_accounting.generation`. */
  generation: number;
  text: string;
  /**
   * The message has neither text nor tool calls. A turn that closes on such a
   * generation keeps it in the live history, and replay has no other event to
   * rebuild it from: without it every later reminder position would be off by
   * one.
   */
  bare?: true;
}

/**
 * The reasoning of one generation was not written to `reasoning_replay`:
 * `secret` when the secret patterns found something in it, `disabled` when the
 * host switched the record off (`LOCALHARNESS_REASONING_REPLAY=0`). A rebuild
 * gives that message no reasoning, so the provider's cached prefix ends there,
 * once; `history_rebuilt.reasoningWithheld` counts these messages.
 */
export interface ReasoningWithheldEvent extends EventBase {
  type: "reasoning_withheld";
  /** Same counter as `context_accounting.generation`. */
  generation: number;
  reason: "secret" | "disabled";
  /** As in `reasoning_replay`: the message has neither text nor calls. */
  bare?: true;
}

/**
 * A host reminder envelope placed in the provider-bound history: where it
 * stands and what it says. The envelope never enters canonical history, so a
 * rebuilt chat needs this event to put every reminder back at its position and
 * keep the provider's cached prefix. Written just before the generation's
 * `context_accounting`, only when a new reminder is placed.
 */
export interface ReminderPlacedEvent extends EventBase {
  type: "reminder_placed";
  /** Same counter as `context_accounting.generation`. */
  generation: number;
  /** Position in the provider history, the system message included. */
  index: number;
  text: string;
}

/**
 * The orchestrator was rebuilt from the transcript: why, on which surface, and
 * what the rebuilt history carries. A trace of the fluency cost: a rebuild
 * without reasoning or reminders sends a prefix the provider has not cached.
 */
export interface HistoryRebuiltEvent extends EventBase {
  type: "history_rebuilt";
  surface: "cli" | "web" | "vscode";
  /**
   * `reopen`: a stored chat opened again; `reload`: the host restarted on the
   * chat it had; `permission_mode` / `ssh_policy`: a session policy changed
   * mid-chat; `profile_switch` and `undo`: rebuilt without reasoning, as before.
   * Any cause toward an endpoint outside the user's network is not exact.
   */
  cause: "reopen" | "reload" | "permission_mode" | "ssh_policy" | "profile_switch" | "undo";
  /**
   * Whether recorded reasoning and reminder placements were restored: only
   * toward an endpoint on this machine or the user's own network.
   */
  exact: boolean;
  /** Messages of the rebuilt history, the system message excluded. */
  messageCount: number;
  /** Assistant messages of the rebuilt history that carry reasoning. */
  reasoningMessages: number;
  /** UTF-8 bytes of that reasoning. */
  reasoningBytes: number;
  /**
   * Assistant messages rebuilt without the reasoning they were sent with
   * (`reasoning_withheld`): the cached prefix ends at the first of them.
   */
  reasoningWithheld: number;
  /** Reminder envelopes put back at their positions. */
  reminders: number;
}

/**
 * Events that exist only to rebuild a chat from its own file and never leave
 * it: not to a page, a webview, an HTTP reader or a mirror. `reasoning_replay`
 * holds the raw reasoning, unmasked and possibly megabytes long.
 */
export function isTranscriptOnlyEvent(event: TranscriptEvent): boolean {
  return event.type === "reasoning_replay" || event.type === "reasoning_withheld";
}

/**
 * The form of an event that may leave the file. A reader that counts events
 * (the mirror hub acknowledges by position) gets the same number of events,
 * with the content of the transcript-only ones taken out; a reader that only
 * shows them filters with isTranscriptOnlyEvent and maps the rest through
 * here. Either way the messages a compaction kept verbatim
 * (`context_handoff.keptMessages`) leave without their raw reasoning.
 */
export function outsideTranscriptView(event: TranscriptEvent): TranscriptEvent {
  if (event.type === "reasoning_replay") return event.text === "" ? event : { ...event, text: "" };
  if (event.type === "context_handoff" && event.keptMessages?.some((message) => "reasoning_content" in message)) {
    return {
      ...event,
      keptMessages: event.keptMessages.map((message) => {
        if (!("reasoning_content" in message)) return message;
        const { reasoning_content: _reasoning, ...rest } = message;
        return rest;
      }),
    };
  }
  return event;
}

/**
 * A request a person addressed to the profile's image service, not to the chat
 * model.
 *
 * Its own event rather than a `user_message`, because a `user_message` is by
 * definition something the model was shown: replay folds every one of them
 * back into the provider history. This exchange never involved the model, so
 * replay passes over it — a resumed chat must not present the model with a
 * question it was never asked, nor charge its context for a photograph it was
 * never meant to look at.
 */
export interface ImageRequestEvent extends EventBase {
  type: "image_request";
  /** Pairs the request with the `image_result` that answers it. */
  requestId: string;
  /** What to draw, or what to change in the attached pictures. */
  prompt: string;
  /**
   * Inline `data:` URLs of the pictures to edit, persisted for the reason
   * `user_message` gives: the UI redraws the same thumbnails from the
   * transcript alone. Absent when the request asks for a new picture.
   */
  images?: string[];
}

/**
 * What the image service answered. Emitted by the host, once per request.
 *
 * `succeeded` carries a `path` and nothing else does: the host wrote the
 * picture into the session's storage before saying so, which is the rule a tool
 * outcome follows — success is something the host observed, not something a
 * service reported.
 */
export interface ImageResultEvent extends EventBase {
  type: "image_result";
  requestId: string;
  status: "succeeded" | "failed" | "cancelled";
  /** Storage-relative path of the picture. Present exactly when it succeeded. */
  path?: string;
  /** Pixel size of the stored picture, as read from its own header. */
  width?: number;
  height?: number;
  /** Wall time the request took, milliseconds. */
  elapsedMs: number;
  /** Why it did not succeed, in words safe to show. Absent on success. */
  detail?: string;
}

/**
 * The host rejected a false completion and asked the model to continue the
 * SAME human turn. Persisting the exact provider-facing message keeps replay
 * byte-faithful without misrepresenting it as something the user typed.
 */
export interface TurnContinuationEvent extends EventBase {
  type: "turn_continuation";
  reason:
    | "malformed_tool_call"
    | "degenerate_output"
    | "post_edit_review"
    | "patch_failure"
    | "inspection_progress"
    | "unresolved_warnings"
    /** A tool had something the answer may rest on and the model never saw. */
    | "pending_tool_notice"
    /** The generation ended with no visible text and no tool call. */
    | "empty_answer";
  /** Consecutive no-tool continuation number within the current turn. */
  attempt: number;
  /** Exact user-role envelope inserted by the host for the next generation. */
  message: string;
  /**
   * Structured evidence for an identical-call recovery. Kept beside the
   * provider-facing message so reports can diagnose the loop without parsing
   * prose or reopening the full transcript.
   */
  identicalCall?: {
    tool: string;
    arguments: Record<string, unknown>;
    detail: string;
    /** Bounded rendering of the most recent successful identical outcome. */
    cachedOutcome?: string;
  };
  /** Structured evidence for a recovery after repeated invalid patches. */
  patchFailure?: {
    code: string;
    detail: string;
    consecutiveFailures: number;
  };
}

/**
 * The host collapsed exact duplicate tool calls inside ONE assistant message.
 *
 * Exactly one aggregated event per generation, never one per dropped copy:
 * recording each duplicate would rebuild the very flood this guard exists to
 * stop. The kept calls keep their own proposed/finished pairs, so the counts
 * here are the only trace the dropped copies ever existed.
 */
export interface ToolCallsDeduplicatedEvent extends EventBase {
  type: "tool_calls_deduplicated";
  /** Tool calls the provider returned in that single assistant message. */
  received: number;
  /** Distinct calls kept, in the order the model first proposed them. */
  unique: number;
  /** Exact repeats dropped before policy, execution and transcript. */
  dropped: number;
  /** Tools that lost at least one copy, in first-appearance order. */
  tools: string[];
}

/**
 * The host capped how many distinct tool calls one assistant message may
 * request. Counted AFTER the duplicate collapse, so a repeated call spends one
 * slot: `tool_calls_deduplicated` and this event measure different failures
 * and are never merged.
 *
 * The dropped calls are not queued: the model may ask for them again in the
 * next generation, with the kept outcomes already in front of it.
 */
export interface ToolCallsTruncatedEvent extends EventBase {
  type: "tool_calls_truncated";
  /** Distinct calls that survived deduplication. */
  receivedUnique: number;
  /** Calls kept, in the order the model proposed them. */
  kept: number;
  /** Calls dropped for being past the ceiling. */
  dropped: number;
  /** The ceiling in force (agent.maxToolCallsPerGeneration). */
  limit: number;
  /** Tools that lost at least one call, in first-appearance order. */
  tools: string[];
}

/** One bounded compiler/language-server finding introduced by a mutation. */
export interface ChangeDiagnostic {
  /** Workspace-relative path, normalized by the host. */
  file: string;
  message: string;
  severity: "error";
  range: {
    start: { line: number; character: number };
    end: { line: number; character: number };
  };
  source?: string;
  code?: string | number;
}

/**
 * Host-owned semantic verification after a successful filesystem mutation.
 * `message` is the exact provider-facing envelope persisted for replay when
 * new errors require another model generation.
 */
export interface ChangeDiagnosticsEvent extends EventBase {
  type: "change_diagnostics";
  callId: string;
  status: "clean" | "errors" | "unavailable" | "skipped";
  files: string[];
  diagnostics: ChangeDiagnostic[];
  detail: string;
  /** Correction prompt number within the current human turn. */
  attempt?: number;
  maxAttempts: number;
  /** Exact host message appended to provider history, when present. */
  message?: string;
}

export type PlanItemStatus = "pending" | "in_progress" | "done";

export interface PlanItem {
  /** Stable within one plan so renderers can update rows in place. */
  id: string;
  title: string;
  status: PlanItemStatus;
}

export interface PlanSnapshot {
  revision: number;
  items: PlanItem[];
  explanation?: string;
}

/** Complete immutable snapshot; later revisions never mutate older events. */
export interface PlanUpdatedEvent extends EventBase, PlanSnapshot {
  type: "plan_updated";
}

/** Performance/usage numbers for one generation (one model round-trip). */
export interface GenerationMetrics {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  /** Decode speed reported by the server, or wall-clock fallback. */
  tokensPerSecond?: number;
  /** Prompt processing speed reported by the server. */
  promptTokensPerSecond?: number;
  /** Time to first streamed token, ms. */
  firstTokenMs?: number;
  /** Whole generation wall time, ms. */
  elapsedMs?: number;
  /**
   * Server-reported prompt plus decode time, ms. Unlike elapsedMs this omits
   * client/network/queue overhead. Absent when the provider exposes no model
   * clock; absent must never be treated as zero.
   */
  modelTimeMs?: number;
  /** Server context window (n_ctx), when the host probed it. */
  contextSize?: number;
  /**
   * Prompt tokens the server reused from its prefix cache, and the ones it
   * actually had to prefill. Kept apart from promptTokens on purpose: a
   * cache-hit token still occupies a context position and is still billed by
   * a remote endpoint, so window occupancy and prefill cost are different
   * quantities and summing them hides exactly what we are measuring.
   *
   * Absent when the endpoint does not report them. llama.cpp and ik_llama
   * expose cache counts through different OpenAI-compatible response fields.
   * Absent is not zero: a report must say "unknown", never "no reuse".
   */
  cachedPromptTokens?: number;
  processedPromptTokens?: number;
}

export interface GenerationMetricsEvent extends EventBase {
  type: "generation_metrics";
  /** Session-local model round-trip, present on transcripts written after Q1. */
  generation?: number;
  metrics: GenerationMetrics;
}

/** Byte contribution of the stable blocks composing the system message. */
export interface SystemPromptSourceBytes {
  /** Configured host-owned system prompt, excluding workspace additions. */
  baseSystemPrompt: number;
  /** Rendered LOCALHARNESS.md block, including provenance markers. */
  projectInstructions: number;
  /** Host-owned workspace root and execution-scope block. */
  workspaceContext: number;
  /** Memory index block from earlier sessions; absent when memory is off. */
  memory?: number;
  /** How and when to publish artifacts; absent when artifacts are off. */
  artifacts?: number;
}

/** UTF-8 bytes grouped by OpenAI message role. */
export interface MessageRoleBytes {
  system: number;
  user: number;
  assistant: number;
  tool: number;
}

/**
 * Local, content-free accounting of one exact provider-bound context.
 *
 * Values are deterministic UTF-8 byte counts, not token estimates. Provider
 * token usage remains in the correlated `generation_metrics` event. Tool
 * names are already transcript audit identifiers; prompts, arguments,
 * observations, paths and attachment contents are deliberately absent.
 */
export interface ContextAccountingEvent extends EventBase {
  type: "context_accounting";
  /** Monotonic within this live chat session, including failed round-trips. */
  generation: number;
  /** Monotonic within the current human turn; resets to one on the next turn. */
  turnGeneration: number;
  /** Canonical history items before provider projection. */
  historyMessageCount: number;
  /** Projected history items before transient provider-only messages. */
  providerHistoryMessageCount: number;
  /** Exact provider-bound message count, including transient host messages. */
  messageCount: number;
  /** UTF-8 bytes of JSON.stringify(messages). */
  messagesBytes: number;
  /** Sum of each serialized message, grouped by role (array punctuation excluded). */
  messageBytesByRole: MessageRoleBytes;
  /** UTF-8 bytes of message content grouped by role. */
  contentBytesByRole: MessageRoleBytes;
  /** Assistant content bytes, excluding reasoning and tool-call JSON. */
  assistantTextBytes: number;
  /** Assistant reasoning_content bytes, excluding its JSON envelope. */
  assistantReasoningBytes: number;
  /** UTF-8 bytes of JSON.stringify(tool_calls) across assistant messages. */
  assistantToolCallBytes: number;
  /** Raw UTF-8 bytes of assistant tool-call argument strings. */
  toolArgumentBytes: number;
  /** Raw argument bytes grouped by the called tool name. */
  toolArgumentBytesByTool: Record<string, number>;
  /** UTF-8 bytes of the complete system-message content. */
  systemPromptBytes: number;
  /** Stable source blocks; omitted for hosts that supplied an opaque prompt. */
  systemPromptSources?: SystemPromptSourceBytes;
  /** Content bytes of provider-only messages such as the tail reminder. */
  transientHostMessageBytes: number;
  /** Bytes of inline image data URLs; already included in user content totals. */
  imagePayloadBytes: number;
  toolCount: number;
  /** UTF-8 bytes of JSON.stringify(tools). */
  toolSchemaBytes: number;
  /**
   * UTF-8 bytes of JSON.stringify(tool) for each tool actually sent to the
   * provider, keyed by tool name in stable (locale-sorted) order. Only the
   * provider-visible catalog appears: a tool hidden by routing is absent.
   *
   * The per-tool values exclude the array delimiters and commas that
   * `toolSchemaBytes` includes, so they need NOT sum to `toolSchemaBytes`;
   * the difference is exactly the `[`, `]` and separator bytes. Names are
   * transcript audit identifiers — no description or schema payload is
   * copied into the event.
   */
  toolSchemaBytesByTool: Record<string, number>;
  /** UTF-8 bytes of JSON.stringify({ messages, tools }). */
  requestContextBytes: number;
  /** Tool-message content bytes, excluding their JSON envelope. */
  toolObservationBytes: number;
  /** Observation bytes attributed through assistant tool-call ids. */
  toolObservationBytesByTool: Record<string, number>;
  /** Tool observation bytes whose originating call is absent from history. */
  unattributedToolObservationBytes: number;
  /** JSONL bytes already represented by the append-only transcript. */
  transcriptBytesBefore: number;
}

/**
 * One deliberate rewrite boundary in the provider projection. Canonical
 * history is untouched: historical reasoning may be omitted only from the
 * provider-bound projection.
 */
export interface ContextEpochEvent extends EventBase {
  type: "context_epoch";
  epoch: number;
  /** Last completed generation before the rewritten provider request. */
  generation: number;
  reason: "context_pressure";
  /** Canonical message count covered by this epoch. */
  reasoningCutoffMessageCount: number;
  reasoningMessagesRemoved: number;
  reasoningBytesRemoved: number;
  /** Exact UTF-8 JSON bytes reclaimed from the provider-bound history. */
  reclaimedContextBytes: number;
  /** Configured floor that made invalidating the provider prefix worthwhile. */
  minimumReclaimBytes: number;
  promptTokens: number;
  completionTokens: number;
  contextSize: number;
  usedTokens: number;
  triggerRatio: number;
}

/**
 * The conversation continued in a fresh context.
 *
 * Unlike an epoch, this replaces the provider history outright: every later
 * generation sees the system message and `message` — the handoff the host
 * composed from a note the model wrote plus facts the host recorded — and
 * nothing that came before. The canonical record of what came before stays in
 * the transcript above this event; replay honours the replacement.
 *
 * A compaction (`style: "compact"`) is the same replacement with more kept:
 * the summary is a detailed one, `message` also carries the current text of
 * recently used files read from disk at that moment, and `keptMessages` — the
 * most recent part of the conversation, verbatim — follow it.
 */
export interface ContextHandoffEvent extends EventBase {
  type: "context_handoff";
  /** 1-based count of handoffs in this session. */
  handoff: number;
  /**
   * Why now: the window crossed the trigger after a tool batch, it reached
   * the hard stop and the handoff replaced the stop, it was already past
   * the trigger when a new human turn began, the provider refused a
   * request as larger than its window before any of those could be measured,
   * or the user asked for it (`/compact`).
   */
  reason:
    | "context_pressure"
    | "context_exhausted"
    | "turn_start"
    | "provider_rejected"
    | "manual";
  /** Absent on transcripts written before compaction existed: a handoff. */
  style?: "handoff" | "compact";
  /** What the user asked the summary to keep in particular (`/compact <focus>`). */
  focus?: string;
  /**
   * The most recent provider messages, kept verbatim after `message`. Copied
   * rather than referenced, so replay rebuilds exactly what the provider saw.
   */
  keptMessages?: ChatMessage[];
  /** Workspace paths whose current text `message` carries. */
  restoredFiles?: string[];
  /**
   * Occupancy at the last generation that completed. On `provider_rejected`
   * that is the measurement the refused request overtook — below the trigger,
   * or 0 when no generation had completed in this session.
   */
  usedTokens: number;
  /** The window; on `provider_rejected`, the one the provider stated if it did. */
  contextSize: number;
  /** Tokens the provider counted in the request it refused, when it said. */
  requestTokens?: number;
  triggerRatio: number;
  /** "model" when the model wrote the note; "host" when only host facts were available. */
  noteSource: "model" | "host";
  /**
   * Why the model's first answer was not accepted as the note, when it was
   * not. With `noteSource: "model"` the second attempt produced the note in
   * use; with "host" neither did.
   */
  noteRejected?: string;
  /** Provider history the fresh context no longer carries. */
  removedMessages: number;
  removedBytes: number;
  /** The user message the fresh context starts from, exactly as sent. */
  message: string;
}

/**
 * The provider-visible tool catalog was fixed for this session.
 *
 * Written once, before the first generation, and never again: the tool schema
 * sits at the head of every prompt, so a catalog that changed mid-session
 * would invalidate the reusable prefix. The event exists so a transcript can
 * answer "which tools could the model even see here?" without re-deriving it
 * from the profile that happened to be active.
 *
 * Content-free: group names come from the profile, and the message that
 * activated them is never copied here.
 */
export interface ToolRoutingResolvedEvent extends EventBase {
  type: "tool_routing_resolved";
  /** Tools the host registered, including the host-owned plan tool. */
  catalogToolCount: number;
  /** Tools actually advertised to the provider. */
  visibleToolCount: number;
  /** Conditional groups the opening request activated, in profile order. */
  activatedGroups: string[];
}

/**
 * One tool observation entered the provider history in a narrowed form.
 *
 * This is a FIRST-EMISSION record, not a rewrite: the paired
 * `tool_call_finished` above it still carries the complete outcome, and no
 * message the provider had already seen was touched. It exists so the saving
 * can be attributed per tool and per stream in an A/B — a projection that
 * reclaims little while costing recall must be visible as such.
 *
 * Content-free by construction: tool name, stream names and byte/line counts
 * only. No elided text, no path and no argument is copied here.
 */
export interface ObservationProjectedEvent extends EventBase {
  type: "observation_projected";
  callId: string;
  /** Tool whose observations were narrowed. */
  tool: string;
  /** Streams that were actually narrowed, in first-appearance order. */
  sources: ("stdout" | "stderr")[];
  /** Configured per-tool ceiling, in UTF-8 bytes, that produced this cut. */
  budgetBytes: number;
  /** UTF-8 bytes of the observation text before projection. */
  originalBytes: number;
  /** UTF-8 bytes of the observation text the provider receives. */
  projectedBytes: number;
  /** originalBytes - projectedBytes; always positive when this event exists. */
  reclaimedBytes: number;
  /** Lines dropped from the middle of the projected observations. */
  elidedLines: number;
}

/**
 * One tool result entered — or was put back into — the provider history cut
 * to a byte ceiling.
 *
 * `context_share` is the first emission: the result alone was larger than the
 * share of the context window one result may take, so the provider never saw
 * more than the kept head and tail. `provider_rejected` is the one rewrite the
 * host allows itself: the provider refused the request that carried the
 * result, so nothing the provider holds in its cache is touched by cutting it
 * before the request is sent again.
 *
 * The paired `tool_call_finished` keeps the complete outcome. Replay applies
 * the same cut from `capBytes`, so a resumed chat rebuilds the bytes the
 * provider received without knowing the window the session ran against.
 *
 * Content-free: tool name and byte counts only.
 */
export interface ToolResultCappedEvent extends EventBase {
  type: "tool_result_capped";
  callId: string;
  tool: string;
  reason: "context_share" | "provider_rejected";
  /** Ceiling, in UTF-8 bytes, for the whole tool message. */
  capBytes: number;
  /** UTF-8 bytes of the tool message before the cut. */
  originalBytes: number;
  /** UTF-8 bytes of the tool message the provider receives. */
  cappedBytes: number;
}

export interface ToolCallProposedEvent extends EventBase {
  type: "tool_call_proposed";
  request: ToolCallRequest;
}

export interface ToolCallPolicyEvent extends EventBase {
  type: "tool_call_policy";
  callId: string;
  decision: PolicyDecision;
}

export interface ToolCallStartedEvent extends EventBase {
  type: "tool_call_started";
  callId: string;
}

export interface ToolCallFinishedEvent extends EventBase {
  type: "tool_call_finished";
  callId: string;
  outcome: ToolOutcome;
}

/**
 * The degeneration watchdog fired: a channel had collapsed into repeating
 * itself and the generation was aborted.
 *
 * Emitted for every hit, including one the turn then recovers from, and it
 * carries the inspected window VERBATIM. Without that text the archive holds
 * only the detector's verdict, so nobody can ask the question the thresholds
 * depend on — would a different threshold have spared this generation, and
 * would it still have caught the incident the detector exists for? In one
 * archive, all 30 hits carried a verdict and no evidence, which is
 * why the per-channel relaxation the code already names cannot be calibrated.
 *
 * The tail is bounded by the detector's own window (8 KiB text, 16 KiB tool
 * arguments) and never re-enters the model context: the transcript is the
 * audit log, and the aborted generation contributed no assistant message.
 */
export interface DegenerationDetectedEvent extends EventBase {
  type: "degeneration_detected";
  /** Which stream repeated itself; absent only if a host feeds a bare detector. */
  channel?: "content" | "reasoning" | "tool_arguments";
  /** Exact periodic output. */
  kind: "verbatim";
  /** Length in chars of the repeating block. */
  period: number;
  /** Copies OBSERVED, not the threshold that was required. */
  repeats: number;
  /** Total chars of the periodic region. */
  span: number;
  /** Whether the turn had an allowance left to retry after this hit. */
  recovered: boolean;
  /** The detector's inspected window at the moment of the hit, verbatim. */
  tail: string;
}

/**
 * A generation failed for a reason a retry can outlast — a dropped connection,
 * a stalled stream, HTTP 429/502/503/504 — and the host sent the same request
 * again after `delayMs`. Not a `turn_continuation`: nothing was added to the
 * conversation, so replay must not rebuild a message from it, and the failed
 * generation contributed no assistant message to undo.
 */
export interface ProviderRetryEvent extends EventBase {
  type: "provider_retry";
  /** Retries in a row, this one included. */
  attempt: number;
  /** The allowance it was charged against. */
  maxAttempts: number;
  /** The provider's error code, e.g. PROVIDER_NETWORK or PROVIDER_STALLED. */
  code: string;
  /** HTTP status, when the endpoint answered with one. */
  status?: number;
  /** How long the host waited before sending the request again. */
  delayMs: number;
  /** The failure as the transport reported it, bounded like the stop detail. */
  detail: string;
}

export interface TurnStoppedEvent extends EventBase {
  type: "turn_stopped";
  reason: StopReason;
  /** Host-authored explanation shown to the user. */
  detail: string;
}

/**
 * A detector found a defect in a change that had just been verified.
 *
 * The event is emitted once per warning identity per turn, at the revision
 * where it was first seen, so a re-check that keeps finding the same problem
 * does not fill the transcript with copies of it.
 */
export interface WarningOpenedEvent extends EventBase {
  type: "warning_opened";
  warning: WorkspaceWarning;
  /** Verified workspace mutations in this turn when the warning was raised. */
  revision: number;
  /** The call whose outcome carried it, when it came from a tool. */
  callId?: string;
}

/**
 * The detector was run again after a later change and no longer finds it.
 *
 * Only this closes a warning. Assistant text that repeats the warning back,
 * a passing verifier, or a second edit "meant to fix it" close nothing: the
 * 09/08 failure is precisely a model that answered the easy question.
 */
export interface WarningResolvedEvent extends EventBase {
  type: "warning_resolved";
  warningId: string;
  /** Revision at which the re-check stopped finding it. */
  revision: number;
}

/**
 * A human decided to keep a change the detector still objects to.
 *
 * The warning is not resolved and the event never claims it is. It records
 * that someone with the authority to accept the defect did so, which is the
 * only other way a turn carrying a blocking warning is allowed to end.
 */
export interface WarningAcknowledgedEvent extends EventBase {
  type: "warning_acknowledged";
  warningId: string;
  /** Who accepted it and why, as reported by the host. */
  detail: string;
}

/** The kinds of a shared work history entry. */
export type HistoryEntryType =
  | "session"
  | "decision"
  | "result"
  | "measurement"
  | "problem"
  | "procedure";

/** One entry of the shared work history, as this chat wrote it. */
export interface HistoryEntryRecord {
  /** Idempotency key: the chat, the trigger and the position. */
  uid: string;
  type: HistoryEntryType;
  title: string;
  text: string;
  /** Proposed category (area/project/technology); the service may correct it. */
  category?: string;
  /** ISO-8601. */
  date: string;
}

/**
 * Entries of the shared work history written for this chat: when it ended,
 * or from the summary of a compaction. The transcript is where they are kept
 * first — they follow its recording and encryption — and `destination` says
 * whether they were also queued for the history service (`history.share`).
 * Never replayed to a model.
 */
export interface HistoryEntriesEvent extends EventBase {
  type: "history_entries";
  trigger: "close" | "compaction";
  /** "model": asked for at the end; "summary": from the compaction summary; "host": the fallback. */
  source: "model" | "summary" | "host";
  destination: "shared" | "local";
  entries: HistoryEntryRecord[];
  /** Why the model's entries were not used, when source is "host". */
  detail?: string;
}

export type TranscriptEvent =
  | ChatProfileEvent
  | WorkspaceUndoEvent
  | HostMessageEvent
  | AdvisorRequestedEvent
  | AdvisorResponseEvent
  | UserMessageEvent
  | AssistantTextEvent
  | AssistantReasoningEvent
  | ReasoningReplayEvent
  | ReasoningWithheldEvent
  | ReminderPlacedEvent
  | HistoryRebuiltEvent
  | ImageRequestEvent
  | ImageResultEvent
  | TurnContinuationEvent
  | ToolCallsDeduplicatedEvent
  | ToolCallsTruncatedEvent
  | ChangeDiagnosticsEvent
  | PlanUpdatedEvent
  | ContextAccountingEvent
  | ContextEpochEvent
  | ContextHandoffEvent
  | ToolRoutingResolvedEvent
  | ObservationProjectedEvent
  | ToolResultCappedEvent
  | GenerationMetricsEvent
  | ToolCallProposedEvent
  | ToolCallPolicyEvent
  | ToolCallStartedEvent
  | ToolCallFinishedEvent
  | TurnStoppedEvent
  | DegenerationDetectedEvent
  | ProviderRetryEvent
  | WarningOpenedEvent
  | WarningResolvedEvent
  | WarningAcknowledgedEvent
  | HistoryEntriesEvent;
