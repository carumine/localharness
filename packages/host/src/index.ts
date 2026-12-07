/**
 * @localharness/host — the wiring every LocalHarness host repeats.
 *
 * The index is an explicit list, not a star re-export, and that is the point:
 * what a host may call is decided here rather than by whatever a module
 * happens to export. Diagnostic internals (report building, cause
 * classification, redaction) stay inside — a host asks for a report, it does
 * not assemble one.
 *
 * The CLI, Web UI, and VS Code extension compose the same parts: a
 * llama.cpp client, a profile-derived generation function, the orchestrator
 * options that follow from configuration, a capability probe and mention
 * expansion. This package owns those, so the hosts differ only where
 * they genuinely differ — how they ask for consent, and how they render
 * transcript events.
 *
 * It defines no success semantics: verification stays in @localharness/core.
 */

export {
  composeHostTools,
  type HostConsultSeams,
  type HostToolComposition,
} from "./tools.js";
export {
  describeHostSurface,
  HOST_CAPABILITIES,
  HOST_LABELS,
  type HostCapability,
  type HostId,
  type HostSurface,
  type HostSurfaceInput,
  type HostTrait,
  type TraitEvidence,
  type TraitState,
  verifyTraitEvidence,
} from "./surface.js";
export {
  createGenerateFn,
  type GenerateHooks,
  type LiveStreamEvent,
} from "./generate.js";
export {
  profileOrchestratorOptions,
  rebuildConversation,
  sameChatProfile,
  type HistoryRebuildCause,
  type ProfileOrchestratorOptions,
  type RebuiltConversation,
} from "./orchestration.js";
export {
  HostMemory,
  memoryOpenOptions,
  optInBlocks,
  sessionPromptOptions,
  type OpenedMemory,
  type SessionPromptInput,
} from "./memory.js";
export { browserManagerFor } from "./browser.js";
export {
  artifactLocation,
  artifactNoticeLine,
  createArtifactHubTarget,
  localArtifactPath,
  type ArtifactHubTargetOptions,
} from "./artifacts.js";
export { parseCompactCommand } from "./compact.js";
export {
  drainHistoryQueue,
  HistoryClient,
  historyPromptBlock,
  HistoryQueue,
  historyReadsAreCloud,
  HistoryRecorder,
  type HistoryRecorderOptions,
  type HistoryWireEntry,
  type HistoryWriteOutcome,
} from "./history.js";
export {
  CHAT_COMMAND_REFERENCE,
  COMMAND_GROUPS,
  chatCommandHelpText,
  chatCommandReference,
  chatCommands,
  chatHelpByGroup,
  chatHelpText,
  memoryCommandText,
  missingConfigText,
  parseChatCommand,
  profileListText,
  statusCommandText,
  unknownChatCommandText,
  type ChatCommand,
  type ChatCommandInfo,
  type ChatCommandName,
  type ChatCommandReference,
  type ChatCommandSurface,
  type CommandGroup,
} from "./chatCommands.js";
export {
  applyRecordCommand,
  parseRecordCommand,
  type RecordAction,
  type RecordOutcome,
  recordingStatus,
  unsavedWarning,
} from "./record.js";
export { delegateTaskTool, type DelegateToolOptions } from "./delegate.js";
export { consultProfileTool, type ConsultProfileToolOptions } from "./consultProfile.js";
export {
  describeWorker,
  runWorker,
  workerGenerate,
  type WorkerMode,
  type WorkerProfile,
  type WorkerReport,
  type WorkerRun,
} from "./worker.js";
export {
  contextWindow,
  imageSupport,
  modelReadiness,
  probeRuntime,
  unreachableMessage,
  type ModelReadiness,
  type RuntimeProbe,
} from "./probe.js";
export {
  artifactBuildId,
  defaultDiagnosticReportPath,
  diagnosticCapabilities,
  nonSensitiveConfigSummary,
  productVersion,
  hostDiagnosticReport,
  observeProviderFailure,
  renderDiagnosticReport,
  type DiagnosticCause,
  type DiagnosticCauseFacts,
  type DiagnosticFacts,
  type DiagnosticHostIdentity,
  type DiagnosticReport,
  type DiagnosticServerStatus,
  type DiagnosticSessionState,
  type ProviderFailureObservation,
} from "./diagnosticReport.js";
export {
  composeUserTurn,
  MAX_UPLOAD_TEXT_CHARS,
  MAX_UPLOADS,
  type ComposedTurn,
  type ComposeTurnOptions,
  type MentionKind,
  type MentionNote,
  type UploadedDocument,
} from "./turnInput.js";
export {
  formatSessionCost,
} from "./sessionCost.js";
export {
  createRunProjectionState,
  projectTranscriptEvent,
  type RunProjectionState,
} from "./runContract.js";
export {
  ChangeJournal,
  ChangeUndoRefused,
  MAX_UNDO_ALL,
  undoRefusedByPolicy,
  type ChangeFileContent,
  type ChangeFileView,
  type ChangeJournalLimits,
  type ChangeKind,
  type ChangesReply,
  type ChangeUndoResult,
  type ChangeView,
} from "./changeJournal.js";
