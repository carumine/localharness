/**
 * Public, host-neutral contract for one headless LocalHarness run.
 *
 * The existing TranscriptEvent union remains the internal/session transcript
 * contract used by the interactive hosts. RunEventV1 is deliberately a
 * smaller envelope: CLI, VS Code and future adapters can project their
 * internal events into this stable stream without exposing host-specific
 * rendering or transport details.
 */

import type { ToolOutcome } from "./outcome.js";
import { allowedExitCodes } from "./runExit.js";

export const RUN_CONTRACT_VERSION = 1 as const;

export type RunEventType =
  | "run_started"
  | "message"
  | "reasoning"
  | "generation_metrics"
  | "tool_proposed"
  | "tool_policy"
  | "approval_requested"
  | "approval_resolved"
  | "tool_started"
  | "tool_finished"
  | "mutation_applied"
  | "mutation_verified"
  | "rollback_finished"
  | "context_handoff"
  | "run_finished";

export type RunOutcome =
  | "succeeded"
  | "failed"
  | "denied"
  | "cancelled"
  | "timed_out"
  | "aborted";

export type RunApprovalMode = "policy" | "deny" | "allow";

export type RunPolicyRuling = "allowed" | "denied" | "ask";

/** One file, image, MCP resource or uploaded document mentioned by the user. */
export interface RunMention {
  kind: "file" | "image" | "mcp" | "upload";
  /** Workspace-relative path, or `server:uri` for an MCP resource. */
  label: string;
  /** Why the mention was skipped; absent on attachments. */
  reason?: string;
  /** File size when it could be measured without leaving the workspace. */
  bytes?: number;
}

/** Mention outcomes carried by a user message without any image payload. */
export interface RunMentionSummary {
  attached: RunMention[];
  skipped: RunMention[];
}

export interface RunEventBase {
  schemaVersion: typeof RUN_CONTRACT_VERSION;
  runId: string;
  /** Contiguous, zero-based sequence within one JSONL stream. */
  seq: number;
  /** ISO-8601 wall-clock time; never use this for ordering. */
  timestamp: string;
  type: RunEventType;
}

export interface RunStartedEvent extends RunEventBase {
  type: "run_started";
  profile: string;
  provider: {
    id: string;
    location: "local" | "remote";
    model?: string;
  };
  inputSource: "file" | "stdin" | "text";
  approvalMode: RunApprovalMode;
}

export interface RunMessageEvent extends RunEventBase {
  type: "message";
  role: "user" | "assistant" | "system";
  text: string;
  generationId?: string;
  /** Optional additive v1 field: mention metadata, never image data URLs. */
  mentions?: RunMentionSummary;
}

/**
 * The model's reasoning for one generation, present only when the profile
 * records it (`transcripts.reasoning: true`). An additive v1 event: a stream
 * from a profile that leaves it off is exactly what it was before, and a
 * reader that predates the event rejects a stream that carries it rather than
 * dropping it in silence (the decoder fails closed on unknown types).
 * Masked and bounded as in the session transcript's `assistant_reasoning`.
 */
export interface RunReasoningEvent extends RunEventBase {
  type: "reasoning";
  generationId: string;
  generation: number;
  text: string;
  /** UTF-8 bytes the provider sent, before masking and cutting. */
  originalBytes: number;
  truncated: boolean;
  redactions: number;
}

export interface RunGenerationMetricsEvent extends RunEventBase {
  type: "generation_metrics";
  generationId: string;
  generation: number;
  metrics: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
    tokensPerSecond?: number;
    promptTokensPerSecond?: number;
    firstTokenMs?: number;
    elapsedMs?: number;
    modelTimeMs?: number;
    contextSize?: number;
    cachedPromptTokens?: number;
    processedPromptTokens?: number;
  };
}

export interface RunToolProposedEvent extends RunEventBase {
  type: "tool_proposed";
  generationId: string;
  callId: string;
  tool: string;
  arguments: Record<string, unknown>;
}

export interface RunToolPolicyEvent extends RunEventBase {
  type: "tool_policy";
  callId: string;
  ruling: RunPolicyRuling;
  reason: string;
}

export interface RunApprovalRequestedEvent extends RunEventBase {
  type: "approval_requested";
  callId: string;
  tool: string;
}

export interface RunApprovalResolvedEvent extends RunEventBase {
  type: "approval_resolved";
  callId: string;
  decision: "approved" | "denied" | "expired" | "cancelled";
}

export interface RunToolStartedEvent extends RunEventBase {
  type: "tool_started";
  callId: string;
}

export interface RunToolFinishedEvent extends RunEventBase {
  type: "tool_finished";
  callId: string;
  outcome: ToolOutcome;
}

export interface RunMutationAppliedEvent extends RunEventBase {
  type: "mutation_applied";
  callId: string;
  transactionId: string;
  paths: string[];
}

export interface RunMutationVerifiedEvent extends RunEventBase {
  type: "mutation_verified";
  callId: string;
  transactionId: string;
  status: "success" | "failure" | "unavailable";
  paths: string[];
  detail: string;
}

export interface RunRollbackFinishedEvent extends RunEventBase {
  type: "rollback_finished";
  callId: string;
  transactionId: string;
  status: "success" | "failure";
  paths: string[];
  detail: string;
}

/**
 * The conversation went on in a fresh context: from here the model sees the
 * system message and `text`, and nothing that came before. An additive v1
 * event, like `reasoning`: before it a handoff in a run left no trace but a
 * drop in `promptTokens`, and what the model kept of the task could not be
 * read back. `text` is that message exactly as sent.
 */
export interface RunContextHandoffEvent extends RunEventBase {
  type: "context_handoff";
  /** 1-based count of handoffs in this run. */
  handoff: number;
  reason: "context_pressure" | "context_exhausted" | "turn_start" | "provider_rejected" | "manual";
  style: "handoff" | "compact";
  usedTokens: number;
  contextSize: number;
  /** Provider history the fresh context no longer carries. */
  removedMessages: number;
  removedBytes: number;
  text: string;
}

export interface RunFinishedEvent extends RunEventBase {
  type: "run_finished";
  outcome: RunOutcome;
  reason: string;
  /** Stable process exit code derived from the same outcome. */
  exitCode: number;
}

export type RunEventV1 =
  | RunStartedEvent
  | RunMessageEvent
  | RunReasoningEvent
  | RunGenerationMetricsEvent
  | RunToolProposedEvent
  | RunToolPolicyEvent
  | RunApprovalRequestedEvent
  | RunApprovalResolvedEvent
  | RunToolStartedEvent
  | RunToolFinishedEvent
  | RunMutationAppliedEvent
  | RunMutationVerifiedEvent
  | RunRollbackFinishedEvent
  | RunContextHandoffEvent
  | RunFinishedEvent;

export type RunEventPayload<T extends RunEventType> = Omit<
  Extract<RunEventV1, { type: T }>,
  keyof RunEventBase
>;

export class RunContractValidationError extends Error {
  constructor(
    message: string,
    readonly line?: number,
  ) {
    super(message);
    this.name = "RunContractValidationError";
  }
}

/**
 * Small append-only in-memory stream used by adapters before they persist or
 * emit JSONL. It assigns sequence numbers and timestamps in one place, then
 * validates every append before exposing it to a consumer.
 */
export class RunEventBuffer {
  private readonly events: RunEventV1[] = [];
  private finished = false;

  constructor(
    readonly runId: string,
    private readonly now: () => string = () => new Date().toISOString(),
    private readonly listener?: (event: RunEventV1) => void,
  ) {
    string(runId, "runId");
  }

  append<T extends RunEventType>(type: T, payload: RunEventPayload<T>): Extract<RunEventV1, { type: T }> {
    if (this.finished) fail("cannot append after run_finished");
    const event = {
      schemaVersion: RUN_CONTRACT_VERSION,
      runId: this.runId,
      seq: this.events.length,
      timestamp: this.now(),
      type,
      ...payload,
    } as unknown as RunEventV1;
    validateRunEvent(event);
    this.events.push(event);
    this.listener?.(event);
    if (type === "run_finished") this.finished = true;
    return event as Extract<RunEventV1, { type: T }>;
  }

  all(): readonly RunEventV1[] {
    return this.events;
  }

  validate(options: RunTranscriptValidationOptions = {}): RunEventV1[] {
    return validateRunTranscript(this.events, options);
  }

  toJsonl(): string {
    return this.events.map((event) => JSON.stringify(event)).join("\n") + (this.events.length > 0 ? "\n" : "");
  }
}

function fail(message: string, line?: number): never {
  throw new RunContractValidationError(message, line);
}

function object(value: unknown, path: string, line?: number): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    fail(`${path} must be an object`, line);
  }
  return value as Record<string, unknown>;
}

function exactObject(
  value: unknown,
  allowedFields: readonly string[],
  path: string,
  line?: number,
): Record<string, unknown> {
  const entry = object(value, path, line);
  const allowed = new Set(allowedFields);
  for (const key of Object.keys(entry)) {
    if (!allowed.has(key)) fail(`${path} contains unknown field "${key}"`, line);
  }
  return entry;
}

function string(value: unknown, path: string, line?: number): string {
  if (typeof value !== "string" || value.length === 0) fail(`${path} must be a non-empty string`, line);
  return value;
}

function optionalString(value: unknown, path: string, line?: number): string | undefined {
  if (value === undefined) return undefined;
  return string(value, path, line);
}

function integer(value: unknown, path: string, line?: number): number {
  if (typeof value !== "number" || !Number.isInteger(value)) fail(`${path} must be an integer`, line);
  return value;
}

function nonNegativeInteger(value: unknown, path: string, line?: number): number {
  const result = integer(value, path, line);
  if (result < 0) fail(`${path} must be non-negative`, line);
  return result;
}

function finiteNumber(value: unknown, path: string, line?: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    fail(`${path} must be a finite non-negative number`, line);
  }
  return value;
}

function enumValue<T extends string>(
  value: unknown,
  allowed: readonly T[],
  path: string,
  line?: number,
): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    fail(`${path} must be one of ${allowed.join(", ")}`, line);
  }
  return value as T;
}

function stringArray(value: unknown, path: string, line?: number): string[] {
  if (!Array.isArray(value)) fail(`${path} must be an array`, line);
  return value.map((entry, index) => string(entry, `${path}[${index}]`, line));
}

function record(value: unknown, path: string, line?: number): Record<string, unknown> {
  return object(value, path, line);
}

function isoTimestamp(value: unknown, path: string, line?: number): string {
  const result = string(value, path, line);
  if (Number.isNaN(Date.parse(result))) fail(`${path} must be an ISO-8601 timestamp`, line);
  return result;
}

function validateOutcome(value: unknown, path: string, line?: number): ToolOutcome {
  const entry = object(value, path, line);
  const status = enumValue(entry.status, ["succeeded", "failed", "cancelled"] as const, `${path}.status`, line);
  exactObject(
    entry,
    [
      "status",
      "observations",
      "changedPaths",
      "changedPathsOrigin",
      status === "succeeded" ? "verification" : "error",
    ],
    path,
    line,
  );
  if (entry.changedPathsOrigin !== undefined) {
    enumValue(entry.changedPathsOrigin, ["declared", "observed"] as const, `${path}.changedPathsOrigin`, line);
  }
  if (!Array.isArray(entry.observations)) fail(`${path}.observations must be an array`, line);
  for (const [index, observation] of entry.observations.entries()) {
    const item = exactObject(
      observation,
      ["timestamp", "message", "source"],
      `${path}.observations[${index}]`,
      line,
    );
    isoTimestamp(item.timestamp, `${path}.observations[${index}].timestamp`, line);
    string(item.message, `${path}.observations[${index}].message`, line);
    enumValue(item.source, ["stdout", "stderr", "system", "notice"] as const, `${path}.observations[${index}].source`, line);
  }
  if (!Array.isArray(entry.changedPaths)) fail(`${path}.changedPaths must be an array`, line);
  for (const [index, changedPath] of entry.changedPaths.entries()) {
    const item = exactObject(
      changedPath,
      ["path", "expectedKind", "operation"],
      `${path}.changedPaths[${index}]`,
      line,
    );
    string(item.path, `${path}.changedPaths[${index}].path`, line);
    enumValue(item.expectedKind, ["file", "directory"] as const, `${path}.changedPaths[${index}].expectedKind`, line);
    enumValue(item.operation, ["create", "update", "move", "delete"] as const, `${path}.changedPaths[${index}].operation`, line);
  }
  if (status === "succeeded") {
    const verification = exactObject(
      entry.verification,
      ["status", "details", "evidence"],
      `${path}.verification`,
      line,
    );
    enumValue(verification.status, ["success", "failure"] as const, `${path}.verification.status`, line);
    string(verification.details, `${path}.verification.details`, line);
    optionalString(verification.evidence, `${path}.verification.evidence`, line);
  } else {
    const error = exactObject(entry.error, ["code", "message", "details"], `${path}.error`, line);
    string(error.code, `${path}.error.code`, line);
    string(error.message, `${path}.error.message`, line);
    if (error.details !== undefined) record(error.details, `${path}.error.details`, line);
  }
  return value as ToolOutcome;
}

/** Field inventory used by strict decoders and cross-runtime compatibility gates. */
export const RUN_EVENT_FIELDS_V1: Readonly<Record<RunEventType, readonly string[]>> = {
  run_started: ["profile", "provider", "inputSource", "approvalMode"],
  message: ["role", "text", "generationId", "mentions"],
  reasoning: ["generationId", "generation", "text", "originalBytes", "truncated", "redactions"],
  generation_metrics: ["generationId", "generation", "metrics"],
  tool_proposed: ["generationId", "callId", "tool", "arguments"],
  tool_policy: ["callId", "ruling", "reason"],
  approval_requested: ["callId", "tool"],
  approval_resolved: ["callId", "decision"],
  tool_started: ["callId"],
  tool_finished: ["callId", "outcome"],
  mutation_applied: ["callId", "transactionId", "paths"],
  mutation_verified: ["callId", "transactionId", "status", "paths", "detail"],
  rollback_finished: ["callId", "transactionId", "status", "paths", "detail"],
  context_handoff: ["handoff", "reason", "style", "usedTokens", "contextSize", "removedMessages", "removedBytes", "text"],
  run_finished: ["outcome", "reason", "exitCode"],
};

const RUN_EVENT_ENVELOPE_FIELDS = ["schemaVersion", "runId", "seq", "timestamp", "type"] as const;

/** Validate one decoded JSON object and return it with the public type. */
export function validateRunEvent(value: unknown, line?: number): RunEventV1 {
  const entry = object(value, "event", line);
  // Reject unknown envelope fields so that a future schema change fails
  // closed rather than silently dropping the new field. The base envelope
  // is deliberately small: only the five structural keys plus the
  // discriminating `type`. Type-specific fields are tracked per-case below.
  if (entry.schemaVersion !== RUN_CONTRACT_VERSION) {
    fail(`event.schemaVersion must be ${RUN_CONTRACT_VERSION}`, line);
  }
  string(entry.runId, "event.runId", line);
  nonNegativeInteger(entry.seq, "event.seq", line);
  isoTimestamp(entry.timestamp, "event.timestamp", line);
  const type = enumValue(
    entry.type,
    [
      "run_started",
      "message",
      "reasoning",
      "generation_metrics",
      "tool_proposed",
      "tool_policy",
      "approval_requested",
      "approval_resolved",
      "tool_started",
      "tool_finished",
      "mutation_applied",
      "mutation_verified",
      "rollback_finished",
      "context_handoff",
      "run_finished",
    ] as const,
    "event.type",
    line,
  );

  switch (type) {
    case "run_started": {
      string(entry.profile, "event.profile", line);
      const provider = exactObject(entry.provider, ["id", "location", "model"], "event.provider", line);
      string(provider.id, "event.provider.id", line);
      enumValue(provider.location, ["local", "remote"] as const, "event.provider.location", line);
      optionalString(provider.model, "event.provider.model", line);
      enumValue(entry.inputSource, ["file", "stdin", "text"] as const, "event.inputSource", line);
      enumValue(entry.approvalMode, ["policy", "deny", "allow"] as const, "event.approvalMode", line);
      break;
    }
    case "message": {
      enumValue(entry.role, ["user", "assistant", "system"] as const, "event.role", line);
      string(entry.text, "event.text", line);
      optionalString(entry.generationId, "event.generationId", line);
      if (entry.mentions !== undefined) {
        const mentions = exactObject(entry.mentions, ["attached", "skipped"], "event.mentions", line);
        for (const status of ["attached", "skipped"] as const) {
          if (!Array.isArray(mentions[status])) fail(`event.mentions.${status} must be an array`, line);
          for (const [index, value] of mentions[status].entries()) {
            const path = `event.mentions.${status}[${index}]`;
            const mention = exactObject(value, ["kind", "label", "reason", "bytes"], path, line);
            enumValue(mention.kind, ["file", "image", "mcp", "upload"] as const, `${path}.kind`, line);
            string(mention.label, `${path}.label`, line);
            optionalString(mention.reason, `${path}.reason`, line);
            if (mention.bytes !== undefined) nonNegativeInteger(mention.bytes, `${path}.bytes`, line);
          }
        }
      }
      break;
    }
    case "reasoning":
      string(entry.generationId, "event.generationId", line);
      nonNegativeInteger(entry.generation, "event.generation", line);
      // Masking and cutting can leave nothing of a non-empty reasoning, so the
      // text may be empty; the event itself exists only when the provider sent some.
      if (typeof entry.text !== "string") fail("event.text must be a string", line);
      nonNegativeInteger(entry.originalBytes, "event.originalBytes", line);
      if (typeof entry.truncated !== "boolean") fail("event.truncated must be a boolean", line);
      nonNegativeInteger(entry.redactions, "event.redactions", line);
      break;
    case "generation_metrics": {
      string(entry.generationId, "event.generationId", line);
      nonNegativeInteger(entry.generation, "event.generation", line);
      const metricFields = [
        "promptTokens",
        "completionTokens",
        "totalTokens",
        "tokensPerSecond",
        "promptTokensPerSecond",
        "firstTokenMs",
        "elapsedMs",
        "modelTimeMs",
        "contextSize",
        "cachedPromptTokens",
        "processedPromptTokens",
      ] as const;
      const metrics = exactObject(entry.metrics, metricFields, "event.metrics", line);
      for (const name of metricFields) {
        if (metrics[name] !== undefined) finiteNumber(metrics[name], `event.metrics.${name}`, line);
      }
      break;
    }
    case "tool_proposed":
      string(entry.generationId, "event.generationId", line);
      string(entry.callId, "event.callId", line);
      string(entry.tool, "event.tool", line);
      record(entry.arguments, "event.arguments", line);
      break;
    case "tool_policy":
      string(entry.callId, "event.callId", line);
      enumValue(entry.ruling, ["allowed", "denied", "ask"] as const, "event.ruling", line);
      string(entry.reason, "event.reason", line);
      break;
    case "approval_requested":
      string(entry.callId, "event.callId", line);
      string(entry.tool, "event.tool", line);
      break;
    case "approval_resolved":
      string(entry.callId, "event.callId", line);
      enumValue(entry.decision, ["approved", "denied", "expired", "cancelled"] as const, "event.decision", line);
      break;
    case "tool_started":
      string(entry.callId, "event.callId", line);
      break;
    case "tool_finished":
      string(entry.callId, "event.callId", line);
      validateOutcome(entry.outcome, "event.outcome", line);
      break;
    case "mutation_applied":
      string(entry.callId, "event.callId", line);
      string(entry.transactionId, "event.transactionId", line);
      stringArray(entry.paths, "event.paths", line);
      break;
    case "mutation_verified":
      string(entry.callId, "event.callId", line);
      string(entry.transactionId, "event.transactionId", line);
      enumValue(entry.status, ["success", "failure", "unavailable"] as const, "event.status", line);
      stringArray(entry.paths, "event.paths", line);
      string(entry.detail, "event.detail", line);
      break;
    case "rollback_finished":
      string(entry.callId, "event.callId", line);
      string(entry.transactionId, "event.transactionId", line);
      enumValue(entry.status, ["success", "failure"] as const, "event.status", line);
      stringArray(entry.paths, "event.paths", line);
      string(entry.detail, "event.detail", line);
      break;
    case "context_handoff":
      nonNegativeInteger(entry.handoff, "event.handoff", line);
      enumValue(
        entry.reason,
        ["context_pressure", "context_exhausted", "turn_start", "provider_rejected", "manual"] as const,
        "event.reason",
        line,
      );
      enumValue(entry.style, ["handoff", "compact"] as const, "event.style", line);
      nonNegativeInteger(entry.usedTokens, "event.usedTokens", line);
      nonNegativeInteger(entry.contextSize, "event.contextSize", line);
      nonNegativeInteger(entry.removedMessages, "event.removedMessages", line);
      nonNegativeInteger(entry.removedBytes, "event.removedBytes", line);
      string(entry.text, "event.text", line);
      break;
    case "run_finished": {
      const outcome = enumValue(entry.outcome, ["succeeded", "failed", "denied", "cancelled", "timed_out", "aborted"] as const, "event.outcome", line);
      string(entry.reason, "event.reason", line);
      const exitCode = nonNegativeInteger(entry.exitCode, "event.exitCode", line);
      // The two halves of a finished run must agree. A `succeeded` outcome
      // carrying a non-zero code, or a `failed` one carrying zero, is exactly
      // the false success this contract exists to make impossible.
      const allowed = allowedExitCodes(outcome);
      if (!allowed.includes(exitCode)) {
        fail(
          `event.exitCode ${exitCode} does not match outcome ${outcome} (expected ${allowed.join(" or ")})`,
          line,
        );
      }
      break;
    }
  }
  exactObject(entry, [...RUN_EVENT_ENVELOPE_FIELDS, ...RUN_EVENT_FIELDS_V1[type]], "event", line);
  return value as RunEventV1;
}

export interface RunTranscriptValidationOptions {
  /** Crash recovery transcripts may intentionally have no run_finished. */
  requireFinished?: boolean;
}

/** Validate ordering and cross-event invariants for one append-only stream. */
export function validateRunTranscript(
  events: readonly unknown[],
  options: RunTranscriptValidationOptions = {},
): RunEventV1[] {
  if (events.length === 0) fail("transcript must contain at least one event");
  const validated = events.map((event, index) => validateRunEvent(event, index + 1));
  const runId = validated[0]!.runId;
  if (validated[0]!.type !== "run_started") fail("transcript must start with run_started");
  for (const [index, event] of validated.entries()) {
    if (event.runId !== runId) fail(`event ${index} belongs to another run`);
    if (event.seq !== index) fail(`event ${index} has seq ${event.seq}; expected ${index}`);
    if (index > 0 && event.type === "run_started") fail("run_started may occur only once");
    if (event.type === "run_finished" && index !== validated.length - 1) {
      fail("run_finished must be the final event");
    }
  }
  const finished = validated.filter((event): event is RunFinishedEvent => event.type === "run_finished");
  if (finished.length > 1) fail("run_finished may occur only once");
  if (options.requireFinished === true && finished.length !== 1) {
    fail("transcript ended without run_finished");
  }

  const applied = new Set<string>();
  const verified = new Map<string, RunMutationVerifiedEvent["status"]>();
  const calls = new Map<string, { proposed: boolean; policy?: RunPolicyRuling; approvalRequested: boolean; approval?: RunApprovalResolvedEvent["decision"]; started: boolean; finished: boolean }>();
  const transactions = new Map<string, string>();
  const rolledBack = new Map<string, RunRollbackFinishedEvent["status"]>();
  for (const event of validated) {
    if (event.type === "tool_proposed") {
      if (calls.has(event.callId)) fail(`tool call ${event.callId} was proposed twice`);
      calls.set(event.callId, { proposed: true, approvalRequested: false, started: false, finished: false });
    }
    if (event.type === "tool_policy") {
      const state = calls.get(event.callId);
      if (!state?.proposed) fail(`tool policy references unknown call ${event.callId}`);
      if (state.policy !== undefined) fail(`tool call ${event.callId} received policy twice`);
      state.policy = event.ruling;
    }
    if (event.type === "approval_requested") {
      const state = calls.get(event.callId);
      if (!state?.proposed || state.policy !== "ask") fail(`approval requested without an asking policy for ${event.callId}`);
      if (state.approvalRequested) fail(`approval requested twice for ${event.callId}`);
      state.approvalRequested = true;
    }
    if (event.type === "approval_resolved") {
      const state = calls.get(event.callId);
      if (!state?.approvalRequested) fail(`approval resolved without a request for ${event.callId}`);
      if (state.approval !== undefined) fail(`approval resolved twice for ${event.callId}`);
      state.approval = event.decision;
    }
    if (event.type === "tool_started") {
      const state = calls.get(event.callId);
      const admitted = state?.policy === "allowed" || state?.approval === "approved";
      if (!state?.proposed || !admitted) fail(`tool ${event.callId} started without admission`);
      if (state.started) fail(`tool ${event.callId} started twice`);
      state.started = true;
    }
    if (event.type === "tool_finished") {
      const state = calls.get(event.callId);
      // A call that never ran may still have to be closed, and there are
      // several honest ways that happens: it was refused, the turn ended before
      // it was ever adjudicated — a batch of proposals where the first one
      // stops the turn leaves the rest exactly here — or the host rejected the
      // request itself, because the model emitted arguments that are not valid
      // JSON. The model's history needs that closure or it has a tool call with
      // no result.
      //
      // So the rule is not "a finish implies a start". It is that a call which
      // never started must not claim an effect: it cannot have verified a
      // postcondition, and it cannot have changed anything. That is narrower
      // than the old rule and catches strictly more of what matters — a lost
      // `tool_started` with a real result no longer slips through as a `failed`
      // either.
      //
      // The old rule read `failed` as a claim of effect and rejected a shape
      // the product produces correctly: a truncated tool call arriving as
      // INVALID_ARGS, adjudicated and closed without ever running. The GPU
      // campaign found it. It is the second time a rule written here was
      // stricter than the behaviour it was meant to describe, and both times
      // the product was right.
      if (!state?.proposed) fail(`tool ${event.callId} finished without being proposed`);
      if (!state.started) {
        if (event.outcome.status === "succeeded") {
          fail(`tool ${event.callId} finished as succeeded without ever starting`);
        }
        if (event.outcome.changedPaths.length > 0) {
          fail(`tool ${event.callId} never started but reports ${event.outcome.changedPaths.length} changed path(s)`);
        }
      }
      if (state.finished) fail(`tool ${event.callId} finished twice`);
      state.finished = true;
    }
    if (event.type === "mutation_applied") applied.add(event.transactionId);
    if (event.type === "mutation_applied") {
      const state = calls.get(event.callId);
      if (!state?.started) fail(`mutation ${event.transactionId} belongs to an unstarted call`);
      if (transactions.has(event.transactionId)) fail(`mutation ${event.transactionId} was applied twice`);
      transactions.set(event.transactionId, event.callId);
    }
    if (event.type === "mutation_verified") {
      const callId = transactions.get(event.transactionId);
      if (callId === undefined) fail(`mutation ${event.transactionId} was verified before it was applied`);
      if (callId !== event.callId) fail(`mutation ${event.transactionId} was verified by another call`);
      if (verified.has(event.transactionId)) fail(`mutation ${event.transactionId} was verified twice`);
      verified.set(event.transactionId, event.status);
    }
    if (event.type === "rollback_finished") {
      const callId = transactions.get(event.transactionId);
      if (callId === undefined) fail(`rollback ${event.transactionId} was requested before it was applied`);
      if (callId !== event.callId) fail(`rollback ${event.transactionId} was requested by another call`);
      rolledBack.set(event.transactionId, event.status);
    }
  }
  for (const event of validated) {
    if (event.type === "mutation_verified" && !applied.has(event.transactionId)) fail(`mutation ${event.transactionId} was verified before it was applied`);
  }

  // Everything below asks what the stream looks like once the run has closed.
  // A transcript with no run_finished is crash evidence — incomplete by
  // definition — and answering "unfinished tool" for a process that was killed
  // would be describing the kill, not a contract violation.
  const closed = finished[0];
  if (closed !== undefined) {
    for (const [callId, state] of calls) {
      if (state.policy === "ask" && !state.approvalRequested) {
        fail(`call ${callId} was asked about but no approval was requested`);
      }
      if (state.approvalRequested && state.approval === undefined) {
        fail(`the run finished with approval for ${callId} still unresolved`);
      }
      if (state.started && !state.finished) {
        fail(`the run finished while tool ${callId} was still running`);
      }
    }
    // An applied mutation leaves the workspace changed. The run may not close
    // without saying what became of it: verified, or rolled back.
    for (const transactionId of applied) {
      if (!verified.has(transactionId) && !rolledBack.has(transactionId)) {
        fail(`the run finished without verifying or rolling back mutation ${transactionId}`);
      }
    }
  }

  if (closed?.outcome === "succeeded") {
    for (const transactionId of applied) {
      if (verified.get(transactionId) !== "success") {
        fail("a succeeded run contains an unverified mutation");
      }
    }
    if (validated.some((event) => event.type === "rollback_finished" && event.status === "failure")) {
      fail("a succeeded run contains a failed rollback");
    }
    for (const [callId, state] of calls) {
      // A refusal that reached a tool call cannot end as an overall success:
      // the run did less than it was asked to, and said so in its own stream.
      if (state.policy === "denied" || state.approval === "denied" || state.approval === "expired") {
        fail(`a succeeded run denied call ${callId}`);
      }
    }
  }
  return validated;
}

/** Parse newline-delimited JSON, rejecting malformed or blank records. */
export function parseRunJsonl(text: string): RunEventV1[] {
  const lines = text.split(/\r?\n/);
  const values: unknown[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (line.trim() === "") {
      if (index === lines.length - 1) continue;
      fail("blank JSONL line", index + 1);
    }
    try {
      values.push(JSON.parse(line) as unknown);
    } catch (error) {
      fail(`invalid JSON: ${error instanceof Error ? error.message : String(error)}`, index + 1);
    }
  }
  return validateRunTranscript(values);
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([key]) => key !== "timestamp" && key !== "runId")
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, stable(entry)]),
    );
  }
  return value;
}

/**
 * Metrics that measure how fast the machine was, not what the run did.
 *
 * They belong in the transcript — a benchmark reads them — but not in a form
 * whose purpose is asking whether two hosts did the same thing. Two identical
 * runs differ here by definition, so leaving them in would make the canonical
 * form unusable for the comparison it exists for, exactly like the wall-clock
 * timestamp beside them. Token counts stay: those are what the run did.
 */
const WALL_CLOCK_METRICS = [
  "elapsedMs",
  "firstTokenMs",
  "modelTimeMs",
  "tokensPerSecond",
  "promptTokensPerSecond",
] as const;

/**
 * Canonical semantic form for CLI/VS Code parity tests.
 *
 * Wall-clock timing and run identity are intentionally excluded. Event order,
 * outcomes, policy rulings, paths, token counts and verification evidence
 * remain.
 */
export function canonicalRunTranscript(events: readonly RunEventV1[]): string {
  validateRunTranscript(events);
  const timeless = events.map((event) => {
    if (event.type !== "generation_metrics") return event;
    const metrics = { ...event.metrics };
    for (const name of WALL_CLOCK_METRICS) delete metrics[name];
    return { ...event, metrics };
  });
  return JSON.stringify(timeless.map(stable));
}
