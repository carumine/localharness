/**
 * @localharness/tools-node — filesystem tool adapters with typed outcomes and
 * real postcondition verifiers. All paths are confined to the workspace root.
 *
 * What belongs here is what a HOST composes: adapters, their options, the
 * runtimes it starts and the config it loads. Implementation details reachable
 * only from inside this package are deliberately not exported — an export is a
 * promise to keep something working, and a promise nobody asked for is pure
 * cost. `npm run report:unused` is how the list is kept honest; removals are
 * made one at a time, after checking declared external consumers too, because
 * a benchmark may consume these packages from outside this repository.
 */

export { readFileTool, type ReadFileOptions } from "./filesystem/readFile.js";
export type { Footprint, FootprintDiff } from "./execution/commandFootprint.js";
export {
  deleteFileTool,
  editFileTool,
  writeFileTool,
  type FileEditToolOptions,
} from "./editing/fileEdits.js";
export { workspaceWarningRecheck } from "./editing/patch/recheck.js";
export {
  journalDirectory,
  recoverJournals,
  type RecoveredJournal,
} from "./editing/patch/journal.js";
export { describeRecovery } from "./editing/patch/recovery.js";
export { findFilesTool } from "./filesystem/findFiles.js";
export {
  isSensitiveEnvironmentName,
  resolveRealWithinWorkspace,
  resolveWithinWorkspace,
  statKind,
  ToolArgumentError,
} from "./common.js";
export {
  expandFileMentions,
  expandMcpMentions,
  fencedBlock,
  type McpMentionExpansion,
  type McpMentionReader,
  type MentionExpansion,
  type MentionImage,
} from "./chat/mentions.js";
export {
  // The plural forms are the editor's review API: VS Code captures, validates,
  // finalizes or undoes a whole patch's worth of files at once. Only the
  // singular helpers they are built from stay internal.
  finalizeEditSnapshots,
  undoEditSnapshots,
  validateEditSnapshots,
  capturePatchReviewSnapshots,
  finalizePatchReviewSnapshots,
  undoPatchReviewSnapshots,
  validatePatchReviewSnapshots,
  type EditSnapshot,
  type EditSnapshotBefore,
  type PatchReviewSnapshot,
  type PatchReviewSnapshotBefore,
  type PatchReviewState,
  type UndoEditResult,
  type ValidateEditResult,
} from "./editing/editReview.js";
export {
  pruneRunEvents,
  pruneTranscripts,
  transcriptUsage,
  type PruneResult,
  type TranscriptUsage,
} from "./chat/transcriptRetention.js";
export {
  composeCodingSystemMessage,
  composeCodingSystemPrompt,
  loadProjectInstructions,
  PROJECT_INSTRUCTIONS_FILENAME,
  SHARED_INSTRUCTIONS_FILENAME,
  projectInstructionsBlock,
  workspaceExecutionBlock,
  type ProjectInstructions,
  type ComposedCodingSystemPrompt,
  type WorkspaceExecutionContext,
} from "./config/projectInstructions.js";
export {
  type AwaitReason,
  BackgroundProcessManager,
  type BackgroundProcessOptions,
  createBackgroundProcessTools,
  type ProcessOutputEvent,
} from "./execution/backgroundProcess.js";
export {
  endpointLocation,
  globalConfigPath,
  loadGlobalConfig,
  loadGlobalConfigCatalog,
  loadHostSettings,
  modelApiKey,
  parseGlobalConfigCatalogText,
  parseGlobalConfigText,
  profileCards,
  type LoadedConfig,
  type LoadedConfigCatalog,
  type LoadedHostSettings,
  type ProfileCard,
} from "./config/globalConfig.js";
export {
  loadWorkspacePolicy,
  withWorkspacePolicy,
  WORKSPACE_POLICY_FILENAME,
  WorkspacePolicyError,
  type WorkspacePolicy,
} from "./config/workspacePolicy.js";
export { createLspTools, type LspToolOptions } from "./lsp/tools.js";
export { readErrorDiagnostics } from "@localharness/lsp-bridge";
export {
  connectLspServers,
  type ConnectLspOptions,
  type LspRuntime,
  type LspServerFailure,
} from "./lsp/servers.js";
export {
  probeLspServers,
  type LspProbeResult,
  type ProbeLspOptions,
} from "./lsp/doctor.js";
export {
  connectMcpServers,
  type ConnectMcpOptions,
  type McpAdapterOptions,
  type McpAdapterSet,
  type McpRuntime,
  type McpServerFailure,
  type McpSkippedTool,
  type McpToolCaller,
  type McpToolProgressEvent,
} from "./mcp/tools.js";
export {
  createWebTools,
  webFetchTool,
  webSearchTool,
  type WebFetchToolOptions,
  type WebSearchToolOptions,
} from "./web/tools.js";
export {
  consultDiff,
  consultExpertTool,
  consultPrompt,
  redactSecrets,
  type ConsultRunner,
  type ConsultRunResult,
  type ConsultToolOptions,
} from "./consult/tool.js";
export { type EditorConsultant, type EditorConsultRequest } from "./consult/editor.js";
export {
  formatConsultPreview,
  privateConsultTool,
  type ConsultApproval,
  type ConsultApprovalFn,
  type ConsultPreview,
  type ConsultTransport,
  type PrivateConsultOptions,
} from "./consult/private.js";
export { createConsultAudit, type ConsultAudit, type ConsultAuditRecord } from "./consult/audit.js";
export type { WorkspaceVocabulary } from "./consult/workspaceVocabulary.js";
export {
  createMemoryTools,
  memoryDatabasePath,
  MemoryUnavailableError,
  SessionMemory,
  type MemoryKind,
  type MemoryRecord,
  type MemorySearchResult,
  type MemoryOpenOptions,
  openMemoryBackend,
  LocalMemoryBackend,
  importMemoryDirectory,
  parseMemoryMarkdown,
  type MemoryBackend,
  type ImportReport,
  type ParsedMemoryFile,
  MemoryStore,
  httpEmbedder,
  workspaceKey,
  CodeIndex,
  codeIndexPath,
  codebaseSearchTool,
  hashFile,
  type CodeChunkHit,
  type CodeIndexRefresh,
  type CodeSearchResult,
} from "./memory/index.js";
export {
  artifactsDirectory,
  artifactsIndexPath,
  ARTIFACTS_INDEX_FILENAME,
  ARTIFACTS_SERVER_FILENAME,
  defaultArtifactsDirectory,
  readArtifactIndex,
  resolveWithinArtifacts,
  type ArtifactEntry,
  type ArtifactIndex,
  type ArtifactServerRecord,
} from "./artifacts/store.js";
export {
  createArtifactTools,
  type ArtifactToolOptions,
} from "./artifacts/tools.js";
export {
  ArtifactHubClient,
  ArtifactHubConfigError,
  HUB_PUSH_RETRIES,
  HUB_PUSH_TIMEOUT_MS,
  MIN_HUB_TOKEN_CHARS,
  encodeArtifactPush,
  readArtifactHubTokenFile,
  type ArtifactHubClientOptions,
  type ArtifactHubPushResult,
  type ArtifactHubTarget,
  type HubFetch,
  type HubFetchInit,
  type HubFetchReply,
} from "./artifacts/hubClient.js";
export { ARTIFACTS_PROMPT_BLOCK, artifactsPromptBlock } from "./artifacts/prompt.js";
// Browser tests: the tools, the host-owned session lifecycle and the prompt block.
export { createBrowserTools, type BrowserToolOptions } from "./browser/tools.js";
export { BrowserSessionManager, type BrowserSessionOptions } from "./browser/session.js";
export { browserPromptBlock } from "./browser/prompt.js";
export { secretNamesSync } from "./browser/secrets.js";
export {
  ARTIFACT_PAGE_CSP,
  ARTIFACT_STATIC_CSP,
  artifactServerStatus,
  ensureArtifactServer,
  markdownWrapperPage,
  readArtifactServerRecord,
  startArtifactServer,
  stopArtifactServer,
  type ArtifactServerHandle,
  type ArtifactServerStatus,
} from "./artifacts/server.js";
export {
  DEFAULT_RESTART_BACKOFF_MS,
  type ServerLifecycleEvent,
} from "./restartGate.js";
export {
  renameSymbolTool,
  type RenameSymbolToolOptions,
} from "./lsp/renameSymbol.js";
export { searchTextTool, type SearchTextOptions } from "./filesystem/searchText.js";
export type {
  ConceptualCandidate,
  ConceptualSearchLimits,
  ConceptualSearchReport,
  ConceptualSearchResult,
} from "./analysis/retrieval/conceptualSearch.js";
export { changeImpactTool } from "./analysis/changeImpact.js";
export { gitBlameTool, gitDiffTool, gitLogTool, gitStatusTool } from "./git/tools.js";
export {
  AUTO_COMMIT_BRANCH,
  autoCommitAppliesTo,
  commitVerifiedMutation,
  undoLastVerifiedMutation,
  withVerifiedMutationCommit,
  type AutoCommitOutcome,
  type UndoAutoCommitOutcome,
} from "./git/autoCommit.js";
export { walkWorkspace, EXCLUDED_DIRECTORIES } from "./filesystem/workspaceWalk.js";
export { dependencyTool } from "./analysis/dependencyTools.js";
export {
  resolveShell,
  runCommandTool,
  type ShellChoice,
  type ShellIdentity,
} from "./execution/runCommand.js";
export {
  currentProcessIsolation,
  type ProcessIsolationDescriptor,
  type ToolProcessNetwork,
} from "./execution/process/spawnToolProcess.js";
export {
  execToolProcess,
  type ExecToolProcessOptions,
  type ExecToolProcessResult,
} from "./execution/process/execToolProcess.js";
export { runGit, type GitOutput } from "./git/tools.js";
export {
  createTranscriptWriter,
  defaultTranscriptPath,
  transcriptsDirectory,
  type TranscriptWriter,
} from "./chat/transcriptWriter.js";
export {
  createRunEventSink,
  defaultRunEventPath,
  runsDirectory,
  RunEventSink,
  RunEventSinkExistsError,
} from "./chat/runEventSink.js";
export {
  deleteChat,
  listChats,
  readChatEvents,
  resolveChatPath,
  type ChatSummary,
} from "./chat/chatStore.js";
export {
  isEncryptedHeaderLine,
  type LineCodec,
  plainCodec,
  StorageIntegrityError,
  type StoragePurpose,
} from "./storage/jsonlCodec.js";
export {
  type ChatRecorder,
  createChatRecorder,
  NOT_RECORDING_MESSAGE,
  RECORDING_ENV,
  type RecordingMode,
  type RecordingPolicy,
  resolveRecording,
} from "./storage/chatRecorder.js";
export {
  changePassphrase,
  decodeRecoveryKey,
  defaultKeyringPath,
  describeKeyring,
  deserializeKeys,
  encodeRecoveryKey,
  exportKey,
  importKey,
  initKeyring,
  type KdfParams,
  keyringExists,
  rotateKey,
  serializeKeys,
  type StorageKeys,
  unlockKeyring,
} from "./storage/keyring.js";
export { encryptedCodec } from "./storage/lineCipher.js";
export {
  type MigrationAction,
  type MigrationEntry,
  type MigrationOptions,
  migrateStorage,
} from "./storage/migrate.js";
export {
  type ChatResume,
  type ChatStorage,
  type ChatStorageOptions,
  createChatStorage,
} from "./storage/chatStorage.js";
// Mirroring a chat onto another machine. Off unless a host passes a factory:
// the tee forwards what the recorder wrote, the client posts it to a hub, the
// redactor is the owner's optional look at what is about to leave.
export {
  type MirrorOrigin,
  type MirrorSink,
  type MirrorSinkFactory,
  type MirrorSinkHooks,
  withMirror,
} from "./mirror/mirrorSink.js";
export { createMirrorGate, type MirrorGate } from "./mirror/mirrorGate.js";
// What a viewer left, parked on the owner's machine: never a command, always a
// message the person here decides what to do with.
export {
  createMirrorInbox,
  type MirrorInbox,
  type MirrorInboxItem,
  type MirrorInboxOptions,
} from "./mirror/mirrorInbox.js";
export {
  MirrorClient,
  type MirrorClientOptions,
  type MirrorFetch,
  type MirrorFetchInit,
  type MirrorFetchReply,
  type MirrorIncoming,
  type MirrorProgress,
} from "./mirror/mirrorClient.js";
export {
  createMirrorRedactor,
  type MirrorRedactor,
  type MirrorRedactorOptions,
} from "./mirror/mirrorRedact.js";
export {
  createMirrorHandle,
  createMirrorSinkFactory,
  expandHomePath,
  MIRROR_HOST_ENV,
  MIRROR_REDACT_ENV,
  MIRROR_TOKEN_FILE_ENV,
  MIRROR_URL_ENV,
  MirrorConfigError,
  mirrorFromEnv,
  mirrorEnvWithConfig,
  mirrorIdForTranscript,
  mirrorSettingsFromEnv,
  type MirrorHostHandle,
  normalizeMirrorUrl,
  readMirrorTokenFile,
  type MirrorSettings,
} from "./mirror/mirrorTarget.js";
// Handing a finished chat to a memory service (storage.consolidate). Off unless
// a profile enables it: the same tee as the mirror, a verified acknowledgement,
// and a queue that never holds chat text.
export {
  CONSOLIDATE_DELETE_DISABLED,
  type ConsolidateSummary,
  ConsolidateTokenError,
  type Consolidator,
  type ConsolidatorOptions,
  createConsolidator,
  readConsolidateToken,
} from "./consolidate/consolidator.js";
export {
  CONSOLIDATE_QUEUE_FILE,
  CONSOLIDATED_REGISTER_FILE,
  type ConsolidatedRecord,
  type ConsolidateQueueEntry,
  ConsolidateStore,
  type ConsolidateStoreOptions,
} from "./consolidate/consolidateStore.js";
export {
  type ConsolidateAck,
  type ConsolidateChatInfo,
  type ConsolidateFetch,
  type ConsolidateRequest,
  consolidateBody,
  deliverChat,
  verifyConsolidateAck,
} from "./consolidate/consolidateProtocol.js";

import type { ToolAdapter } from "@localharness/protocol";
import { deleteFileTool, editFileTool, writeFileTool } from "./editing/fileEdits.js";
import { dependencyTool } from "./analysis/dependencyTools.js";
import { gitBlameTool, gitDiffTool, gitLogTool, gitStatusTool } from "./git/tools.js";
import { findFilesTool } from "./filesystem/findFiles.js";
import { readFileTool } from "./filesystem/readFile.js";
import { searchTextTool, type SearchTextOptions } from "./filesystem/searchText.js";

export interface DefaultToolOptions {
  /** Bounded local conceptual-search fallback. */
  search?: SearchTextOptions;
  /** Per-profile cap for one read_file observation. */
  maxReadFileChars?: number;
}

/**
 * Construct the filesystem toolset around one immutable workspace boundary.
 * Terminal execution is excluded because hosts attach it under a separate
 * policy and explicit shell identity; this function returns only the common,
 * deterministic file operations shared by CLI and VS Code.
 */
export function createDefaultTools(
  workspaceRoot: string,
  options: DefaultToolOptions = {},
): ToolAdapter[] {
  return [
    // Navigation: find_files answers "where is the file called X" and questions
    // about the shape of the tree; search_text answers "where does this text
    // appear". An A/B campaign measured them as the two load-bearing
    // primitives, each on its own kind of question, and measured the other
    // observation tools as inert or worse. See the note below this function.
    findFilesTool(workspaceRoot),
    searchTextTool(workspaceRoot, options.search),
    readFileTool(workspaceRoot, { maxContentChars: options.maxReadFileChars }),
    gitStatusTool(workspaceRoot),
    gitDiffTool(workspaceRoot),
    gitLogTool(workspaceRoot),
    gitBlameTool(workspaceRoot),
    dependencyTool(workspaceRoot),
    // Three file tools, one transaction behind all of them
    // (editing/transaction.ts): edit_file for one replacement, write_file for
    // a new file or a full rewrite, delete_file to remove one.
    //
    // apply_patch was removed. In the local-model transcripts recorded before
    // the removal it failed 58 times in 197 finished calls (29%), nearly
    // always on its grammar or on a hunk that did not match; in the first
    // local session that had all three the model never chose it,
    // and 31 of its 33 edit_file/write_file calls succeeded — the two failures
    // were an old_string identical to its new_string.
    editFileTool(workspaceRoot),
    writeFileTool(workspaceRoot),
    deleteFileTool(workspaceRoot),
  ];
}

/*
 * Removed from the catalog after 228 measured cases across
 * two models and two fixtures — one asking where a piece of content lives, one
 * asking about the shape of the tree — and later deleted from the source,
 * past the review date the removal had set itself:
 *
 * - `get_project_map`: not merely inert. On Nemotron's structural question,
 *   having it cost 4x the context (1.187 against 292 bytes): the model calls it
 *   first, receives 600-900 bytes of map that do not contain the answer, and
 *   has to call find_files anyway.
 * - `list_directory`: inert on both fixtures and both models, and it is the
 *   tool models crawl the tree with — eight consecutive calls — when the right
 *   one is missing.
 * - `get_architecture_map`: the one generation it was kept for in Q2 never
 *   reproduced on three models, while its cost did.
 * - `get_syntax_symbols`: models prefer read_file. In the single repetition
 *   where it was chosen it cost 3.825 bytes against 657 for the same answer.
 *
 * Together they were 3.000 of 13.255 schema bytes, paid on every generation.
 * `run_tests`, removed two days earlier, went with them. Git history has the
 * adapters for anyone who wants to measure them again.
 */
