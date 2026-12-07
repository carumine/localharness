/**
 * @localharness/core — turn state machine, loop budget and transcript.
 * No concrete filesystem, no provider SDKs: everything arrives via
 * @localharness/protocol contracts and injected functions.
 */

export * from "./types.js";
// bytes.js is absent: utf8Bytes is the shared counter INSIDE core, not a
// product utility.
export * from "./budget.js";
export {
  DegenerateOutputError,
  StreamLoopGuard,
  type RepetitionDetectorConfig,
  type RepetitionHit,
} from "./degeneration.js";
export * from "./transcript.js";
export * from "./orchestrator.js";
export * from "./replay.js";
// The reasoning record's policy: hosts derive it from the profile. The masking
// and bounding stay inside core, applied where the event is written.
export {
  DEFAULT_REASONING_MAX_BYTES,
  redactSecretText,
  type RecordedReasoning,
  type TranscriptReasoningPolicy,
} from "./reasoningRecord.js";
export * from "./config.js";
// The scanner of text that leaves the machine (abstract consultation).
export {
  findingSummary,
  identifierParts,
  isCommonWord,
  protectOutgoing,
  restorePlaceholders,
  scanForLeaks,
  type PlaceholderEntry,
  type PrivacyCategory,
  type PrivacyFinding,
  type PrivacyVocabulary,
  type ProtectedText,
} from "./privacy/scanner.js";
export { DEFAULT_TAIL_REMINDER, type PlacedReminder } from "./tailReminder.js";
// contextLedger.js is absent: the orchestrator emits the measurement, and a
// host calling it on its own would write into the transcript a line no turn
// produced.
export * from "./selfCorrection.js";
export { latestPlanFromEvents } from "./plan.js";
export { SessionCost, type SessionCostSnapshot } from "./turn/sessionCost.js";
// The summary a handoff or compaction carried, read back from its event's
// message: what a host keeps as the session's long-term record.
export { handoffSummaryOf } from "./turn/contextHandoff.js";
// The ceiling on one tool result: hosts size read_file against the same
// number the orchestrator cuts every other result to.
export {
  DEFAULT_TOOL_RESULT_CONTEXT_SHARE,
  toolResultCapBytes,
} from "./turn/resultCap.js";
