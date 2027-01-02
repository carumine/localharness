/**
 * The web host: one browser chat composed from the shared core.
 *
 * This module is an adapter, not a second agent. The orchestrator, the policy,
 * the tools, the transcript and the run contract are the ones every other
 * surface uses; what lives here is the wiring between them and a browser —
 * turning host events into messages the page can render, and turning a page's
 * clicks back into the decisions the core is waiting on.
 *
 * Two rules shape the whole file:
 *
 *   - the session never decides whether a tool succeeded. It forwards a request
 *     to the policy and, when the policy asks, to the user; the verdict comes
 *     back from the core and is written to the transcript, which stays the
 *     record. `snapshot()` is a view of that record, never a substitute for it.
 *   - nothing that would change the shape of a running turn is allowed while one
 *     is running. Permission mode and profile switching both refuse when busy,
 *     so a turn cannot be reconfigured underneath itself.
 */
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import {
  historyFromEvents,
  latestChatProfile,
  latestPlanFromEvents,
  LspSelfCorrection,
  policyFromConfig,
  Transcript,
  transcriptJsonlBytes,
  TurnOrchestrator,
  type DuringTurnMessage,
  type GenerateFn,
  type ImagesConfig,
  type LocalHarnessConfig,
  type SpeechAutoplay,
  type SpeechConfig,
  type TranscriptionConfig,
} from "@localharness/core";
import {
  artifactBuildId,
  composeHostTools,
  composeUserTurn,
  createGenerateFn,
  createRunProjectionState,
  diagnosticCapabilities,
  drainDuringTurnMessages,
  formatSessionCost,
  hostDiagnosticReport,
  contextWindow,
  imageSupport,
  type UploadedDocument,
  nonSensitiveConfigSummary,
  observeProviderFailure,
  modelReadiness,
  probeRuntime,
  unreachableMessage,
  productVersion,
  profileOrchestratorOptions,
  selfCorrectionGuardConfig,
  retiredKeysNotice,
  HostMemory,
  memoryOpenOptions,
  parseCompactCommand,
  chatHelpText,
  memoryCommandText,
  parseChatCommand,
  profileListText,
  statusCommandText,
  unknownChatCommandText,
  type ChatCommand,
  type ChatCommandName,
  type QueuedChatMessage,
  applyRecordCommand,
  parseRecordCommand,
  recordingStatus,
  sessionPromptOptions,
  type OpenedMemory,
  projectTranscriptEvent,
  renderDiagnosticReport,
  type ProviderFailureObservation,
  ChangeJournal,
  ChangeUndoRefused,
  MAX_UNDO_ALL,
  undoRefusedByPolicy,
  type ChangeFileContent,
  type ChangesReply,
  type ChangeUndoResult,
} from "@localharness/host";

import {
  RunEventBuffer,
  runFinished,
  type ChatMessage,
  type RunFinishedDecision,
  type TranscriptEvent,
} from "@localharness/protocol";
import { LlamaCppClient } from "@localharness/provider-llamacpp";
import {
  BackgroundProcessManager,
  connectLspServers,
  connectMcpServers,
  createChatStorage,
  resolveRecording,
  unlockKeyring,
  type StorageKeys,
  describeRecovery,
  endpointLocation,
  loadGlobalConfigCatalog,
  loadProjectInstructions,
  loadWorkspacePolicy,
  modelApiKey,
  profileCards,
  pruneRunEvents,
  pruneTranscripts,
  readErrorDiagnostics,
  recoverJournals,
  resolveChatPath,
  resolveRealWithinWorkspace,
  resolveShell,
  withWorkspacePolicy,
  workspaceWarningRecheck,
  type LspRuntime,
  type McpRuntime,
  type ProjectInstructions,
  type ChatRecorder,
  type ChatStorage,
  type RunEventSink,
  type WorkspacePolicy,
} from "@localharness/tools-node";
import {
  imageServiceHealthy,
  MAX_IMAGE_PROMPT_CHARS,
  requestPicture,
  sourceImage,
  type SourceImage,
} from "../images/imageService.js";
import { DecisionCoordinator, type WebDecision } from "./decisions.js";
import {
  confirmationDetail,
  sanitizeDocuments,
  sanitizeImages,
} from "./presentation.js";
import { resolveWorkspaceDirectory, workspaceChatRoot } from "./workspace.js";

/** The slash commands the web chat box accepts (see @localharness/host chatCommands). */
const WEB_CHAT_COMMANDS: readonly ChatCommandName[] = ["help", "status", "memory", "new", "profile", "compact", "record"];
const MAX_QUEUED_MESSAGES = 20;

export type WebPermissionMode = "profile" | "ask" | "allow" | "deny";
export type WebSessionMode = "chat" | "workspace";

const ARTIFACT_CHAT_SYSTEM_MESSAGE = [
  "You are LocalHarness, a helpful private AI assistant.",
  "This conversation has a private artifact workspace rather than a user-selected project.",
  "Use web_fetch when current external information is needed, and cite the pages you actually fetch.",
  "When the user asks for an artifact, create it in the private workspace, run the relevant scripts or checks, and name the finished file so the browser can offer it for download.",
  "Never claim that a search, command, or file change happened unless its tool result confirms it.",
].join(" ");

export interface WebSessionOptions {
  /** Workspace root in workspace mode; private transcript storage in chat mode. */
  workspaceRoot: string;
  /** The web page uses chat mode with app-owned storage and no workspace tools. */
  mode?: WebSessionMode;
  /** Stable chat-store identity; workspace mode derives one from the resolved root. */
  chatRoot?: string;
  /** Overrides for isolated tests and embedders; default under the selected home. */
  transcriptsDirectory?: string;
  runsDirectory?: string;
  profile?: string;
  env?: NodeJS.ProcessEnv;
}

export interface WebSessionSnapshot {
  mode: WebSessionMode;
  workspace?: { name: string; path: string };
  profile: string;
  profiles: ReturnType<typeof profileCards>;
  model?: string;
  endpoint: string;
  location: "local" | "remote";
  connected?: boolean;
  contextSize?: number;
  supportsImages: boolean;
  /**
   * What the endpoint says it is serving, when that says more than the profile.
   *
   * A local profile names its model `local-model` because llama-server answers
   * to any name; the model actually loaded is whichever one was last started on
   * the workstation. Reported only when the endpoint serves exactly one model,
   * which is the case where its name is the answer.
   */
  servedModel?: string;
  /**
   * Present only while the active profile declares a transcription service, and
   * that presence is the whole permission: a surface shows a microphone when
   * this is here and hides it when it is not, so switching to a profile that
   * does not declare one takes the microphone away with it. `maxSeconds` rides
   * along because the recorder's ceiling belongs to the configured service, not
   * to a constant inside a client; `available` is the last health check, absent
   * until one has run.
   */
  transcription?: { maxSeconds: number; available?: boolean };
  /**
   * Present only while the active profile declares a speech service, and that
   * presence is the whole permission here too: a surface offers to read answers
   * aloud when this is here and stays silent when it is not, so switching to a
   * profile that declares no service takes the voice away with it.
   *
   * Only `autoplay` crosses. It is the one field the page needs in order to
   * decide anything — whether an answer is spoken unprompted — and the endpoint,
   * the voice name and the ceilings stay on the host, where the request that
   * uses them is made. A page that knew the address of the synthesiser would be
   * a page one injected script could dial.
   */
  speech?: { autoplay: SpeechAutoplay };
  /**
   * Present only while the active profile declares an image service, and that
   * presence is the whole permission, as it is for the two services above: a
   * surface offers an image mode when this is here and has none when it is not.
   *
   * Nothing about WHERE the service lives crosses, for the reason `speech`
   * gives. `available` is the last health check, absent until one has run: it
   * is what lets the control say the service is down before anyone has waited
   * half a minute for a picture that was never going to arrive.
   *
   * `shared` says the image service and the chat model are declared at the
   * same address, which on a machine with one GPU and one open port means they
   * take turns: whichever is running IS what the endpoint is, and the other is
   * not there. The page needs to know, because then the mode is not a choice.
   * With the image server up there is no chat model to send a message to, and
   * asking someone to press a control before a photograph is accepted — while
   * the page tells them to start a vision model that the busy port will refuse
   * — is the failure this field exists to end.
   */
  images?: { available?: boolean; shared?: true };
  /**
   * Whether the active chat reaches the disk. Present once recording is a
   * choice (a `storage:` section, an override, or a chat the user stopped);
   * absent, every chat is recorded as it always was.
   */
  recording?: {
    on: boolean;
    /** Events of this chat not on disk. */
    held: number;
    /** False when the workspace policy forbids recording. */
    allowed: boolean;
    encrypted: boolean;
    text: string;
  };
  /**
   * Present only when `~/.localharness/config.yaml` does not exist and the
   * built-in defaults run: the path the file is looked for at, so the page can
   * say where to write it instead of showing only "offline".
   */
  missingConfig?: string;
  busy: boolean;
  /** Messages waiting for the current turn, compaction or image request. */
  queued: number;
  /** This host accepts messages while a turn is running. */
  queuesMessages: true;
  permissionMode: WebPermissionMode;
  /**
   * The SSH override, distinct from the effective policy in `policies`: a
   * control has to show the choice that was made, not the outcome it produced,
   * or "use the profile's policy" and "allow" become indistinguishable whenever
   * the profile already allows it.
   */
  sshMode: WebSshMode;
  /** Session modes never lift a profile deny: clients may offer `allow` freely. */
  deniesHold: true;
  policies: Record<string, string>;
  services: string[];
  recovery?: string;
  events: readonly TranscriptEvent[];
  pendingDecisions: ReturnType<DecisionCoordinator["pending"]>;
  /** Basename of the transcript being appended to, so the UI can mark it current. */
  chatId: string;
}

type Publisher = (message: unknown) => void;

/**
 * The config a turn actually runs under, given the session's permission mode.
 *
 * `profile` means "whatever the profile on disk says" and returns it untouched.
 * Any other mode overrides the file, terminal and MCP policies together: a mode
 * that tightened writes but left the terminal alone would be a permission the
 * user never chose.
 * The result is derived on demand and never written back to the catalogue, so
 * the override dies with the session rather than editing the user's config.
 */
function configWithPermissions(
  profile: LocalHarnessConfig,
  mode: WebPermissionMode,
): LocalHarnessConfig {
  // `webPolicy` and `sensitiveFiles` are the profile's promise for
  // confidential code, not a session mode: they are left as written (the CLI
  // does the same, see apps/cli/src/chat/sessionPermissions.ts).
  if (mode === "profile") return profile;
  // A `deny` written in the profile is its promise (no terminal on a client's
  // laptop, say): no session mode lifts it, from any device. `allow` and `ask`
  // loosen what the profile asks about, never what it denies; a `deny` session
  // still tightens everything. The CLI applies the same rule
  // (apps/cli/src/chat/sessionPermissions.ts, `sessionPolicy`).
  const tools = profile.tools;
  const keep = <P extends string | undefined>(policy: P) => (policy === "deny" ? policy : mode);
  return {
    ...profile,
    tools: {
      ...tools,
      fileWritesPolicy: keep(tools.fileWritesPolicy),
      terminalPolicy: keep(tools.terminalPolicy),
      mcpPolicy: keep(tools.mcpPolicy),
      // As in the CLI: stated, it follows the mode; destructiveCommands never does.
      ...(tools.mcpReadOnlyPolicy === undefined ? {} : { mcpReadOnlyPolicy: keep(tools.mcpReadOnlyPolicy) }),
    },
  };
}
/** Override only the SSH policy for this session, without touching other knobs. */
export function configWithSshPolicy(
  profile: LocalHarnessConfig,
  sshMode: "allow" | "deny" | "profile",
): LocalHarnessConfig {
  if (sshMode === "profile") return profile;
  return {
    ...profile,
    tools: {
      ...profile.tools,
      sshPolicy: sshMode === "allow" ? "allow" : "blocked",
    },
  };
}

export type WebSshMode = "allow" | "deny" | "profile";

/**
 * Whether a request to the image service was admitted, and if not, why.
 *
 * Reasons rather than a boolean, unlike `submit()`: the HTTP adapter has two
 * different things to say. A busy session or a profile without the service is
 * the session's own state (409); a picture that is not a picture is a request
 * that will never be acceptable however often it is retried (400).
 */
export type ImageAdmission =
  | { accepted: true }
  | { accepted: false; reason: "busy" | "empty" | "no_service" | "too_long" | "unreadable_image" };

/**
 * Strip image parts for a server that cannot accept them, leaving a marker.
 *
 * The marker matters: silently dropping an attachment would let the model answer
 * about an image it never received, and read as if it had looked. Saying the
 * image was omitted keeps the model's answer honest about what it saw.
 */
/**
 * The version of the package this module shipped in.
 *
 * Where that `package.json` sits depends on the build: `tsc` keeps this file at
 * `dist/host/session.js`, two levels below it, while a bundle (a deployed host)
 * flattens everything into one file one level below. Both are tried, nearest
 * first, so moving the module into `host/` does not turn its diagnostics into
 * "unknown".
 */
export async function webPackageVersion(): Promise<string> {
  for (const candidate of [join(__dirname, "..", "package.json"), join(__dirname, "..", "..", "package.json")]) {
    const version = await productVersion(candidate);
    if (version !== "unknown") return version;
  }
  return "unknown";
}

/** How often an idle session asks its endpoint what it is serving. */
export const CAPABILITY_REFRESH_MS = 30_000;
/** Budget for one health check of the transcription service. */
const TRANSCRIPTION_HEALTH_TIMEOUT_MS = 2_500;

/**
 * The model name worth showing, from what the endpoint reported.
 *
 * llama-server lists exactly one model, and its id is the loaded file — the
 * one fact a local profile's `local-model` hides. A catalogue that lists many
 * says nothing about which one this profile uses, so it yields nothing.
 */
export function servedModelLabel(ids: readonly string[], label: string): string | undefined {
  if (ids.length !== 1) return undefined;
  return label === "" || label === "no model id" ? undefined : label;
}

/**
 * Ask a whisper.cpp server whether it is up, without letting it hold a request.
 *
 * `/health` is the server's own readiness route: 200 once the model is loaded.
 * Anything else — an error, a timeout, a 503 while loading — counts as not
 * available, which is what the microphone then says before anyone records.
 */
export async function transcriptionHealthy(apiBase: string, timeoutMs = TRANSCRIPTION_HEALTH_TIMEOUT_MS): Promise<boolean> {
  try {
    const response = await fetch(`${apiBase.replace(/\/+$/, "")}/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    await response.body?.cancel().catch(() => undefined);
    return response.ok;
  } catch {
    return false;
  }
}

function withoutImageInputs(messages: ChatMessage[]): ChatMessage[] {
  const marker = "[Attached image omitted: the current server is text-only.]";
  return messages.map((message) => {
    if (!Array.isArray(message.content)) return message;
    const text = message.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("");
    return { ...message, content: text ? `${text}\n\n${marker}` : marker };
  });
}

/**
 * Classify how a run ended, for the RunEventV1 contract.
 *
 * The order is the meaning, and it is the same order every host uses. A policy
 * denial outranks everything, because nothing after it happened. An unverified
 * mutation outranks a plain tool failure, because the two send a reader to
 * different places: the first says suspect the workspace, the second says a
 * command exited non-zero. Only when none of those hold does the turn's own
 * stop reason decide, and an unrecognised reason falls through to `failed`
 * rather than to success.
 */
function finishedDecision(
  stopReason: string,
  policyDenied: boolean,
  mutationVerificationFailed: boolean,
  toolFailedWithChanges: boolean,
): RunFinishedDecision {
  if (policyDenied) return runFinished("denied", "policy_denied");
  if (mutationVerificationFailed) {
    return runFinished("failed", "mutation_verification_failed");
  }
  if (toolFailedWithChanges) return runFinished("failed", "tool_failed");
  if (stopReason === "completed") return runFinished("succeeded", "completed");
  if (stopReason === "cancelled") return runFinished("cancelled", "cancelled");
  return runFinished("failed", stopReason);
}

/**
 * One browser chat. Policy and verification remain inside the shared core.
 *
 * Constructed only through `create()`, which does the asynchronous work — the
 * workspace check, journal recovery, config and service startup — that a
 * constructor cannot. The private constructor then receives everything already
 * resolved, so an instance is never half-built.
 */
export class WebSession {
  /**
   * Build a session for one workspace, with its services already connected.
   *
   * The workspace is resolved and confirmed to be a directory before anything
   * else touches it: every path the tools later confine themselves to is
   * relative to this root, so a bad root must fail here rather than deeper in.
   */
  static async create(
    options: WebSessionOptions,
    publish: Publisher,
  ): Promise<WebSession> {
    const mode = options.mode ?? "workspace";
    const env = { ...(options.env ?? process.env) };
    if (options.profile) env.LOCALHARNESS_PROFILE = options.profile;
    const workspaceRoot = mode === "workspace"
      ? await resolveWorkspaceDirectory(options.workspaceRoot)
      : resolve(options.workspaceRoot);
    const workspaceStat = await stat(workspaceRoot);
    if (!workspaceStat.isDirectory()) {
      throw new Error(`${workspaceRoot} is not a directory`);
    }

    // Recovery is the first workspace operation. No prompt or tool may observe
    // a transaction that a previous process left half-published.
    const recovery = describeRecovery(await recoverJournals(workspaceRoot));
    const chatStorageRoot = options.chatRoot ?? (mode === "workspace" ? workspaceChatRoot(workspaceRoot) : workspaceRoot);
    const home = process.platform === "win32"
      ? env.USERPROFILE ?? env.HOME ?? homedir()
      : env.HOME ?? homedir();
    const transcriptsDirectory = options.transcriptsDirectory ?? join(home, ".localharness", "transcripts");
    const runsDirectory = options.runsDirectory ?? join(home, ".localharness", "runs");
    const catalog = await loadGlobalConfigCatalog(env);
    const workspacePolicy = mode === "workspace"
      ? await loadWorkspacePolicy(workspaceRoot)
      : undefined;
    const instructions = mode === "workspace"
      ? await loadProjectInstructions(workspaceRoot)
      : undefined;

    // LOCALHARNESS_API_BASE overrides the profile's endpoint without editing the
    // profile: it is how a test or an operator points this session at another
    // server for one run. Only the base is replaced; the key, the model name and
    // every policy stay whatever the profile declared.
    const initialConfig = env.LOCALHARNESS_API_BASE
      ? {
          ...catalog.active.config,
          model: { ...catalog.active.config.model, apiBase: env.LOCALHARNESS_API_BASE },
        }
      : catalog.active.config;

    // Apply the fixed shared transcript cap before this session creates its own
    // file. A locked file or concurrent host may survive until the next
    // startup, but retention hygiene must never prevent a chat from opening.
    await Promise.all([
      pruneTranscripts(undefined, transcriptsDirectory),
      pruneRunEvents(undefined, runsDirectory),
    ]).catch(() => undefined);

    // Background processes and MCP are started once per session and shared by
    // every turn. LSP servers start on demand per project root. Lifecycle events
    // are republished to the page as they happen, so a server that dies is
    // visible in the UI rather than only in a later failure. A server that
    // fails to start is recorded in the runtime's failure list and does not
    // abort the session.
    const processManager = new BackgroundProcessManager({
      onOutput: (event) => publish({ type: "process_output", ...event }),
    });
    const lifecycle = (kind: "mcp" | "lsp") =>
      (event: { server: string; kind: string; detail: string }) =>
        publish({ type: "service_event", service: kind, ...event });
    const mcpRuntime = await connectMcpServers(
      mode === "workspace" ? initialConfig.mcp : undefined,
      {
      cwd: workspaceRoot,
      clientName: "LocalHarness Web",
      allowSsh: initialConfig.tools.sshPolicy === "allow",
      onServerEvent: lifecycle("mcp"),
      onToolProgress: (event) => publish({ type: "mcp_progress", ...event }),
      },
    );
    const lspRuntime = await connectLspServers(
      mode === "workspace" ? initialConfig.lsp : undefined,
      workspaceRoot,
      {
        clientName: "LocalHarness Web",
        allowSsh: initialConfig.tools.sshPolicy === "allow",
        onServerEvent: lifecycle("lsp"),
      },
    );

    // The page cannot ask for a passphrase: with encryption required the key
    // comes from storage.keyEnv, or the store stays locked and writes nothing.
    let storageKeys: StorageKeys | undefined;
    if (initialConfig.storage?.encryption === "required") {
      try {
        storageKeys = await unlockKeyring({
          env,
          ...(initialConfig.storage.keyEnv ? { keyEnv: initialConfig.storage.keyEnv } : {}),
        });
      } catch (error) {
        console.warn(`[localharness] storage: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (!storageKeys) {
        console.warn("[localharness] storage: encryption is required and the key is not unlocked; chats will not be written");
      }
    }
    const recording = resolveRecording({
      ...(initialConfig.storage ? { storage: initialConfig.storage } : {}),
      env,
      ...(workspacePolicy ? { workspacePolicy } : {}),
    });
    const storage = createChatStorage({
      ...(initialConfig.storage ? { encryption: initialConfig.storage.encryption } : {}),
      ...(storageKeys ? { keys: storageKeys } : {}),
      recording,
      transcriptsDirectory,
      runsDirectory,
    });
    // Memory across sessions, in both modes: a project remembers its
    // decisions, and the private chat its user.
    const hostMemory = new HostMemory();
    const memory = await hostMemory.open(initialConfig, workspaceRoot, env, memoryOpenOptions(storage, storageKeys));
    if (memory.problem) console.warn(`[localharness] ${memory.problem}`);

    return new WebSession(
      workspaceRoot,
      mode,
      chatStorageRoot,
      transcriptsDirectory,
      catalog.profiles.map((profile) => ({ name: profile.name, config: profile.config })),
      catalog.active.name,
      initialConfig,
      env,
      workspacePolicy,
      instructions,
      processManager,
      mcpRuntime,
      lspRuntime,
      publish,
      recovery,
      hostMemory,
      memory,
      storage,
      storageKeys,
      catalog.active.source === "defaults" ? catalog.active.path : undefined,
    );
  }

  private config: LocalHarnessConfig;
  private profileName: string;
  private client: LlamaCppClient;
  private orchestrator: TurnOrchestrator;
  // Survives orchestrator rebuilds within this chat; new and reopened chats
  // replace it so each session gets its own first notice.
  private commitNoticeMemory = new Map<string, string>();
  private writer: ChatRecorder;
  private transcript: Transcript;
  /** Events already on disk when an older chat is resumed. */
  private persistedPrefix: TranscriptEvent[] = [];
  private readonly decisions: DecisionCoordinator;
  /** The agent's file changes with their before-states, for `/api/changes`. */
  private readonly changeJournal: ChangeJournal;
  private permissionMode: WebPermissionMode = "profile";
  /** The SSH override this session is running under, as the UI's control shows it. */
  private sshMode: WebSshMode = "profile";
  private contextSize: number | undefined;
  private supportsImages: boolean;
  private servedModel: string | undefined;
  private transcriptionAvailable: boolean | undefined;
  private imagesAvailable: boolean | undefined;
  private refreshTimer: NodeJS.Timeout | undefined;
  /** The startup probe while it runs: the first turn waits for it (bounded by the probe budget), so it knows n_ctx. */
  private startupProbe: Promise<void> | undefined;
  /** When the last probe started; what `refreshIfStale()` measures against. */
  private lastProbeAt = 0;
  /** The probe in flight, shared by every caller that asks while it runs. */
  private probing: { client: LlamaCppClient; done: Promise<void> } | undefined;
  private connected: boolean | undefined;
  private modelCompatible: boolean | undefined;
  private providerFailure: ProviderFailureObservation | undefined;
  private lastStopReason: string | undefined;
  /** Told whenever the active chat becomes another one (new or reopened). */
  private chatChangeListener: ((id: string) => void) | undefined;
  private running = false;
  /** True for the turn/compaction/image operations that accept queued chat. */
  private queueBusy = false;
  private disposed = false;
  private turnController: AbortController | undefined;
  private turnPromise: Promise<void> | undefined;
  /** Messages waiting for the current turn or for a queued command to finish. */
  private messageQueue: QueuedChatMessage[] = [];
  /** The count last published, so that every checkpoint does not repeat it. */
  private postedQueueCount = 0;
  /** Serializes the end-of-turn queue loop, including nested finalizers. */
  private queueProcessing = false;
  /** Holds queued input after an interrupted turn until the user submits again. */
  private holdQueuedMessages = false;
  /** Lets the queue loop submit its own next item without overtaking the rest. */
  private processingQueued = false;
  /** A slash command or recording change that does not start a model turn. */
  private commandPromise: Promise<void> | undefined;
  private activeRun:
    | {
        stream: RunEventBuffer;
        projection: ReturnType<typeof createRunProjectionState>;
      }
    | undefined;

  private constructor(
    private readonly workspaceRoot: string,
    private readonly mode: WebSessionMode,
    private readonly chatStorageRoot: string,
    private readonly transcriptDirectory: string,
    private readonly profileCatalog: Array<{ name: string; config: LocalHarnessConfig }>,
    profileName: string,
    initialConfig: LocalHarnessConfig,
    private readonly env: NodeJS.ProcessEnv,
    private readonly workspacePolicy: WorkspacePolicy | undefined,
    private readonly instructions: ProjectInstructions | undefined,
    private readonly processManager: BackgroundProcessManager,
    private readonly mcpRuntime: McpRuntime,
    private readonly lspRuntime: LspRuntime,
    private readonly publish: Publisher,
    private readonly recovery: string | undefined,
    private readonly hostMemory: HostMemory,
    private memory: OpenedMemory,
    /** Where this session's chats and run contracts are read and written. */
    readonly storage: ChatStorage,
    /** The unlocked storage keys, when the profile requires encryption. */
    private readonly storageKeys: StorageKeys | undefined,
    /** The configuration file's path when it does not exist (built-in defaults). */
    private readonly missingConfig: string | undefined,
  ) {
    this.profileName = profileName;
    this.config = initialConfig;
    this.supportsImages = imageSupport(initialConfig.model.supportsImages);
    this.contextSize = contextWindow(initialConfig.model.contextSize);
    this.client = this.createClient(initialConfig);
    this.decisions = new DecisionCoordinator(publish);
    this.changeJournal = new ChangeJournal(workspaceRoot);
    this.writer = storage.openWriter(this.chatRoot);
    // One transcript listener, three consumers, in this order: the durable
    // writer first, then the run-contract projection when a run is active, then
    // the browser. The page is last on purpose — an event is persisted before it
    // is shown, so nothing can be visible on screen that is not on disk.
    this.transcript = new Transcript((event) => this.recordEvent(event));
    this.transcript.append({
      type: "chat_profile",
      profile: profileName,
      ...(initialConfig.model.model ? { model: initialConfig.model.model } : {}),
      location: endpointLocation(initialConfig.model.apiBase),
    });
    this.orchestrator = this.buildOrchestrator();
  }

  /**
   * The one transcript listener, with its three consumers in a fixed order:
   * the durable writer first, then the run-contract projection when a run is
   * active, then the browser. The page is last on purpose — an event is
   * persisted before it is shown, so nothing can be visible on screen that is
   * not on disk.  reuses this rather than restating the order.
   */
  private recordEvent(event: TranscriptEvent): void {
    this.writer.listener(event);
    if (this.activeRun) {
      projectTranscriptEvent(event, this.activeRun.stream, this.activeRun.projection);
    }
    this.publish({ type: "event", event });
  }

  /** Stable identity whose transcripts belong to this surface; the chat store lists it. */
  get chatRoot(): string {
    return this.chatStorageRoot;
  }

  /** The shared flat directory used by this session's chat store. */
  get chatDirectory(): string {
    return this.transcriptDirectory;
  }

  /**
   * Resolve one browser download without exposing the workspace boundary.
   *
   * The same physical confinement used by tools rejects traversal and links
   * that point outside the root. Only an existing regular file is downloadable;
   * directories and deleted artifacts remain ordinary 404s at the HTTP edge.
   */
  async downloadableArtifact(candidate: string): Promise<string | undefined> {
    try {
      const absolute = await resolveRealWithinWorkspace(this.workspaceRoot, candidate);
      return (await stat(absolute)).isFile() ? absolute : undefined;
    } catch {
      return undefined;
    }
  }

  /** Basename of the transcript this session is appending to right now. */
  get chatId(): string {
    return basename(this.writer.filePath);
  }

  /** Warning to send immediately after a newly attached client's bootstrap. */
  get startupNotice(): string | undefined {
    return retiredKeysNotice(this.config);
  }

  /** The profile the session is running now (it changes with `switchProfile`). */
  get profile(): string {
    return this.profileName;
  }

  /**
   * True while the current chat holds nothing but its own provenance: no
   * message, no answer. Such a chat can be thrown away without losing
   * anything, which is what the startup reopening of `--resume` does with the
   * empty chat every session begins with.
   */
  get untouched(): boolean {
    return this.writer.events.every((event) => event.type === "chat_profile");
  }

  /**
   * Be told the id of every chat that becomes the active one, whichever client
   * caused it. One listener: the host process that remembers the last chat.
   */
  onChatChange(listener: (id: string) => void): void {
    this.chatChangeListener = listener;
  }

  /**
   * Close the current chat and begin an empty one.
   *
   * The previous transcript is flushed before the writer is replaced: a chat
   * that just left the screen must be complete on disk, because that file is
   * the only record the history list can later reopen. Refused during a turn —
   * abandoning a running generation would leave the transcript describing work
   * whose outcome nothing ever recorded.
   */
  async newChat(): Promise<boolean> {
    if (this.running || this.disposed) return false;
    await this.writer.flush().catch(() => undefined);
    await this.writer.close?.().catch(() => undefined);
    this.persistedPrefix = [];
    this.writer = this.storage.openWriter(this.chatRoot);
    this.transcript = new Transcript((event) => this.recordEvent(event));
    this.commitNoticeMemory = new Map<string, string>();
    const modesReset = this.resetSessionModes();
    this.transcript.append({
      type: "chat_profile",
      profile: this.profileName,
      ...(this.config.model.model ? { model: this.config.model.model } : {}),
      location: endpointLocation(this.config.model.apiBase),
    });
    this.orchestrator = this.buildOrchestrator();
    this.publish({ type: "bootstrap", state: this.snapshot() });
    if (modesReset) this.noticeModesReset();
    this.noticeRetiredKeys();
    this.chatChangeListener?.(this.chatId);
    return true;
  }

  /**
   * Reopen a stored chat as the active conversation and keep appending to it.
   *
   * The persisted events remain the audit prefix while a fresh Transcript owns
   * only newly appended events. Its sequence and byte counters start after that
   * prefix, and the orchestrator is rebuilt from the complete conversation.
   */
  async resumeChat(id: string): Promise<boolean> {
    if (this.running || this.disposed) return false;
    const filePath = resolveChatPath(this.chatRoot, id, this.chatDirectory);
    if (filePath === this.writer.filePath) {
      this.publish({ type: "bootstrap", state: this.snapshot() });
      return true;
    }

    await this.writer.flush();
    const events = await this.storage.readEvents(filePath);
    if (events.length === 0) return false;

    await this.writer.close?.().catch(() => undefined);
    this.persistedPrefix = [...events];
    this.writer = this.storage.openWriter(this.chatRoot, { path: filePath, events });
    const lastSeq = events.reduce(
      (maximum, event) => Math.max(maximum, Number.isInteger(event.seq) ? event.seq : -1),
      -1,
    );
    this.transcript = new Transcript(
      (event) => this.recordEvent(event),
      lastSeq + 1,
      transcriptJsonlBytes(events),
    );
    this.commitNoticeMemory = new Map<string, string>();
    const modesReset = this.resetSessionModes();
    if (latestChatProfile(events)?.profile !== this.profileName) {
      this.transcript.append({
        type: "chat_profile",
        profile: this.profileName,
        ...(this.config.model.model ? { model: this.config.model.model } : {}),
        location: endpointLocation(this.config.model.apiBase),
      });
    }
    this.orchestrator = this.rebuildFromTranscript();
    this.publish({ type: "bootstrap", state: this.snapshot() });
    if (modesReset) this.noticeModesReset();
    this.noticeRetiredKeys();
    this.chatChangeListener?.(this.chatId);
    return true;
  }

  get busy(): boolean {
    return this.running;
  }

  get queuedMessageCount(): number {
    return this.messageQueue.length;
  }

  /** Tell the devices when the count changes; an idle queue stays silent. */
  private postQueue(): void {
    const count = this.messageQueue.length;
    if (count === this.postedQueueCount) return;
    this.postedQueueCount = count;
    this.publish({ type: "queue_state", count });
  }

  private enqueue(message: QueuedChatMessage): boolean {
    if (this.messageQueue.length >= MAX_QUEUED_MESSAGES) return false;
    this.messageQueue.push(message);
    this.postQueue();
    if (!this.holdQueuedMessages && !this.running && !this.queueBusy && !this.commandPromise && !this.queueProcessing) {
      void this.processQueuedMessage();
    }
    return true;
  }

  private trackCommand(work: Promise<void>): void {
    this.commandPromise = work;
    const clear = () => {
      if (this.commandPromise === work) {
        this.commandPromise = undefined;
        this.continueQueuedMessages();
      }
    };
    void work.then(clear, clear);
  }

  /**
   * The agent's file changes in the current chat, for `GET /api/changes`:
   * what each changed, whether a diff is held, which one Undo would take back,
   * and whether an Undo would be admitted right now.
   */
  changesView(): ChangesReply {
    const refusal = this.undoRefusal();
    return {
      available: true,
      since: this.changeJournal.since,
      changes: this.changeJournal.list(this.chatId),
      undo: refusal ? { allowed: false, reason: refusal.error } : { allowed: true },
    };
  }

  /** Drop the journaled changes of a deleted chat, contents included. */
  forgetChanges(chatId: string): void {
    this.changeJournal.forget(chatId);
  }

  /** One side of one changed file of the current chat, from the journal's memory. */
  changeFile(id: string, path: string, side: "before" | "after"): ChangeFileContent {
    return this.changeJournal.file(this.chatId, id, path, side);
  }

  /**
   * Undo the newest change of the current chat (`id`, which must be it), or
   * every change from the newest back (`all`), for `POST /api/changes/undo`.
   *
   * It writes files, so it is admitted on the terms of the other actions that
   * change the session: never during a turn, and never on a profile that
   * denies file writes. The workspace policy judges each restore as the write
   * it is. Every attempt is recorded as a `workspace_undo` event, the one the
   * CLI's `/undo` writes, and the model hears about each restore on its next
   * turn through the same replay.
   */
  async undoChanges(
    request: { id: string } | { all: true },
  ): Promise<{ ok: true; results: ChangeUndoResult[] } | { ok: false; code: string; error: string }> {
    const refusal = this.undoRefusal();
    if (refusal) return { ok: false, ...refusal };
    const first = this.changeJournal.next(this.chatId);
    if (!first) return { ok: false, code: "nothing_to_undo", error: "this chat has no change the host can undo" };
    if ("id" in request && request.id !== first) {
      return { ok: false, code: "stale", error: "that change is no longer the next one to undo; reload the list" };
    }
    // Held like a turn while files are written: a message, a chat switch or a
    // profile change arriving now waits for the restore to finish.
    this.running = true;
    const results: ChangeUndoResult[] = [];
    try {
      for (let index = 0; index < ("all" in request ? MAX_UNDO_ALL : 1); index++) {
        const id = this.changeJournal.next(this.chatId);
        if (!id) break;
        let result: ChangeUndoResult;
        try {
          result = await this.changeJournal.undo(this.chatId, id, this.workspacePolicy);
        } catch (error) {
          if (!(error instanceof ChangeUndoRefused)) throw error;
          if (results.length === 0) return { ok: false, code: error.code, error: error.message };
          break;
        }
        results.push(result);
        this.transcript.append({
          type: "workspace_undo",
          status: result.status,
          paths: result.status === "restored" ? result.paths : [],
          detail: result.detail,
        });
        if (result.status !== "restored") break;
      }
    } finally {
      // Still held while the transcript is flushed and the orchestrator
      // rebuilt: a message admitted before the rebuild would run its turn on
      // the orchestrator this replaces.
      try {
        await this.writer.flush().catch(() => undefined);
        if (results.some((result) => result.status === "restored")) {
          this.orchestrator = this.rebuildFromTranscript();
        }
      } finally {
        this.running = false;
      }
      this.publish({ type: "changes_updated" });
    }
    return { ok: true, results };
  }

  /** Why an Undo would be refused now, or undefined when it would be admitted. */
  private undoRefusal(): { code: string; error: string } | undefined {
    if (this.running || this.disposed) return { code: "busy", error: "an undo can run when the current turn ends" };
    const denied = undoRefusedByPolicy(this.effectiveConfig().tools, this.config.tools);
    return denied ? { code: "writes_denied", error: denied } : undefined;
  }

  /**
   * The transcription service of the profile running right now, for the HTTP
   * adapter's proxy route.
   *
   * Read through the live config rather than captured at construction, so a
   * profile switch moves the microphone with it: the route that was answering a
   * moment ago refuses once the active profile stops declaring a service.
   */
  get transcription(): TranscriptionConfig | undefined {
    return this.config.transcription;
  }

  /**
   * The speech service of the profile running right now, for the HTTP adapter's
   * proxy route.
   *
   * Read through the live config rather than captured at construction, for the
   * reason `transcription` gives: a profile switch moves the voice with it, and
   * the route that was answering a moment ago refuses once the active profile
   * stops declaring a service.
   */
  get speech(): SpeechConfig | undefined {
    return this.config.speech;
  }

  /**
   * The image service of the profile running right now, when this session may
   * use one.
   *
   * Read through the live config, like the two services above, so a profile
   * switch moves the image mode with it. Chat mode only: a picture is written
   * into the session's storage, and in chat mode that storage is the app's own
   * artifact area. In workspace mode it would be someone's project, where a
   * file is written only by a tool the policy has ruled on — and this request
   * does not pass through the policy, because it does not pass through the
   * model.
   */
  get imageService(): ImagesConfig | undefined {
    return this.mode === "chat" ? this.config.images : undefined;
  }

  /**
   * Whether the image service is declared at the chat model's own address.
   *
   * Compared as host and port, not as strings: the model's base carries a
   * `/v1` the image service's does not. An address that will not parse is
   * simply not the same address.
   */
  private get imagesShareEndpoint(): boolean {
    const service = this.imageService;
    if (!service) return false;
    try {
      return new URL(service.apiBase).host === new URL(this.config.model.apiBase).host;
    } catch {
      return false;
    }
  }

  /**
   * Whether the active endpoint takes images, as last established.
   *
   * The HTTP adapter reads this before admitting a message with photos, after
   * `refreshCapabilities()` has had a chance to update it.
   */
  get acceptsImages(): boolean {
    return this.supportsImages;
  }

  /**
   * Probe the endpoint now, and then every `CAPABILITY_REFRESH_MS` while idle.
   *
   * Once was not enough. The model behind a local profile is whichever one was
   * last started on the workstation, and the chat used to learn it only at
   * startup or on a profile switch: start Gemma with its vision projector after
   * the page was open and photos were still refused as "text-only", start a
   * text model after a vision one and the next photo failed the whole turn. The
   * timer is unref'd, like the stream's heartbeat, so it never keeps the
   * process alive on its own.
   *
   * `isObserved` says whether any page is listening. A tick nobody would see is
   * skipped: a host left running with no tab open — say a small always-on
   * host whose default profile is a cloud endpoint — otherwise asked that endpoint what it serves
   * nearly three thousand times a day for no one. A page that connects later
   * gets a fresh probe through `refreshIfStale()` instead.
   */
  start(isObserved: () => boolean = () => true): void {
    this.startupProbe = this.probeActiveProfile().finally(() => {
      this.startupProbe = undefined;
    });
    this.refreshTimer = setInterval(() => {
      if (isObserved()) void this.refreshCapabilities();
    }, CAPABILITY_REFRESH_MS);
    this.refreshTimer.unref();
  }

  /**
   * Refresh only when the last probe is older than one refresh period.
   *
   * Called when a page attaches: a host that has not been watched may be
   * holding an answer from hours ago, and the page should not start from it.
   */
  async refreshIfStale(): Promise<void> {
    if (Date.now() - this.lastProbeAt < CAPABILITY_REFRESH_MS) return;
    await this.refreshCapabilities();
  }

  /**
   * Re-read the endpoint's capabilities and the transcription service's health.
   *
   * Skipped during a turn: the answer to "what is the model" cannot change the
   * turn in flight, and the probe would compete with it for the same server.
   * The page hears about it only if something it shows actually changed.
   */
  async refreshCapabilities(): Promise<void> {
    if (this.running || this.disposed) return;
    await this.probeActiveProfile(true);
  }

  /**
   * Everything the page needs to render itself from scratch.
   *
   * Deliberately whole rather than incremental: a client that reconnects, or one
   * that missed an event, re-reads this instead of trying to reconstruct state
   * from a partial stream. The policies reported are the EFFECTIVE ones — after
   * the session override — so the UI shows what a tool call would really face,
   * not what the profile says on disk.
   */
  snapshot(): WebSessionSnapshot {
    const effective = this.effectiveConfig();
    return {
      mode: this.mode,
      ...(this.mode === "workspace"
        ? {
            workspace: {
              name: basename(this.workspaceRoot) || this.workspaceRoot,
              path: this.workspaceRoot,
            },
          }
        : {}),
      profile: this.profileName,
      profiles: profileCards(this.profileCatalog),
      ...(this.config.model.model ? { model: this.config.model.model } : {}),
      endpoint: this.config.model.apiBase,
      location: endpointLocation(this.config.model.apiBase),
      ...(this.connected === undefined ? {} : { connected: this.connected }),
      ...(this.contextSize === undefined ? {} : { contextSize: this.contextSize }),
      supportsImages: this.supportsImages,
      ...(this.servedModel ? { servedModel: this.servedModel } : {}),
      ...(this.config.transcription
        ? {
            transcription: {
              maxSeconds: this.config.transcription.maxSeconds,
              ...(this.transcriptionAvailable === undefined
                ? {}
                : { available: this.transcriptionAvailable }),
            },
          }
        : {}),
      ...(this.config.speech
        ? { speech: { autoplay: this.config.speech.autoplay } }
        : {}),
      ...(this.imageService
        ? {
            images: {
              ...(this.imagesAvailable === undefined ? {} : { available: this.imagesAvailable }),
              ...(this.imagesShareEndpoint ? { shared: true as const } : {}),
            },
          }
        : {}),
      ...(this.storage.recording.source !== "default" || !this.writer.recording
        ? {
            recording: {
              on: this.writer.recording,
              held: this.writer.held,
              allowed: this.storage.recording.allowed,
              encrypted: this.storage.encrypted,
              text: recordingStatus(this.writer, this.storage),
            },
          }
        : {}),
      ...(this.missingConfig === undefined ? {} : { missingConfig: this.missingConfig }),
      busy: this.running,
      queued: this.messageQueue.length,
      queuesMessages: true,
      permissionMode: this.permissionMode,
      sshMode: this.sshMode,
      deniesHold: true,
      policies: {
        files: effective.tools.fileWritesPolicy,
        terminal: effective.tools.terminalPolicy,
        mcp: effective.tools.mcpPolicy,
        ssh: effective.tools.sshPolicy,
        // Shown only when a profile tightened them: the default says nothing new.
        ...((effective.tools.webPolicy ?? "allow") === "allow" ? {} : { web: effective.tools.webPolicy }),
        ...((effective.tools.sensitiveFiles ?? "allow") === "allow" ? {} : { secrets: effective.tools.sensitiveFiles }),
      },
      services: [...this.mcpRuntime.summaries, ...this.lspRuntime.summaries],
      ...(this.recovery ? { recovery: this.recovery } : {}),
      events: this.allEvents(),
      pendingDecisions: this.decisions.pending(),
      chatId: this.chatId,
    };
  }

  /**
   * Start a turn without making the HTTP request wait for model completion.
   *
   * The POST returns as soon as the turn is accepted; everything the turn then
   * produces reaches the browser over the event stream. The boolean is about
   * admission only — refused because the session is busy, disposed, empty, or
   * carrying images a text-only server cannot take — and never about how the
   * turn ended.
   *
   * Documents are admitted on any model: they become text, so the text-only
   * refusal below applies to images alone. A message that carries nothing but
   * a document is a real message and must not be refused as empty.
   */
  submit(text: string, rawImages?: unknown, rawDocuments?: unknown): "started" | "queued" | false {
    const images = sanitizeImages(rawImages);
    const documents = sanitizeDocuments(rawDocuments);
    if (this.disposed) return false;
    if (text.trim() === "" && !images?.length && !documents?.length) return false;
    // A new explicit submission releases an interrupted turn's held queue.
    if (!this.running && !this.processingQueued) this.holdQueuedMessages = false;
    // Refuse an unsupported attachment before looking at busy state: a queued
    // message must never hide a request that can never reach this model.
    if (images?.length && !this.supportsImages) {
      this.publish({
        type: "notice",
        level: "error",
        text: "The active model is text-only; the images were not sent.",
      });
      return false;
    }
    const queued: QueuedChatMessage = {
      text,
      ...(images ? { images } : {}),
      ...(documents ? { documents } : {}),
    };
    // A non-empty queue also holds the session's order while a queued command
    // is navigating to another chat or profile. The queue loop marks its own
    // submissions so it can start the next item without overtaking the rest.
    if (this.running && !this.queueBusy) return false;
    if (this.commandPromise || this.queueBusy || (this.messageQueue.length > 0 && !this.processingQueued)) {
      return this.enqueue(queued) ? "queued" : false;
    }
    const record = images?.length || documents?.length ? undefined : parseRecordCommand(text);
    if (record) {
      if ("error" in record) {
        this.publish({ type: "notice", level: "warning", text: record.error });
      } else {
        this.trackCommand(
          applyRecordCommand(record.action, this.writer, this.storage).then((outcome) => {
            this.publish({ type: "notice", level: outcome.level, text: outcome.text });
            this.publish({ type: "bootstrap", state: this.snapshot() });
          }),
        );
      }
      return "started";
    }
    const command = images?.length || documents?.length ? undefined : parseChatCommand(text, WEB_CHAT_COMMANDS);
    // `//text` sends `/text` as an ordinary message: no command parser reads it again.
    const literal = command?.kind === "message";
    if (command?.kind === "message") text = command.text;
    else if (command) {
      this.trackCommand(this.runChatCommand(command));
      return "started";
    }
    if (this.writer.undecided) {
      // `ask` has no dialog on the page: the chat starts unrecorded and says how
      // to record it, from its first event, whenever the user decides to.
      this.writer.stop();
      this.publish({
        type: "notice",
        level: "info",
        text: "This chat is not recorded. Type /record on to write it to disk from its start.",
      });
    }
    this.running = true;
    this.queueBusy = true;
    this.turnController = new AbortController();
    this.publish({ type: "turn_started" });
    // `/compact [focus]` alone in the box is the command, not a message: it
    // holds the session busy like a turn, and Stop cancels it like one.
    const compact = images?.length || documents?.length || literal ? undefined : parseCompactCommand(text);
    const turn = compact
      ? this.executeCompaction(compact.focus)
      : this.executeTurn(text.trim(), images, documents);
    this.turnPromise = turn;
    void turn.finally(() => {
      if (this.turnPromise === turn) this.turnPromise = undefined;
    });
    return "started";
  }

  /**
   * A slash command of the chat box: answered in the page, never sent to the
   * model or written to the transcript. /new and /profile call the same
   * methods as the page's buttons, with their own guards.
   */
  private async runChatCommand(command: Exclude<ChatCommand, { kind: "message" }>): Promise<void> {
    const output = (title: string, body: string, ok = true) =>
      this.publish({ type: "command_output", title, text: body, ok });
    switch (command.kind) {
      case "help":
        output(command.topic ? "Help" : "Commands", chatHelpText(WEB_CHAT_COMMANDS, command.topic));
        return;
      case "unknown":
        output("Unknown command", unknownChatCommandText(command.name, WEB_CHAT_COMMANDS), false);
        return;
      case "memory":
        output(
          command.query ? `Memory: ${command.query}` : "Memory",
          await memoryCommandText(this.memory.memory, this.config.memory?.maxIndexChars, command.query, this.memory.problem),
        );
        return;
      case "status": {
        const reachable = this.connected === undefined ? "checking" : this.connected ? "reachable" : "not reachable";
        output(
          "Status",
          statusCommandText([
            ["Profile", this.profileName],
            ["Model", this.config.model.model ?? "(the server's)"],
            ["Endpoint", `${this.config.model.apiBase} · ${reachable}`],
            ["Context", this.contextSize === undefined ? "unknown" : `${this.contextSize.toLocaleString("en-US")} tokens`],
            ["Images", this.supportsImages ? "supported" : "not supported"],
            ["Mode", this.mode === "workspace" ? `workspace ${this.workspaceRoot}` : "private artifact area"],
            ["Recording", recordingStatus(this.writer, this.storage)],
            ["Encryption", this.storage.encrypted ? "on" : this.storage.locked ? "required, key locked: nothing is written" : "off"],
            ["Memory", !this.config.memory ? "off" : this.memory.memory ? "on" : (this.memory.problem ?? "enabled but not open")],
          ]),
        );
        return;
      }
      case "new":
        if (!(await this.newChat())) output("New chat", "A new chat can start when the current turn ends.", false);
        return;
      case "profile": {
        const names = this.profileCatalog.map((profile) => profile.name);
        if (!command.name) {
          output("Profiles", profileListText(names, this.profileName));
          return;
        }
        if (!names.includes(command.name)) {
          output("Profiles", `No profile named "${command.name}". Profiles: ${names.join(", ")}`, false);
          return;
        }
        if (!(await this.switchProfile(command.name))) {
          output("Profiles", `Could not switch to "${command.name}" now (a turn is running, or it is already active).`, false);
        }
        return;
      }
      case "diff":
        output("Git changes", "Not available in this chat: use the CLI or VS Code.", false);
        return;
    }
  }

  /** Release the next queued item, or forget everything during disposal. */
  private continueQueuedMessages(): void {
    if (this.disposed) {
      this.messageQueue = [];
      this.postQueue();
      return;
    }
    if (this.holdQueuedMessages) return;
    void this.processQueuedMessage();
  }

  /** Drain queued input into the current turn at the core's safe checkpoints. */
  private async drainMessageQueue(): Promise<DuringTurnMessage[]> {
    try {
      return await drainDuringTurnMessages(
        {
          drain: () => {
            const pending = this.messageQueue.splice(0);
            this.postQueue();
            return pending;
          },
          prepend: (messages) => {
            this.messageQueue.unshift(...messages);
            this.postQueue();
          },
        },
        WEB_CHAT_COMMANDS,
        (text) =>
          parseRecordCommand(text) !== undefined ||
          parseCompactCommand(text) !== undefined,
        async (message) => {
          const composed = await this.composeTurn(message.text, message.images, message.documents);
          return {
            text: composed.text,
            ...(composed.images.length > 0 ? { images: composed.images } : {}),
          };
        },
      );
    } finally {
      this.postQueue();
    }
  }

  /** Start queued messages and commands in order after each busy operation. */
  private async processQueuedMessage(): Promise<void> {
    if (this.queueProcessing) return;
    this.queueProcessing = true;
    try {
      while (!this.disposed && !this.running && !this.holdQueuedMessages) {
        const next = this.messageQueue.shift();
        this.postQueue();
        if (!next) return;
        this.processingQueued = true;
        let admission: "started" | "queued" | false;
        try {
          admission = this.submit(next.text, next.images, next.documents);
        } finally {
          this.processingQueued = false;
        }
        if (admission === false) continue;
        if (admission === "queued") return;
        // submit() starts model turns synchronously but commands may finish
        // later. Await either one so the next queued item cannot overtake it.
        const turn = this.turnPromise;
        if (turn) await turn.catch(() => undefined);
        const command = this.commandPromise;
        if (command) await command.catch(() => undefined);
      }
    } finally {
      this.queueProcessing = false;
      if (!this.disposed && !this.running && !this.holdQueuedMessages && this.messageQueue.length > 0) {
        void this.processQueuedMessage();
      }
    }
  }

  /**
   * Hand a request to the profile's image service instead of to the model.
   *
   * The same admission shape as `submit()`: the POST returns once the request
   * is accepted and the picture arrives over the event stream. It holds the
   * session busy exactly as a turn does, for the same reason — two things
   * appending to one transcript at once would interleave their events, and the
   * GPU on the far side draws one picture at a time anyway.
   *
   * Pictures are decoded HERE, before anything is accepted. A picture this host
   * cannot read fails the admission and not the request, so the page still
   * holds the message and its attachments when it is told. The vision check
   * `submit()` makes is absent on purpose: nothing here is shown to the chat
   * model, so whether that model can see is not a question this request asks.
   */
  submitImage(text: string, rawImages?: unknown): ImageAdmission {
    const service = this.imageService;
    if (!service) return { accepted: false, reason: "no_service" };
    if (this.running || this.disposed || this.messageQueue.length > 0) {
      return { accepted: false, reason: "busy" };
    }
    const prompt = text.trim();
    // An edit needs an instruction as much as a new picture needs a subject:
    // attachments alone say what to start from and nothing about where to go.
    if (prompt === "") return { accepted: false, reason: "empty" };
    if (prompt.length > MAX_IMAGE_PROMPT_CHARS) return { accepted: false, reason: "too_long" };
    const dataUrls = sanitizeImages(rawImages) ?? [];
    const sources: SourceImage[] = [];
    for (const dataUrl of dataUrls) {
      const source = sourceImage(dataUrl);
      // Refused whole rather than skipped: dropping one of two pictures would
      // turn "put this hat on this dog" into a request about a hat.
      if (!source) return { accepted: false, reason: "unreadable_image" };
      sources.push(source);
    }
    // The page sent pictures and none survived the bounds `sanitizeImages`
    // applies. Drawing a new picture from the words alone is not what was asked.
    if (Array.isArray(rawImages) && rawImages.length > 0 && sources.length !== rawImages.length) {
      return { accepted: false, reason: "unreadable_image" };
    }
    this.running = true;
    this.queueBusy = true;
    this.turnController = new AbortController();
    this.publish({ type: "turn_started" });
    const turn = this.executeImageRequest(service, prompt, dataUrls, sources);
    this.turnPromise = turn;
    void turn.finally(() => {
      if (this.turnPromise === turn) this.turnPromise = undefined;
    });
    return { accepted: true };
  }

  /**
   * Stop the running turn.
   *
   * Pending approvals are cancelled first: a decision still being awaited would
   * otherwise keep the turn alive waiting for an answer that is never coming,
   * and the abort alone would not reach it.
   */
  cancel(): void {
    if (!this.running) return;
    this.decisions.cancelAll();
    this.turnController?.abort();
  }

  decide(id: string, decision: WebDecision): boolean {
    return this.decisions.decide(id, decision);
  }

  /**
   * Change the session's permission mode, outside a turn only.
   *
   * The orchestrator is rebuilt because the policy is captured when it is built;
   * rebuilding from the transcript keeps the conversation, so the change applies
   * from the next turn without resetting the chat.
   */
  /**
   * Session modes belong to one chat on one profile, for every device that is
   * connected: a new or reopened chat and a profile switch start again from
   * the profile, so an `allow` granted for one task (from a phone, say) does
   * not stay on for the next one. The snapshot published by the caller
   * carries the reset to every client.
   */
  private resetSessionModes(): boolean {
    if (this.permissionMode === "profile" && this.sshMode === "profile") return false;
    this.permissionMode = "profile";
    this.sshMode = "profile";
    return true;
  }

  /** Sent after the bootstrap: a bootstrap clears the log, and the notice with it. */
  private noticeModesReset(): void {
    this.publish({ type: "notice", level: "info", text: "Session permissions are back to the profile." });
  }

  /** Sent after a bootstrap clears the log, so the warning is not lost. */
  private noticeRetiredKeys(): void {
    const notice = retiredKeysNotice(this.config);
    if (notice) this.publish({ type: "notice", level: "warning", text: notice });
  }

  setPermissionMode(mode: WebPermissionMode): boolean {
    if (this.running || this.disposed) return false;
    this.permissionMode = mode;
    this.orchestrator = this.rebuildFromTranscript();
    this.publish({ type: "session_state", state: this.snapshot() });
    return true;
  }
  /**
   * Change only the SSH policy for this session, outside a turn.
   *
   * The orchestrator is rebuilt because the policy is captured when it is built;
   * rebuilding from the transcript keeps the conversation, so the change applies
   * from the next turn without resetting the chat.
   */
  setSshPolicy(mode: WebSshMode): boolean {
    if (this.running || this.disposed) return false;
    this.sshMode = mode;
    this.orchestrator = this.rebuildFromTranscript();
    this.publish({ type: "session_state", state: this.snapshot() });
    return true;
  }

  /**
   * Move the conversation to another profile's endpoint.
   *
   * The chat is NOT reset: the orchestrator is rebuilt from the transcript, so
   * the whole history crosses to the new model exactly as it would if the user
   * had pasted it there by hand. Everything the previous endpoint told us about
   * itself — context size, reachability, model match, vision — is cleared first,
   * because those are facts about a server that is no longer the one answering,
   * and a fresh probe re-establishes them.
   */
  async switchProfile(name: string): Promise<boolean> {
    if (this.running || this.disposed || name === this.profileName) return false;
    const profile = this.profileCatalog.find((candidate) => candidate.name === name);
    if (!profile) return false;
    this.profileName = profile.name;
    this.config = profile.config;
    if (this.resetSessionModes()) this.noticeModesReset();
    this.contextSize = contextWindow(this.config.model.contextSize);
    this.connected = undefined;
    this.modelCompatible = undefined;
    this.providerFailure = undefined;
    this.servedModel = undefined;
    this.transcriptionAvailable = undefined;
    this.imagesAvailable = undefined;
    this.supportsImages = imageSupport(this.config.model.supportsImages);
    this.client = this.createClient(this.config);
    this.memory = await this.hostMemory.open(
      this.config,
      this.workspaceRoot,
      this.env,
      memoryOpenOptions(this.storage, this.storageKeys),
    );
    if (this.memory.problem) {
      this.publish({ type: "notice", level: "warning", text: this.memory.problem });
    }
    this.transcript.append({
      type: "chat_profile",
      profile: this.profileName,
      ...(this.config.model.model ? { model: this.config.model.model } : {}),
      location: endpointLocation(this.config.model.apiBase),
    });
    this.orchestrator = this.rebuildFromTranscript();
    this.publish({ type: "session_state", state: this.snapshot() });
    await this.probeActiveProfile();
    return true;
  }

  /**
   * The redacted support report for this session.
   *
   * Built from the same host-side reporter the other surfaces use, so a report
   * from the web host is comparable with one from the CLI. Server states are
   * derived from the runtimes' failure lists rather than re-probed: the report
   * describes the session as it has actually been running.
   */
  async diagnostics(): Promise<{ cause: string; errorCodes: string[]; text: string }> {
    const servers = this.mode === "workspace"
      ? [
          ...Object.keys(this.config.lsp?.servers ?? {}).map((name) => ({
            name,
            kind: "lsp" as const,
            code: this.lspRuntime.failures.some((failure) => failure.server === name)
              ? "unavailable" as const
              : "running" as const,
          })),
          ...Object.keys(this.config.mcp?.servers ?? {}).map((name) => ({
            name,
            kind: "mcp" as const,
            code: this.mcpRuntime.failures.some((failure) => failure.server === name)
              ? "unavailable" as const
              : "running" as const,
          })),
        ]
      : [];
    const report = hostDiagnosticReport(
      {
        host: "web",
        version: await webPackageVersion(),
        buildId: await artifactBuildId(),
        hostVersion: process.version,
      },
      {
        profile: this.profileName,
        ...(this.config.model.model ? { model: this.config.model.model } : {}),
        endpoint: this.config.model.apiBase,
        capabilities: diagnosticCapabilities(this.effectiveConfig(), {
          supportsImages: this.supportsImages,
          ...(this.contextSize === undefined ? {} : { contextSize: this.contextSize }),
        }),
        servers,
        ...(this.lastStopReason ? { lastStopReason: this.lastStopReason } : {}),
        recoveryExecuted: this.recovery !== undefined,
        effectiveConfig: nonSensitiveConfigSummary(
          this.effectiveConfig(),
          this.contextSize,
        ),
        configValid: true,
        ...(this.connected === undefined ? {} : { endpointReachable: this.connected }),
        ...(this.modelCompatible === undefined
          ? {}
          : { modelCompatible: this.modelCompatible }),
        ...(this.providerFailure?.httpStatus === undefined
          ? {}
          : { httpStatus: this.providerFailure.httpStatus }),
      },
      this.env,
    );
    return {
      cause: report.cause,
      errorCodes: [...report.errorCodes],
      text: renderDiagnosticReport(report),
    };
  }

  /**
   * Shut the session down without losing what it wrote.
   *
   * The running turn is cancelled and awaited first — its `finally` is what
   * flushes the run contract — and only then are the child runtimes closed.
   * `allSettled` rather than `all`: one runtime refusing to close must not stop
   * the others from being closed or the transcript from being flushed.
   */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.queueBusy = false;
    this.messageQueue = [];
    this.postQueue();
    if (this.refreshTimer !== undefined) clearInterval(this.refreshTimer);
    this.cancel();
    await this.turnPromise?.catch(() => undefined);
    await this.commandPromise?.catch(() => undefined);
    await Promise.allSettled([
      this.processManager.closeAll(),
      this.mcpRuntime.close(),
      this.lspRuntime.close(),
      this.writer.flush().then(() => this.writer.close?.()),
    ]);
    this.hostMemory.close();
  }

  private effectiveConfig(): LocalHarnessConfig {
    // Both overrides are applied here rather than written into `this.config`,
    // so switching profile cannot quietly drop one: the profile supplies the
    // baseline, the session supplies what the user chose on top of it.
    const configured = configWithSshPolicy(
      configWithPermissions(this.config, this.permissionMode),
      this.sshMode,
    );
    if (this.mode === "workspace") return configured;
    const { mcp: _mcp, lsp: _lsp, ...withoutProjectServices } = configured;
    return {
      ...withoutProjectServices,
      tools: {
        ...configured.tools,
        mcpPolicy: "deny",
      },
    };
  }

  private createClient(config: LocalHarnessConfig): LlamaCppClient {
    return new LlamaCppClient({
      apiBase: config.model.apiBase,
      apiKey: modelApiKey(config.model, this.env),
      model: config.model.model,
    });
  }

  /**
   * Rebuild the orchestrator while keeping the conversation.
   *
   * The orchestrator holds its history internally, so replacing it means
   * replaying that history into the new one. The transcript is the source, which
   * is what makes a profile switch and a permission change continuations rather
   * than restarts — the same seam the CLI and the extension use.
   */
  private rebuildFromTranscript(): TurnOrchestrator {
    const events = this.allEvents();
    return this.buildOrchestrator(
      historyFromEvents(events),
      latestPlanFromEvents(events),
    );
  }

  /** Persisted resume prefix followed by events produced in this process. */
  private allEvents(): readonly TranscriptEvent[] {
    return [...this.persistedPrefix, ...this.transcript.all()];
  }

  /**
   * Compose the orchestrator this session runs turns with.
   *
   * This is where the host's responsibilities are handed to the core and then
   * stop being the host's: the policy is the profile's, narrowed by the
   * workspace's own `localharness.policy.yaml` — a workspace can only tighten it —
   * and `confirm` and `acknowledgeWarning` are the two points where the core
   * suspends to ask a human. Both return decisions, never verdicts: the core
   * still decides what the answer means.
   */
  private buildOrchestrator(
    initialHistory?: ReturnType<typeof historyFromEvents>,
    initialPlan?: ReturnType<typeof latestPlanFromEvents>,
  ): TurnOrchestrator {
    // Composed again at every handoff or compaction: LOCALHARNESS.md as it
    // is then, and the memory saved in the meantime.
    const promptOptions = sessionPromptOptions({
      config: {
        ...this.config,
        systemMessage:
          this.mode === "workspace"
            ? this.config.systemMessage
            : `${ARTIFACT_CHAT_SYSTEM_MESSAGE}\n\n${this.config.systemMessage}`,
      },
      context: {
        workspaceRoot: this.workspaceRoot,
        terminalShell: resolveShell(this.config.tools.shell).label,
      },
      ...(this.mode === "workspace"
        ? {
            ...(this.instructions ? { instructions: this.instructions } : {}),
            loadInstructions: () => loadProjectInstructions(this.workspaceRoot),
          }
        : {}),
      ...(this.memory.memory ? { memory: this.memory.memory } : {}),
      recording: () => this.writer.recording,
    });
    const tools = composeHostTools({
      workspaceRoot: this.workspaceRoot,
      config: this.effectiveConfig(),
      supportsImages: () => this.supportsImages,
      getContextSize: () => this.contextSize,
      onReadFile: (file) => this.lspRuntime.warm(file),
      commitNoticeMemory: this.commitNoticeMemory,
      processManager: this.processManager,
      ...(this.memory.memory ? { memory: this.memory.memory } : {}),
      recording: () => this.writer.recording,
      ...(this.mode === "workspace"
        ? {
            hostTools: this.mcpRuntime.adapters,
            // Project sessions retain the CLI-compatible undo seam. A private
            // artifact area need not be a Git repository, so its verified files
            // are left as ordinary persistent artifacts.
            autoCommitVerifiedMutations: true,
          }
        : {}),
    });
    const generate = this.generateFn();
    const profileOptions = profileOrchestratorOptions(
      this.config,
      () => this.contextSize,
    );
    return new TurnOrchestrator({
      generate,
      prepareProviderMessages: (messages) =>
        this.supportsImages ? messages : withoutImageInputs(messages),
      tools,
      transcript: this.transcript,
      ...promptOptions,
      ...(initialHistory ? { initialHistory } : {}),
      ...(initialPlan ? { initialPlan } : {}),
      ...profileOptions,
      ...(this.lspRuntime.bridge
        ? {
            selfCorrection: new LspSelfCorrection(
              (file) => readErrorDiagnostics(this.lspRuntime.bridge!, file),
              selfCorrectionGuardConfig(),
            ),
          }
        : {}),
      policy: withWorkspacePolicy(
        (request, spec) => policyFromConfig(this.effectiveConfig().tools, { workspaceRoot: this.workspaceRoot, homeDir: homedir() })(request, spec),
        this.workspacePolicy,
      ),
      // `allow_session` widens the mode for the rest of the session and says so
      // in the published state: a consent that silently outlived the call it was
      // asked for would be a permission the user cannot see they granted.
      confirm: async (request) => {
        const decision = await this.decisions.requestTool(
          request,
          confirmationDetail(request),
        );
        if (decision === "allow_session") {
          this.permissionMode = "allow";
          this.publish({ type: "session_state", state: this.snapshot() });
        }
        return decision !== "deny";
      },
      // The change journal: the before-state of a file tool's path, then the
      // verified after-state, so a client can show the diff and undo it. It
      // never changes an outcome (see @localharness/host changeJournal.ts).
      beforeExecute: (request) => this.changeJournal.prepare(request),
      reviewOutcome: async (request, _spec, outcome, prepared, raw) => {
        if (await this.changeJournal.record(this.chatId, request, outcome, prepared, raw)) {
          this.publish({ type: "changes_updated" });
        }
        return outcome;
      },
      recheckWarnings: workspaceWarningRecheck(this.workspaceRoot),
      acknowledgeWarning: async (warning) => {
        const decision = await this.decisions.requestWarning(warning);
        return decision === "deny"
          ? undefined
          : "accepted in the LocalHarness Web approval card by the user";
      },
    });
  }

  /**
   * The generate function, with the provider's stream republished to the page.
   *
   * Deltas, reasoning and progress are forwarded as they arrive so the browser
   * renders during generation. Provider failures are observed on the way past —
   * recorded for the diagnostics report — and then rethrown: observing an error
   * is not handling it, and the turn must still fail.
   */
  private generateFn(): GenerateFn {
    const generate = createGenerateFn(this.client, this.config, {
      getContextSize: () => this.contextSize,
      onProviderError: (error) => {
        const observation = observeProviderFailure(error);
        if (!observation) return;
        this.providerFailure = observation;
        if (observation.endpointReachable !== undefined) {
          this.connected = observation.endpointReachable;
        }
      },
      onStreamEvent: (event) => {
        if (event.type === "text_delta") {
          this.publish({ type: "delta", text: event.text });
        } else if (event.type === "reasoning_delta") {
          this.publish({ type: "reasoning_delta", text: event.text });
        } else if (event.type === "prompt_progress") {
          this.publish({ type: "prompt_progress", progress: event.progress });
        } else if (event.type === "generation_progress") {
          this.publish({
            type: "generation_progress",
            metrics: { ...event.metrics, contextSize: this.contextSize },
          });
        }
      },
    });
    return async (messages, tools, signal) => {
      this.publish({ type: "generation_started", contextSize: this.contextSize });
      return generate(messages, tools, signal);
    };
  }

  /**
   * Ask the active endpoint what it is, and record the answer.
   *
   * Runs detached from any turn: what it learns — context size, vision, whether
   * the configured model is actually served — is reported to the page when it
   * arrives. A failure here sets `connected: false` and is shown, never thrown:
   * an unreachable endpoint is a state the UI displays, not a crash.
   */
  private probeActiveProfile(onlyOnChange = false): Promise<void> {
    // The timer, a page that attaches and a photo being admitted can all ask at
    // once; they share one probe rather than stacking requests on the endpoint.
    // Only a probe of the SAME client is shared: after a profile switch the one
    // still in flight answers for the old endpoint and will discard its result.
    if (this.probing?.client === this.client) return this.probing.done;
    this.lastProbeAt = Date.now();
    const probe = {
      client: this.client,
      done: this.runProbe(onlyOnChange).finally(() => {
        if (this.probing === probe) this.probing = undefined;
      }),
    };
    this.probing = probe;
    return probe.done;
  }

  private async runProbe(onlyOnChange: boolean): Promise<void> {
    const client = this.client;
    const profile = this.profileName;
    const before = this.capabilityFingerprint();
    const transcription = this.config.transcription;
    // The two checks are independent and each is bounded by its own timeout,
    // so a workstation that is off costs one probe budget, not two in a row.
    const health = transcription
      ? transcriptionHealthy(transcription.apiBase)
      : Promise.resolve(undefined);
    // A third independent check, bounded like the other two. It is settled
    // whichever way the model's own probe goes: the image service does not need
    // the chat model, so an endpoint that is down says nothing about it.
    const images = this.imageService;
    const picturing = images
      ? imageServiceHealthy(images.apiBase)
      : Promise.resolve(undefined);
    try {
      const [probe, healthy, drawing] = await Promise.all([probeRuntime(client), health, picturing]);
      // A profile may be switched while its previous probe is in flight.
      if (client !== this.client || profile !== this.profileName || this.disposed) return;
      this.connected = true;
      this.contextSize = contextWindow(this.config.model.contextSize, probe.contextSize);
      this.supportsImages = imageSupport(
        this.config.model.supportsImages,
        probe.supportsImages,
      );
      this.servedModel = servedModelLabel(probe.ids, probe.label);
      this.transcriptionAvailable = healthy;
      this.imagesAvailable = drawing;
      this.modelCompatible = this.config.model.model && probe.ids.length > 0
        ? probe.ids.includes(this.config.model.model)
        : undefined;
      // `model.requireListedModel`: the per-turn gate refuses to send; the
      // page says why now, not at the first prompt.
      const readiness = modelReadiness(this.config.model, { ids: probe.ids });
      if (readiness.stop) {
        this.publish({
          type: "session_state",
          state: this.snapshot(),
          error: `${readiness.message} · the profile requires it (model.requireListedModel)`,
        });
        return;
      }
      if (onlyOnChange && this.capabilityFingerprint() === before) return;
      this.publish({ type: "session_state", state: this.snapshot() });
    } catch (error) {
      const healthy = await health.catch(() => undefined);
      const drawing = await picturing.catch(() => undefined);
      if (client !== this.client || profile !== this.profileName || this.disposed) return;
      this.connected = false;
      this.transcriptionAvailable = healthy;
      this.imagesAvailable = drawing;
      const observation = observeProviderFailure(error);
      if (observation) this.providerFailure = observation;
      if (onlyOnChange && this.capabilityFingerprint() === before) return;
      this.publish({
        type: "session_state",
        state: this.snapshot(),
        // The profile's hint (where to start the server) replaces the bare error.
        error: this.config.model.unreachableHint ? unreachableMessage(this.config.model, error) : String(error),
      });
    }
  }

  /** Everything a probe can change that a page shows, as one comparable string. */
  private capabilityFingerprint(): string {
    return JSON.stringify([
      this.connected,
      this.contextSize,
      this.supportsImages,
      this.servedModel,
      this.transcriptionAvailable,
      this.imagesAvailable,
      this.modelCompatible,
    ]);
  }

  /** Compose prose, mentions, uploads and images for the current model. */
  private async composeTurn(
    text: string,
    images?: string[],
    documents?: UploadedDocument[],
  ): Promise<{ text: string; images: string[] }> {
    const composed = await composeUserTurn(text, this.workspaceRoot, {
      supportsImages: this.supportsImages,
      ...(documents?.length ? { documents } : {}),
      ...(this.mode === "workspace"
        ? { readMcpResource: (server: string, uri: string) => this.mcpRuntime.readResource(server, uri) }
        : {}),
    });
    const attached = composed.attached.map((note) => note.label);
    const skipped = composed.skipped.map((note) => note.label);
    if (attached.length > 0 || skipped.length > 0) {
      this.publish({ type: "context", attached, skipped });
    }
    return {
      text: composed.text,
      images: [...composed.images, ...(images ?? [])],
    };
  }

  /**
   * Run one turn and write its RunEventV1 contract.
   *
   * The contract is opened before the turn and closed exactly once, whatever
   * happens: `closed` guards the catch from appending a second `run_finished`
   * after a successful one, and the catch supplies the terminal event for every
   * path that never reached it. `validate({ requireFinished: true })` then
   * refuses a stream whose parts do not add up — that check running here, on the
   * host's own output, is what makes the contract more than a log format.
   *
   * A sink that cannot be created, flushed or closed degrades to a notice rather
   * than failing the turn: losing the record of a run is worth reporting, but it
   * is not a reason to throw away the run itself. The transcript flush in the
   * same `finally` follows the same rule and for the same reason.
   */
  private async executeTurn(
    text: string,
    images?: string[],
    documents?: UploadedDocument[],
  ): Promise<void> {
    const runId = randomUUID();
    let sink: RunEventSink | undefined;
    try {
      sink = await this.storage.openRunSink(runId, undefined, this.writer.recording);
    } catch (error) {
      this.publish({
        type: "notice",
        level: "warning",
        text: `Run contract could not be persisted: ${String(error)}`,
      });
    }
    const stream = new RunEventBuffer(runId, undefined, (event) => sink?.append(event));
    const projection = createRunProjectionState();
    this.activeRun = { stream, projection };
    // The approval mode recorded in the contract describes what a tool call
    // would actually have faced: `deny` only when both mutation surfaces are
    // closed, `allow` when the session was widened, `policy` otherwise. It is a
    // statement about this run, so it is computed from the effective config
    // rather than copied from the profile.
    const effective = this.effectiveConfig();
    const approvalMode = effective.tools.fileWritesPolicy === "deny" &&
        effective.tools.terminalPolicy === "deny"
      ? "deny"
      : this.permissionMode === "allow"
        ? "allow"
        : "policy";
    stream.append("run_started", {
      profile: this.profileName,
      provider: {
        id: "llama.cpp",
        location: endpointLocation(this.config.model.apiBase),
        ...(this.config.model.model ? { model: this.config.model.model } : {}),
      },
      inputSource: "text",
      approvalMode,
    });
    let closed = false;
    // How the turn ended, coarsely, for whoever listens to `turn_done` without
    // reading the transcript: the phone notification says "finished", "stopped"
    // or "failed" from this and nothing else.
    let outcome: "completed" | "stopped" | "failed" = "failed";
    try {
      const composed = await this.composeTurn(text, images, documents);
      if (this.startupProbe) await this.startupProbe.catch(() => undefined);
      const result = await this.orchestrator.runTurn(
        composed.text,
        composed.images.length > 0 ? composed.images : undefined,
        this.turnController?.signal,
        () => this.drainMessageQueue(),
      );
      this.lastStopReason = result.stopReason;
      if (result.stopReason === "interrupted") this.holdQueuedMessages = true;
      outcome = result.stopReason === "completed"
        ? "completed"
        : result.stopReason === "provider_error"
          ? "failed"
          : "stopped";
      stream.append(
        "run_finished",
        finishedDecision(
          result.stopReason,
          projection.policyDenied,
          projection.mutationVerificationFailed,
          projection.toolFailedWithChanges,
        ),
      );
      closed = true;
      stream.validate({ requireFinished: true });
      this.publish({
        type: "session_cost",
        text: formatSessionCost(result.sessionCost.snapshot(), this.contextSize),
      });
    } catch (error) {
      const cancelled = this.turnController?.signal.aborted === true;
      outcome = cancelled ? "stopped" : "failed";
      if (!closed) {
        stream.append(
          "run_finished",
          cancelled
            ? runFinished("cancelled", "cancelled")
            : runFinished("aborted", "adapter_error"),
        );
      }
      this.publish({ type: "notice", level: "error", text: String(error) });
    } finally {
      if (sink) {
        await sink.flush().catch((error) => {
          this.publish({
            type: "notice",
            level: "warning",
            text: `Run contract flush failed: ${String(error)}`,
          });
        });
        await sink.close().catch(() => undefined);
      }
      await this.writer.flush().catch((error) => {
        this.publish({
          type: "notice",
          level: "warning",
          text: `Transcript flush failed: ${String(error)}`,
        });
      });
      this.activeRun = undefined;
      this.running = false;
      this.queueBusy = false;
      this.turnController = undefined;
      this.publish({ type: "turn_done", outcome });
      this.continueQueuedMessages();
    }
  }

  /**
   * Compact the conversation (`/compact`): the model summarizes it, and the
   * session goes on from the summary, the newest messages and the current
   * text of recent files. What the page shows comes from the transcript's
   * `context_handoff` event; the notice says how it went.
   */
  private async executeCompaction(focus?: string): Promise<void> {
    try {
      const result = await this.orchestrator.compact(focus, this.turnController?.signal);
      this.publish({
        type: "notice",
        level: result.compacted ? "" : "warning",
        text: result.compacted
          ? `Conversation compacted: ${result.detail}.`
          : `Not compacted: ${result.detail}.`,
      });
    } catch (error) {
      this.publish({ type: "notice", level: "error", text: `Compaction failed: ${String(error)}` });
    } finally {
      await this.writer.flush().catch((error) => {
        this.publish({
          type: "notice",
          level: "warning",
          text: `Transcript flush failed: ${String(error)}`,
        });
      });
      this.running = false;
      this.queueBusy = false;
      this.turnController = undefined;
      this.publish({ type: "turn_done" });
      this.continueQueuedMessages();
    }
  }

  /**
   * Run one request against the image service and record how it ended.
   *
   * Two transcript events and nothing else: the request as it was made, then
   * exactly one result. There is no RunEventV1 contract here, deliberately —
   * that contract describes an agent run, with a provider, generations and tool
   * calls, and this is none of those. The transcript is still the record: what
   * the page draws, live and on resume, comes from these two events.
   *
   * `succeeded` is written only after the picture is on disk and its size has
   * been read back, which is the rule a tool outcome follows. The orchestrator
   * is not rebuilt afterwards because nothing it knows has changed: replay
   * passes over both events, so the model's history is the same before and
   * after a picture.
   *
   * What the service said when it failed stays on the host's console, for the
   * reason the transcription route gives — it can carry a model filename or a
   * local path, and this text is going into a browser and into a transcript.
   */
  private async executeImageRequest(
    service: ImagesConfig,
    prompt: string,
    dataUrls: string[],
    sources: SourceImage[],
  ): Promise<void> {
    const requestId = randomUUID();
    const startedAt = Date.now();
    const signal = this.turnController?.signal;
    this.transcript.append({
      type: "image_request",
      requestId,
      prompt,
      ...(dataUrls.length > 0 ? { images: dataUrls } : {}),
    });
    try {
      const picture = await requestPicture(service, { prompt, images: sources }, signal);
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const path = `images/${stamp}-${requestId.slice(0, 8)}.png`;
      const absolute = join(this.workspaceRoot, path);
      await mkdir(join(this.workspaceRoot, "images"), { recursive: true });
      // `wx`: a name that already exists is a bug in the naming above, and the
      // answer to a bug is a failure, not somebody's earlier picture replaced.
      await writeFile(absolute, picture.png, { flag: "wx" });
      if ((await stat(absolute)).size !== picture.png.length) {
        throw new Error("the picture on disk is not the picture that was written");
      }
      // A picture is better evidence than a health check that the service is
      // up, and the page is told at once rather than at the next probe. Without
      // this the control went on saying "offline" beside a picture the service
      // had just made: a service started after the host fails the first check,
      // and the idle probe that would have corrected it found nothing changed,
      // because this line had already changed it without telling anyone.
      if (this.imagesAvailable !== true) {
        this.imagesAvailable = true;
        this.publish({ type: "session_state", state: this.snapshot() });
      }
      this.transcript.append({
        type: "image_result",
        requestId,
        status: "succeeded",
        path,
        width: picture.size.width,
        height: picture.size.height,
        elapsedMs: Date.now() - startedAt,
      });
    } catch (error) {
      const cancelled = signal?.aborted === true;
      const timedOut = !cancelled && (error as { name?: unknown })?.name === "TimeoutError";
      if (!cancelled) process.stderr.write(`Image request failed: ${String(error)}\n`);
      this.transcript.append({
        type: "image_result",
        requestId,
        status: cancelled ? "cancelled" : "failed",
        elapsedMs: Date.now() - startedAt,
        detail: cancelled
          ? "stopped before the picture arrived"
          : timedOut
            ? "the image service took longer than the profile allows"
            : "the image service did not answer with a picture",
      });
    } finally {
      await this.writer.flush().catch((error) => {
        this.publish({
          type: "notice",
          level: "warning",
          text: `Transcript flush failed: ${String(error)}`,
        });
      });
      this.running = false;
      this.queueBusy = false;
      this.turnController = undefined;
      this.publish({ type: "turn_done" });
      this.continueQueuedMessages();
    }
  }
}
