/**
 * The contract between a host and the turn orchestrator: the functions a host
 * injects, and the options one chat session is configured with. Everything here
 * is a declaration — no behavior — so the pipeline a host has to satisfy can be
 * read in one place.
 */

import type { TurnCostLimits } from "./cost.js";
import type { SessionCost } from "./sessionCost.js";
import type {
  ChatMessage,
  GenerationMetrics,
  PlanSnapshot,
  PolicyDecision,
  RawExecution,
  StopReason,
  SystemPromptSourceBytes,
  ToolAdapter,
  ToolCallRequest,
  ToolDefinition,
  ToolOutcome,
  ToolSpec,
  WorkspaceWarning,
} from "@localharness/protocol";
import type { LoopBudgetConfig } from "../budget.js";
import type { LspSelfCorrection } from "../selfCorrection.js";
import type { Transcript } from "../transcript.js";
import type { TranscriptReasoningPolicy } from "../reasoningRecord.js";
import type { PlacedReminder } from "../tailReminder.js";
import type { ObservationProjectionPolicy } from "./observationProjection.js";
import type { StagnationLimits } from "./stagnation.js";

/** Provider-agnostic generation function (implemented by an adapter app). */
export interface GenerateResult {
  message: ChatMessage;
  finishReason: string;
  /** Optional usage/performance numbers; recorded as a transcript event. */
  metrics?: GenerationMetrics;
  /**
   * The readable reasoning of this generation, for the transcript record, when
   * it differs from `message.reasoning_content` (a provider that keeps opaque
   * replay data there). Absent means `message.reasoning_content` is the
   * reasoning; an empty string means there is none to record.
   */
  reasoning?: string;
}

export type GenerateFn = (
  messages: ChatMessage[],
  tools: ToolDefinition[],
  /** Host cancellation; adapters should forward it to their transport. */
  signal?: AbortSignal,
) => Promise<GenerateResult>;

/**
 * Build the provider-bound history without mutating canonical chat state.
 * Context accounting observes the returned messages, so every host and future
 * context compiler share one measurable projection seam.
 */
export type PrepareProviderMessagesFn = (
  messages: ChatMessage[],
) => ChatMessage[];

/** Experimental, host-owned trigger for deterministic provider projection epochs. */
export interface ContextEpochPolicy {
  /** Emergency occupancy threshold (0.90 <= ratio < 0.95). */
  triggerRatio: number;
  /**
   * Do not invalidate the reusable provider prefix for a smaller reclaim.
   * Required because a useful value depends on the model, window and runtime.
   */
  minimumReclaimBytes: number;
  /** Never rewrite before this session generation. */
  minimumGeneration?: number;
  /** Minimum generations between rewrites after the first one (default 64). */
  minimumGenerationGap?: number;
}

/**
 * Continue in a fresh context before the window fills (see
 * turn/contextHandoff.ts). Opt-in per profile: the conversation the model sees
 * is replaced, so a session only does it when its profile asks.
 */
export interface ContextHandoffPolicy {
  /** Occupancy after which the next safe checkpoint hands off (0.25 <= ratio < 0.95). */
  triggerRatio: number;
  /**
   * "handoff" (default): a short note and host facts, nothing else kept.
   * "compact": a detailed summary, the current text of recently used files
   * and the most recent messages verbatim (see turn/contextHandoff.ts).
   */
  style?: ContextHandoffStyle;
  /** compact: share of the window the verbatim recent messages may take (default 0.1). */
  keepRecentRatio?: number;
  /** compact: share of the window the current text of recent files may take (default 0.1, 0 = none). */
  restoreRatio?: number;
}

export type ContextHandoffStyle = "handoff" | "compact";

/**
 * Experimental, deterministic tool-catalog routing (P1A). An opt-in allowlist
 * that narrows ONLY the provider-visible schema for the whole session: the
 * host registry, admission policy, approval flow and mutation verification
 * keep the full catalog, so a hidden tool stays executable but is simply never
 * advertised to the model.
 *
 * The selection is static and resolved once per orchestrator. It must not
 * change between generations: re-shaping the tool schema inside the reusable
 * prefix would invalidate the KV cache, which is exactly the cost this feature
 * exists to avoid. Order always follows the host catalog, never the allowlist,
 * and no tool is added or removed mid-generation.
 */
export interface ToolRoutingPolicy {
  /**
   * Names of the tools the provider may see. Required and non-empty when
   * routing is enabled; duplicates and names absent from the host catalog are
   * rejected explicitly, never silently dropped or substituted.
   *
   * This is the BASE catalog: it is visible in every session regardless of
   * which groups activate, which is what makes "the tool the work needs is
   * always reachable" a property of the configuration rather than a hope
   * about the trigger words.
   */
  include: readonly string[];
  /**
   * Optional groups added to the base catalog when the session's opening
   * request mentions one of their trigger words (P1, step 3: load extra tool
   * groups only when the task needs them).
   *
   * Two rules make this safe rather than clever. The selection is DETERMINISTIC
   * — literal, case-insensitive, whole-word matching done by the host, never a
   * free summary produced by the model. And it is resolved ONCE, before the
   * first generation of the session, then frozen: a group that appeared later
   * would re-shape the tool schema inside the reusable prefix and invalidate
   * the whole KV cache, which costs far more than the schema bytes it saves.
   */
  groups?: readonly ToolRoutingGroup[];
}

/** One conditional slice of the catalog, activated by the opening request. */
export interface ToolRoutingGroup {
  /** Audit label recorded in the transcript; never sent to the provider. */
  name: string;
  /** Tools added to the base catalog when this group activates. */
  include: readonly string[];
  /**
   * Literal trigger words. Matched case-insensitively against the opening
   * user message, on word boundaries, so "git" does not fire on "legitimate".
   * A group whose words are absent stays hidden for the whole session — its
   * tools remain registered, executable and reachable by exact name, they are
   * simply never advertised.
   */
  when: readonly string[];
}

/** Host policy hook; the default allows readonly tools and asks otherwise. */
export type PolicyFn = (
  request: ToolCallRequest,
  spec: ToolSpec | undefined,
) => PolicyDecision | Promise<PolicyDecision>;

/** Host confirmation hook for `needs_confirmation` rulings (e.g. CLI y/N). */
export type ConfirmFn = (
  request: ToolCallRequest,
  spec: ToolSpec,
) => Promise<boolean>;

/** Capture host-specific state before an allowed tool mutates the workspace. */
export type BeforeExecuteFn = (
  request: ToolCallRequest,
  spec: ToolSpec,
) => Promise<unknown>;

/** Pause after verification so the host can accept, undo or amend the outcome. */
export type ReviewOutcomeFn = (
  request: ToolCallRequest,
  spec: ToolSpec,
  outcome: ToolOutcome,
  prepared: unknown,
  /** Private executor evidence (hashes/snapshots), never provider-visible. */
  raw: RawExecution,
) => Promise<ToolOutcome>;

/** Normalize model-produced arguments before they become transcript truth. */
export type NormalizeArgumentsFn = (
  toolName: string,
  arguments_: Record<string, unknown>,
) => Record<string, unknown> | Promise<Record<string, unknown>>;

/**
 * Ask the detectors whether warnings they raised earlier are still true, and
 * answer with the ids that ARE. Absence is what closes a warning, so a check
 * that could not run must return every id it was given: reporting an empty
 * list would clear the board on the strength of not having looked.
 */
export type RecheckWarningsFn = (
  warnings: readonly WorkspaceWarning[],
) => Promise<readonly string[]>;

/**
 * Offer a human the only decision that ends a turn with a blocking warning
 * still open. Returning a string records it as accepted, with that string as
 * the reason; returning undefined means nobody accepted anything, which is
 * also what a host without a user to ask must return.
 */
export type AcknowledgeWarningFn = (
  warning: WorkspaceWarning,
) => Promise<string | undefined>;

export interface OrchestratorOptions {
  generate: GenerateFn;
  /** Optional projection of canonical history before provider-only messages. */
  prepareProviderMessages?: PrepareProviderMessagesFn;
  /** Opt-in until benchmark evidence supports a product default. */
  contextEpoch?: ContextEpochPolicy;
  /** Fresh-context handoff near the context limit; undefined disables it. */
  contextHandoff?: ContextHandoffPolicy;
  /**
   * Opt-in deterministic catalog routing. Absent (or `enabled: false` in the
   * profile, which resolves to absent) keeps the full catalog visible to the
   * provider, in its original order and serialization.
   */
  toolRouting?: ToolRoutingPolicy;
  /**
   * Opt-in first-emission compaction of heavy tool observations (P2). Absent
   * keeps every observation verbatim. A host that resumes a stored chat must
   * pass the SAME policy to `historyFromEvents`, or the rebuilt history will
   * not match the bytes the provider originally saw.
   */
  observationProjection?: ObservationProjectionPolicy;
  /**
   * The share of the context window one tool result may take (see
   * turn/resultCap.ts). Needs `getContextSize`; absent or 0 keeps every
   * result whole, as before. Hosts pass `agent.toolResultContextShare`.
   */
  toolResultContextShare?: number;
  /**
   * Opt-in anti-thrashing ceilings (P3). Absent leaves the turn governed by
   * LoopBudget alone. No ceiling here has a default: see turn/stagnation.ts
   * for the measurement that refused one.
   */
  stagnation?: StagnationLimits;
  /**
   * Record each completed generation's reasoning as an `assistant_reasoning`
   * transcript event, masked and bounded (see reasoningRecord.ts). Absent
   * records none, as before. A record only: the history sent to the model is
   * the same either way.
   */
  transcriptReasoning?: TranscriptReasoningPolicy;
  /**
   * The exact reasoning kept for a rebuild (`reasoning_replay`). Absent: on,
   * with the built-in strong secret rules only. `false`: off (the host read
   * `LOCALHARNESS_REASONING_REPLAY=0`), so a rebuilt chat goes without
   * reasoning, as before. A reasoning in which the strong rules
   * (hasStrongSecret in reasoningRecord.ts), or one of `secretValues`, find
   * something is never written (`reasoning_withheld`).
   */
  reasoningReplay?: false | { secretValues?: readonly string[] };
  tools: ToolAdapter[];
  transcript: Transcript;
  budget?: Partial<LoopBudgetConfig>;
  policy?: PolicyFn;
  confirm?: ConfirmFn;
  beforeExecute?: BeforeExecuteFn;
  reviewOutcome?: ReviewOutcomeFn;
  normalizeArguments?: NormalizeArgumentsFn;
  systemMessage?: string;
  /** Stable block sizes for local context accounting; never provider-visible. */
  systemPromptSourceBytes?: SystemPromptSourceBytes;
  /**
   * Compose the system prompt again, from the files it is made of, when the
   * conversation is replaced by a handoff or a compaction: project
   * instructions and memory written during the session reach the fresh
   * context. Only then — anywhere else a changed prefix costs a full
   * re-prefill — and only when the text differs. Undefined keeps the prompt.
   */
  refreshSystemPrompt?: () => Promise<
    { message: string; sourceBytes?: SystemPromptSourceBytes } | undefined
  >;
  /**
   * Told the summary (or note) the model wrote whenever a handoff or a
   * compaction replaced the conversation, after the transcript recorded it:
   * a host keeps it as the session's long-term record. A failure here is the
   * host's, and never undoes the replacement.
   */
  onContextSummary?: (summary: string) => Promise<void> | void;
  /** Host-owned policy digest appended only to provider-bound message copies. */
  tailReminder?: string;
  /** Retry provider-rejected malformed/truncated native tool calls. */
  maxMalformedToolCallRetries?: number;
  /**
   * Ceiling on the distinct tool calls one generation may request, applied
   * after exact duplicates are collapsed. Omitted, the conservative built-in
   * default applies: this is a safety limit, so a host has to opt OUT of it by
   * naming a larger number, never by forgetting the field.
   */
  maxToolCallsPerGeneration?: number;
  /**
   * Retry a generation the host aborted for collapsing into repetition. The
   * aborted stream contributed no assistant message, so the retry starts from
   * clean history and is asked for a materially smaller step. Counted in a
   * row: a generation that completes restores the allowance. Zero (the
   * default here) keeps ending the turn on the first collapse; hosts pass the
   * profile's agent.degenerateOutputRetries, which defaults to one.
   */
  maxDegenerateOutputRetries?: number;
  /**
   * Send a generation again after a failure a retry can outlast: a dropped
   * connection, a stalled stream, HTTP 429/502/503/504. The failed generation
   * contributed no assistant message, so the retry is the identical request.
   * Counted in a row, like degenerate output. Zero (the default here) ends the
   * turn on the first failure; hosts pass the profile's agent.providerRetries.
   */
  maxProviderRetries?: number;
  /**
   * Wait before retry n: `providerRetryBaseDelayMs × 4^(n-1)`, so 2 s, 8 s,
   * 32 s by default. Tests pass 0.
   */
  providerRetryBaseDelayMs?: number;
  /**
   * Inject a progress checkpoint after this many consecutive successful
   * readonly calls. Undefined (the default) disables it, and interactive
   * hosts arm it only from a profile's agent.progressNudge: a long analysis
   * makes many inspections by construction, so the count alone never
   * separated a sterile loop from real work. Bounded fixture runs (the
   * benchmark) can still opt in explicitly. This does not stop or charge
   * extra tool budget.
   */
  maxReadOnlyCallsBeforeProgressNudge?: number;
  /**
   * After the first verified workspace mutation, inject a progress checkpoint
   * after this many successful calls that make no further change. This catches
   * verifier/inspection loops through adapters such as run_command, whose
   * capability cannot truthfully be declared readonly. Undefined/zero disables
   * it; the normal interactive host profile leaves it disabled because long
   * analyses legitimately perform many post-edit verification calls.
   */
  maxPostMutationNoChangeCallsBeforeProgressNudge?: number;
  /**
   * After this many post-mutation progress checkpoints, advertise no tools for
   * the following generation so the model must deliver a textual conclusion.
   * Undefined/zero keeps the normal tool surface for every generation.
   */
  forceToolFreeFinalAfterPostMutationNudges?: number;
  /** Maximum progress checkpoints in one human turn. */
  maxProgressNudges?: number;
  /**
   * Re-run the detectors that raised the currently open warnings.
   *
   * Supplying it is what arms the blocking behavior: without a way to ask "is
   * it still there?", the host cannot tell a fixed defect from an ignored one,
   * and holding a turn open on a warning it could never close would be a stop
   * with no evidence behind it. A host that omits this keeps the old
   * report-only warnings exactly as they were.
   */
  recheckWarnings?: RecheckWarningsFn;
  /**
   * Ask a human to accept a blocking warning the model did not resolve. Only
   * consulted after the model has spent its continuations; omitted, an
   * unresolved blocking warning always ends the turn as `unresolved_warnings`.
   */
  acknowledgeWarning?: AcknowledgeWarningFn;
  /**
   * How many times the host may push the model to actually fix a blocking
   * warning before ending the turn. One by default: the measured failure is a
   * model that answers with words, and a second refusal is not more
   * informative than the first.
   */
  maxUnresolvedWarningRetries?: number;
  /**
   * Turn spending limits. Omitted, they are the ones measured over the bench:
   * a warning at 150k cumulative prompt tokens, and a stop at 500k — above the
   * most expensive turn ever observed to succeed. See turn/cost.ts for why the
   * stop sits that high and what it is meant to catch.
   */
  turnCost?: TurnCostLimits;
  /**
   * Server context window (n_ctx) as currently known to the host, or
   * undefined when it was never probed. Read before acting on context
   * pressure: with it and the provider's usage numbers the orchestrator warns
   * the model near the limit and stops the turn before llama-server would
   * truncate or reject the prompt in opaque ways (see CONTEXT_STOP_RATIO).
   */
  getContextSize?: () => number | undefined;
  /**
   * Messages from a previous session of the same chat, without any system
   * message (the host's current systemMessage always comes first). Used to
   * resume a persisted transcript; see historyFromEvents in replay.ts.
   */
  initialHistory?: ChatMessage[];
  /**
   * Reminder envelopes of the previous session, at their provider-history
   * positions, with generations counted back from this session's first
   * (see conversationFromEvents in replay.ts). Absent: none, as before.
   */
  initialReminders?: readonly PlacedReminder[];
  /** Latest persisted plan snapshot when reopening an existing chat. */
  initialPlan?: PlanSnapshot;
  /** Optional host LSP feedback loop, evaluated only after verified mutations. */
  selfCorrection?: LspSelfCorrection;
}

export interface TurnResult {
  stopReason: StopReason;
  detail: string;
  /** Last assistant text, if any was produced before the stop. */
  finalText?: string;
  /** Cumulative session accounting — prompt + completion tokens, turn/generation count. */
  sessionCost: SessionCost;
}
