/**
 * One live chat session: an orchestrator, a transcript sink and a llama.cpp
 * client bound to a single webview. Narrow responsibilities — resolve the
 * provider, ask consent on mutating tools, forward transcript events to the
 * renderer. The webview renders ONLY transcript events; it never decides
 * success on its own.
 */

import { homedir } from "node:os";
import * as vscode from "vscode";
import { randomUUID } from "node:crypto";
import {
  latestChatProfile,
  latestPlanFromEvents,
  LspSelfCorrection,
  policyFromConfig,
  sensitiveFileInRequest,
  Transcript,
  transcriptJsonlBytes,
  TurnOrchestrator,
  type GenerateFn,
  type TranscriptDraft,
  type LocalHarnessConfig,
} from "@localharness/core";
import {
  composeUserTurn,
  createGenerateFn,
  contextWindow,
  imageSupport,
  observeProviderFailure,
  modelReadiness,
  probeRuntime,
  unreachableMessage,
  applyRecordCommand,
  composeHostTools,
  parseCompactCommand,
  parseRecordCommand,
  recordingStatus,
  profileOrchestratorOptions,
  rebuildConversation,
  sameChatProfile,
  chatCommands,
  chatHelpText,
  memoryCommandText,
  parseChatCommand,
  statusCommandText,
  unknownChatCommandText,
  type ChatCommand,
  type ChatCommandName,
  type sessionPromptOptions,
  createRunProjectionState,
  formatSessionCost,
  projectTranscriptEvent,
  type ProviderFailureObservation,
} from "@localharness/host";
import { claudeCodeConsultant } from "./claudeCodeConsultant.js";
import { editorConsultApproval } from "./consultPreview.js";
import { vsCodeConsultPreviewUi } from "./consultPreviewEditor.js";
import { LlamaCppClient } from "@localharness/provider-llamacpp";
import {
  createChatStorage,
  type ChatStorage,
  defaultRunEventPath,
  endpointLocation,
  modelApiKey,
  readErrorDiagnostics,
  runGit,
  withWorkspacePolicy,
  workspaceWarningRecheck,
  type McpToolProgressEvent,
  type ProcessOutputEvent,
  type RunEventSink,
  type ChatRecorder,
  type SessionMemory,
  type WorkspacePolicy,
} from "@localharness/tools-node";
// Aliased: the turn loop below already owns a `runFinished` flag.
import {
  isTranscriptOnlyEvent,
  outsideTranscriptView,
  RunEventBuffer,
  runFinished as decideRunFinished,
} from "@localharness/protocol";
import type {
  RunEventV1,
  RunFinishedDecision,
  ToolAdapter,
  TranscriptEvent,
} from "@localharness/protocol";
import { withoutImageInputs } from "./imageCapabilities.js";
import {
  chatAdmission,
  initialPermissionMode,
  toolsUnderMode,
  type ChatPermissionMode,
} from "./permissions.js";
import {
  ApprovalCoordinator,
  type ApprovalDecision,
} from "./approval.js";
import { VsCodeLspBridge } from "../lsp/vscodeLspBridge.js";
import {
  confirmationDetail,
  IMAGE_UNSUPPORTED_TEXT,
  MAX_IMAGES_PER_MESSAGE,
} from "./presentation.js";
import { ReviewCoordinator, REVIEWED_FILE_TOOLS } from "./review.js";
import { withLiveSshPolicy } from "./sshTools.js";
import type { SessionHealthReporter } from "./sessionHealth.js";

/** A persisted chat being reopened: its file plus the events already on disk. */
/** The path the session log shows for events of a chat that is not recorded. */
const NOT_RECORDED = "(not recorded)";

/** The slash commands the editor's chat box accepts (see @localharness/host chatCommands). */
const VSCODE_CHAT_COMMANDS: readonly ChatCommandName[] = [
  "help", "status", "memory", "new", "profile", "compact", "record", "diff", "mirror",
];

/** What the view composes for one chat's system prompt (see sessionPromptOptions). */
export type SessionPrompt = Partial<ReturnType<typeof sessionPromptOptions>> & {
  memory?: SessionMemory;
};

export interface ResumedChat {
  filePath: string;
  events: TranscriptEvent[];
  /** How many of `events` the file holds, when not all (a chat that was not recorded). */
  written?: number;
  /** Whether the chat keeps recording, when carried over from a live session. */
  recording?: boolean;
  /**
   * Why the chat is rebuilt: `reopen` (the default) restores the reasoning and
   * the reminders, so the next request keeps the provider's cached prefix;
   * `profile_switch` rebuilds without them, as before.
   */
  cause?: "reopen" | "profile_switch";
}

/** Session-owned messages are routed by the provider to the visible chat. */
export type ChatSessionPost = (
  message: unknown,
) => boolean | Thenable<boolean>;

function runResultOutcome(
  stopReason: string,
  policyDenied: boolean,
  mutationVerificationFailed: boolean,
  toolFailedWithChanges: boolean,
): RunFinishedDecision {
  if (policyDenied) return decideRunFinished("denied", "policy_denied");
  if (mutationVerificationFailed) {
    return decideRunFinished("failed", "mutation_verification_failed");
  }
  // The surfaces must say the same thing about the same event: it is why
  // this projection is shared, and why test:parity compares the files they
  // actually emitted.
  if (toolFailedWithChanges) return decideRunFinished("failed", "tool_failed");
  switch (stopReason) {
    case "completed": return decideRunFinished("succeeded", "completed");
    case "cancelled": return decideRunFinished("cancelled", "cancelled");
    default: return decideRunFinished("failed", stopReason);
  }
}

export class ChatSession {
  private readonly orchestrator: TurnOrchestrator;
  private readonly writer: ChatRecorder;
  /** The chat's event log: every fact reaches the writer and the UI through it. */
  private readonly transcript: Transcript;
  /**
   * The chat's provenance line, held until the chat has something to say.
   *
   * It used to be appended in the constructor, and the writer wrote what it
   * was given: opening the sidebar created one transcript file per window,
   * even when nobody typed anything. With no message to title it, the history
   * list fell back to the filename stamp, so the menu filled with chats named
   * by a date. Holding the line until the first real event means a chat that
   * is never used leaves no file at all, while a chat that goes on to exist
   * gets byte-for-byte the file it always had: provenance first, then the
   * message that created it. A reopened chat holds its rebuild trace
   * (`history_rebuilt`) here too, for the same reason.
   */
  private pendingPrologue: TranscriptDraft[] = [];
  /** Immutable prefix loaded before this session instance began appending. */
  private readonly resumedEvents: readonly TranscriptEvent[];
  /** Legacy advisor transcripts remain readable evidence, never executable agents. */
  private readonly legacyAdvisorArchive: boolean;
  private readonly reviews: ReviewCoordinator;
  private contextSize: number | undefined;
  /**
   * The startup probe, while it runs. The first turn waits for it (it is
   * bounded by the probe budget): a generation that starts before n_ctx is
   * known has no context size in its metrics and no evidence for the context
   * pressure stop or the handoff.
   */
  private startupProbe: Promise<void> | undefined;
  private running = false;
  private started = false;
  /** Owned by the in-flight turn; aborting it is the webview Stop button. */
  private turnController: AbortController | undefined;
  private disposed = false;
  /** Awaiters used by teardown so an aborted turn reaches its durable tail. */
  private readonly idleWaiters = new Set<() => void>();
  /** Queued messages waiting for the current turn to finish. */
  private messageQueue: Array<{ text: string; images?: string[] }> = [];
  private readonly client: LlamaCppClient;
  private readonly apiBase: string;
  /**
   * Updated by the /models probe; false is the safe pre-probe default, unless
   * the profile declares `model.supportsImages` — an explicit operator claim
   * outranks a probe that never runs. Remote OpenAI-compatible catalogs
   * (QwenCloud and friends) answer /models without capability metadata and
   * have no /props at all, so probing alone can only ever say "text-only".
   */
  private supportsImages = false;
  private readonly approvals: ApprovalCoordinator;
  private permissionMode: ChatPermissionMode;
  private sessionSshPolicy: ChatSshMode = "profile";
  private readonly configuredTools: LocalHarnessConfig["tools"];
  private readonly configuredModel: string | undefined;
  /** `model.requireListedModel` and `model.unreachableHint`, for the status line. */
  private readonly readinessModel: LocalHarnessConfig["model"];
  private readonly configuredSupportsImages: boolean | undefined;
  private readonly configuredContextSize: number | undefined;
  private readonly inlineApiKey: boolean;
  /** For /memory and /status: whether the profile asked for memory, and how much index it shows. */
  private readonly memoryConfigured: boolean;
  private readonly memoryIndexChars: number | undefined;
  /**
   * What the last turn and the startup probe observed about the endpoint.
   * Read by the support report only: nothing here changes how a turn runs.
   */
  private lastStopReason: string | undefined;
  private endpointReachable: boolean | undefined;
  /** Retry of a failed probe: the server is often started after the chat is opened. */
  private reprobeTimer: ReturnType<typeof setTimeout> | undefined;
  private modelCompatible: boolean | undefined;
  private providerFailure: ProviderFailureObservation | undefined;
  /** Public, host-neutral events for the most recent interactive turn. */
  private completedRunEvents: readonly RunEventV1[] = [];
  /** Where the most recent turn wrote that contract, when it could. */
  private lastRunEventPath: string | undefined;
  private activeRun: {
    stream: RunEventBuffer;
    projection: ReturnType<typeof createRunProjectionState>;
  } | undefined;

  /**
   * Wire one webview to one workspace and one orchestrator. The constructor
   * establishes the event pipeline before generation: every proposal is
   * tracked, forwarded to the UI and persisted, while success still comes only
   * from core verification.
   *
   * With `resume`, the session reopens a persisted chat: it appends to the
   * same JSONL (sequence numbers continue after the last event on disk) and
   * the model context is rebuilt from those events — the transcript, not any
   * cached state, decides what the resumed model remembers.
   */
  constructor(
    private readonly deliver: ChatSessionPost,
    private readonly workspaceRoot: string,
    config: LocalHarnessConfig,
    private readonly profileName: string,
    workspacePolicy: WorkspacePolicy | undefined,
    /**
     * The system prompt and what keeps it current at a compaction, composed
     * by the view from the profile, LOCALHARNESS.md and the memory index.
     */
    private readonly prompt: SessionPrompt,
    resume?: ResumedChat,
    // MCP adapters are provider-owned: server processes outlive individual
    // chats, so sessions receive ready adapters instead of spawning anything.
    extraTools: readonly ToolAdapter[] = [],
    // Resource reader for @mcp:server:uri mentions, provider-owned like the
    // adapters; absent when no MCP servers are configured.
    private readonly mcpResources?: (
      server: string,
      uri: string,
    ) => Promise<{ text: string; truncated: boolean }>,
    private readonly health?: SessionHealthReporter,
    private readonly storage: ChatStorage = createChatStorage(),
    /**
     * The Mirror row of `/status`, from the view that owns the mirror: off, or
     * the hub, the label and where that setting came from. Absent, no row.
     */
    private readonly mirrorStatus?: () => string,
  ) {
    this.apiBase = config.model.apiBase;
    this.client = new LlamaCppClient({
      apiBase: config.model.apiBase,
      apiKey: modelApiKey(config.model, process.env),
      model: config.model.model,
    });
    this.configuredModel = config.model.model;
    this.readinessModel = config.model;
    this.configuredSupportsImages = config.model.supportsImages;
    // Hold the declared capability from the start: a probe that fails, or a
    // remote catalog that reports nothing, must not silently withdraw it.
    this.supportsImages = imageSupport(config.model.supportsImages);
    // The same for the window: declared, it is known before any probe answers.
    this.configuredContextSize = config.model.contextSize;
    this.contextSize = contextWindow(config.model.contextSize);
    this.inlineApiKey = Boolean(config.model.apiKey);
    this.memoryConfigured = config.memory !== undefined;
    this.memoryIndexChars = config.memory?.maxIndexChars;
    this.configuredTools = config.tools;
    this.permissionMode = initialPermissionMode(config.tools);
    this.approvals = new ApprovalCoordinator((message) => this.post(message));
    this.reviews = new ReviewCoordinator(workspaceRoot, (message) =>
      this.post(message),
    );
    const lspBridge = new VsCodeLspBridge(workspaceRoot);

    this.writer = storage.openWriter(
      workspaceRoot,
      resume
        ? {
            path: resume.filePath,
            events: resume.events,
            ...(resume.written === undefined ? {} : { written: resume.written }),
            ...(resume.recording === undefined ? {} : { recording: resume.recording }),
          }
        : undefined,
    );
    this.resumedEvents = resume?.events ?? [];
    this.legacyAdvisorArchive = this.resumedEvents.some(
      (event) => event.type === "advisor_requested" && event.role === "advisor",
    );
    const nextSeq = resume?.events.length
      ? resume.events[resume.events.length - 1]!.seq + 1
      : 0;
    const transcript = new Transcript(
      (event) => {
        this.writer.listener(event);
        if (this.activeRun) {
          projectTranscriptEvent(event, this.activeRun.stream, this.activeRun.projection);
        }
        this.health?.transcriptEvent(
          event,
          this.writer.recording ? this.writer.filePath : NOT_RECORDED,
        );
        // Raw reasoning kept for a rebuild only: the webview draws nothing from it.
        if (!isTranscriptOnlyEvent(event)) this.post({ type: "event", event: outsideTranscriptView(event) });
      },
      nextSeq,
      transcriptJsonlBytes(resume?.events ?? []),
    );
    this.transcript = transcript;
    const previousProfile = latestChatProfile(resume?.events ?? []);
    if (previousProfile?.profile !== profileName) {
      // Held, not appended: see `pendingPrologue`. A reopened chat that keeps
      // its profile has no prologue to write at all, exactly as before.
      this.pendingPrologue.push({
        type: "chat_profile",
        profile: profileName,
        ...(config.model.model ? { model: config.model.model } : {}),
        location: endpointLocation(config.model.apiBase),
      });
    }
    // The same seam as the CLI and the web: the history with its reasoning
    // and reminders when the endpoint stays (see rebuildConversation). The
    // trace line is held like the provenance one, so opening a chat to read
    // it leaves its file as it was.
    // Exact only under the profile the chat ran on (see sameChatProfile):
    // chatView adopts the stored profile first, so this guards the chats that
    // name none or the ones whose profile now points elsewhere.
    const sameProfile =
      resume !== undefined &&
      sameChatProfile(resume.events, {
        profile: profileName,
        location: endpointLocation(config.model.apiBase),
      });
    const rebuilt = resume
      ? rebuildConversation(
          resume.events,
          config,
          sameProfile ? (resume.cause ?? "reopen") : "profile_switch",
          "vscode",
        )
      : undefined;
    if (rebuilt && rebuilt.event.messageCount > 0) this.pendingPrologue.push(rebuilt.event);

    this.orchestrator = new TurnOrchestrator({
      generate: this.generateFn(config),
      // A text-only server rejects the whole request when an image part
      // reaches it. Project only the provider-bound history; accounting sees
      // this exact copy while canonical chat state keeps the attachment.
      prepareProviderMessages: (messages) =>
        this.supportsImages ? messages : withoutImageInputs(messages),
      tools: this.buildTools(config, lspBridge, extraTools),
      transcript,
      systemMessage: this.prompt.systemMessage ?? config.systemMessage,
      ...(this.prompt.systemPromptSourceBytes
        ? { systemPromptSourceBytes: this.prompt.systemPromptSourceBytes }
        : {}),
      ...(this.prompt.refreshSystemPrompt
        ? { refreshSystemPrompt: this.prompt.refreshSystemPrompt }
        : {}),
      ...(this.prompt.onContextSummary
        ? {
            // The memory's journal keeps a summary only of a chat that is recorded.
            onContextSummary: async (summary: string) => {
              if (this.writer.recording) await this.prompt.onContextSummary?.(summary);
            },
          }
        : {}),
      // The projection must be the SAME one the live loop used, or the rebuilt
      // tool messages would differ from the bytes the provider already has
      // cached and the resumed chat would pay a full re-prefill.
      initialHistory: rebuilt?.initialHistory,
      ...(rebuilt?.initialReminders?.length ? { initialReminders: rebuilt.initialReminders } : {}),
      initialPlan: resume ? latestPlanFromEvents(resume.events) : undefined,
      ...profileOrchestratorOptions(config, () => this.contextSize),
      selfCorrection: new LspSelfCorrection(
        (file) => readErrorDiagnostics(lspBridge, file),
        config.agent.selfCorrection,
      ),
      // Reviewed file tools are admitted without a modal: consent is collected
      // afterwards, inline, against the actual diff.
      policy: withWorkspacePolicy(
        async (request, spec) => {
          const tools = this.sessionTools();
          // A credential file is ruled by `tools.sensitiveFiles` before the
          // review shortcut: a review after the write would come too late.
          const guarded =
            (tools.sensitiveFiles ?? "allow") !== "allow" &&
            sensitiveFileInRequest(request, spec?.category) !== undefined;
          return tools.fileWritesPolicy === "ask" &&
            REVIEWED_FILE_TOOLS.has(request.name) &&
            !guarded
            ? {
                ruling: "allowed",
                reason: "verified file mutation requires post-write review",
              }
            : // A call the chat's "Approve for me" admits over a profile that
              // asks is recorded as that, not as a profile setting.
              chatAdmission(
                await policyFromConfig(tools, { workspaceRoot: this.workspaceRoot, homeDir: homedir() })(request, spec),
                await policyFromConfig(this.configuredTools, { workspaceRoot: this.workspaceRoot, homeDir: homedir() })(request, spec),
              );
        },
        workspacePolicy,
      ),
      confirm: async (request) => {
        const decision = await this.approvals.request(
          request,
          confirmationDetail(request),
        );
        if (decision === "allow_chat") {
          this.setPermissionMode("allow", true);
        }
        return decision !== "deny";
      },
      beforeExecute: (request) =>
        this.reviewEdits()
          ? this.reviews.prepare(request)
          : Promise.resolve(undefined),
      reviewOutcome: async (request, _spec, outcome, prepared, raw) => {
        if (!this.reviewEdits() || !REVIEWED_FILE_TOOLS.has(request.name)) {
          return outcome;
        }
        if (outcome.status !== "succeeded") return outcome;
        // Nothing was written — write_file of the content already there —
        // so there is nothing to accept or undo.
        if (outcome.changedPaths.length === 0) return outcome;
        return this.reviews.review(request, outcome, prepared, raw);
      },
      // Warnings become answerable rather than merely printed: the detector is
      // re-run after every verified mutation, and a blocking finding it still
      // reports keeps the turn from being recorded as completed.
      recheckWarnings: workspaceWarningRecheck(workspaceRoot),
      acknowledgeWarning: async (warning) => {
        // A modal, not an inline card: this question arrives when the turn is
        // already over and the chat has stopped drawing tool chips to hang a
        // card on. Cancelling it is a refusal, which is the safe reading of a
        // dialog the user dismissed.
        const keep = await vscode.window.showWarningMessage(
          "LocalHarness: the model did not resolve a warning about its own change.",
          { modal: true, detail: warning.message },
          "Keep the change",
        );
        return keep === undefined
          ? undefined
          : "accepted in the VS Code warning dialog by the user";
      },
    });
  }

  /**
   * Start the session exactly once. The webview handshake calls this after its
   * message listener exists, preventing a fast probe result from being posted
   * into the gap between HTML creation and renderer readiness.
   */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.postPermissionState();
    this.postRecordingState();
    // The `/` menu of the composer lists what this box accepts.
    this.post({ type: "chat_commands", commands: chatCommands(VSCODE_CHAT_COMMANDS) });
    // The renderer must learn the profile's SSH verdict before the first turn:
    // a blocked transport that looks merely unmentioned invites a retry loop.
    this.postSshState();
    this.startupProbe = this.probe(this.client, this.apiBase).finally(() => {
      this.startupProbe = undefined;
    });
  }

  /** A turn is in flight; this chat may continue while another is visible. */
  get busy(): boolean {
    return this.running;
  }

  /** Returns the number of messages waiting in the queue. */
  get queuedMessageCount(): number {
    return this.messageQueue.length;
  }

  get readOnly(): boolean {
    return this.legacyAdvisorArchive;
  }

  /** Chat-scoped permission preset, preserved when only the model changes. */
  get currentPermissionMode(): ChatPermissionMode {
    return this.permissionMode;
  }

  /** The JSONL file this session appends to — the chat's identity on disk. */
  get transcriptPath(): string {
    return this.writer.filePath;
  }

  /** Append-only public contract emitted by the latest VS Code turn. */
  get runEvents(): readonly RunEventV1[] {
    return this.activeRun?.stream.all() ?? this.completedRunEvents;
  }

  /** Where the latest turn wrote its RunEventV1 stream, when it could. */
  get runEventPath(): string | undefined {
    return this.lastRunEventPath;
  }

  /**
   * Open this turn's run-contract file.
   *
   * Returns undefined when the file cannot be opened. That is deliberate: a
   * full disk or a locked directory must not stop the user from having a
   * conversation, and the session transcript — the chat's own record — is
   * written by a different writer that is unaffected. What the failure must
   * not do is pass unnoticed, so it is reported.
   */
  private async openRunSink(runId: string): Promise<RunEventSink | undefined> {
    const path = defaultRunEventPath(runId);
    this.lastRunEventPath = undefined;
    try {
      const sink = await this.storage.openRunSink(runId, path, this.writer.recording);
      if (sink !== undefined) this.lastRunEventPath = path;
      return sink;
    } catch (error) {
      this.health?.runContractFailure(error, path);
      return undefined;
    }
  }

  /** Await pending appends so a fresh directory scan sees this chat's tail. */
  async flush(): Promise<void> {
    try {
      await this.writer.flush();
    } catch (error) {
      this.health?.persistenceFailure(error, this.writer.filePath);
    }
  }

  /**
   * True while this chat holds nothing that would be worth keeping: no
   * message, no answer, at most its own provenance line. The webview shows its
   * starting page for such a chat instead of an empty conversation.
   */
  get untouched(): boolean {
    return this.writer.events.every((event) => event.type === "chat_profile");
  }

  /**
   * Write the held provenance line, once, immediately before the chat's first
   * real event. Every path that can produce an event calls this first — a user
   * turn and a compaction — so a chat that exists on disk always opens with the
   * line saying which profile and endpoint wrote it.
   */
  private ensurePrologue(): void {
    const prologue = this.pendingPrologue;
    if (prologue.length === 0) return;
    this.pendingPrologue = [];
    for (const draft of prologue) this.transcript.append(draft);
  }

  /**
   * Accept one user submission while enforcing a single in-flight turn. @file
   * expansion happens before orchestration so attached bytes become part of
   * the actual model message; attached images ride alongside as multimodal
   * content. An image-only turn (no prose) is valid. Completion always clears
   * the busy state in a finally block, including provider and host-stop
   * failures.
   */
  async handleUserMessage(text: string, images?: string[], literal = false): Promise<void> {
    if (this.running) {
      // Queue the message instead of dropping it; the webview allows sending
      // while busy and shows a queued indicator.
      this.messageQueue.push({ text, images });
      this.post({ type: "queue_state", count: this.messageQueue.length });
      return;
    }
    if (this.legacyAdvisorArchive) {
      this.post({
        type: "status",
        ok: false,
        text: "Legacy advisor chats are read-only audit records. Continue in the linked source chat.",
      });
      this.post({ type: "turn_done" });
      return;
    }
    const trimmed = text.trim();
    if (trimmed === "" && !images?.length) return;
    // `literal`: a message typed as //text, already unescaped to /text.
    const record = images?.length || literal ? undefined : parseRecordCommand(trimmed);
    if (record) {
      if ("error" in record) {
        this.post({ type: "status", ok: false, text: record.error });
      } else {
        const outcome = await applyRecordCommand(record.action, this.writer, this.storage);
        this.post({ type: "status", ok: outcome.level === "info", text: outcome.text });
        this.postRecordingState();
      }
      this.post({ type: "turn_done" });
      return;
    }
    if (this.writer.undecided) {
      // `ask`: the first message of each chat asks whether to record it.
      const answer = await vscode.window.showInformationMessage(
        "Record this chat on disk?",
        { modal: false },
        "Record",
        "Do not record",
      );
      if (answer === "Record") this.writer.start();
      else this.writer.stop();
      this.post({ type: "status", ok: true, text: recordingStatus(this.writer, this.storage) });
      this.postRecordingState();
    }
    const compact = images?.length || literal ? undefined : parseCompactCommand(trimmed);
    if (compact) {
      await this.compactConversation(compact.focus);
      return;
    }
    const command = images?.length || literal ? undefined : parseChatCommand(trimmed, VSCODE_CHAT_COMMANDS);
    if (command?.kind === "message") {
      await this.handleUserMessage(command.text, images, true);
      return;
    }
    if (command) {
      await this.runChatCommand(command);
      this.post({ type: "turn_done" });
      return;
    }
    if (images?.length && !this.supportsImages) {
      this.post({
        type: "image_unsupported",
        text: IMAGE_UNSUPPORTED_TEXT,
        draftText: text,
        images,
      });
      this.post({ type: "turn_done" });
      return;
    }

    // From here on this chat is real: the provenance line goes out with it,
    // and only now does the chat get a file.
    this.ensurePrologue();
    this.running = true;
    this.turnController = new AbortController();
    const runId = randomUUID();
    // The turn's public contract is written to disk as it is produced, not
    // held in memory and dropped when the turn ends. The path comes from the
    // run id alone, so it is reachable by anything that knows the run — a
    // parity test, a support report, a person — and by nothing that has to go
    // through the editor to find it.
    const runSink = await this.openRunSink(runId);
    const runStream = new RunEventBuffer(runId, undefined, (event) => runSink?.append(event));
    const runProjection = createRunProjectionState();
    this.activeRun = { stream: runStream, projection: runProjection };
    let runFinished = false;
    const sessionTools = this.sessionTools();
    const approvalMode = sessionTools.fileWritesPolicy === "deny" &&
      sessionTools.terminalPolicy === "deny"
      ? "deny"
      : this.permissionMode === "allow"
        ? "allow"
        : "policy";
    runStream.append("run_started", {
      profile: this.profileName,
      provider: {
        id: "llama.cpp",
        location: endpointLocation(this.apiBase),
        ...(this.configuredModel ? { model: this.configuredModel } : {}),
      },
      inputSource: "text",
      approvalMode,
    });
    // Host-initiated turns never pass through the
    // composer's submit, so the busy state is announced here: this message is
    // what arms the webview Stop button for every turn, whoever started it.
    this.post({ type: "turn_started" });
    try {
      const { text: outgoing, images: allImages } = await this.composeTurn(
        trimmed,
        images,
      );
      if (this.startupProbe) await this.startupProbe.catch(() => undefined);
      const result = await this.orchestrator.runTurn(
        outgoing,
        allImages.length > 0 ? allImages : undefined,
        this.turnController.signal,
      );
      this.lastStopReason = result.stopReason;
      const final = runResultOutcome(
        result.stopReason,
        runProjection.policyDenied,
        runProjection.mutationVerificationFailed,
        runProjection.toolFailedWithChanges,
      );
      runStream.append("run_finished", final);
      runFinished = true;
      runStream.validate({ requireFinished: true });
      this.completedRunEvents = [...runStream.all()];
      // Session summary — common formatter; only a turn that produced a
      // result has accounting to show, so this stays inside the try.
      this.post({
        type: "session_cost",
        text: formatSessionCost(result.sessionCost.snapshot(), this.contextSize),
      });
    } catch (error) {
      const aborted = this.turnController?.signal.aborted === true;
      if (!runFinished) {
        runStream.append(
          "run_finished",
          aborted
            ? decideRunFinished("cancelled", "cancelled")
            : decideRunFinished("aborted", "adapter_error"),
        );
        runFinished = true;
      }
      this.completedRunEvents = [...runStream.all()];
      this.post({ type: "status", ok: false, text: String(error) });
    } finally {
      // Flush before anything else can fail: the run's own record must reach
      // disk even when the turn ended badly. A sink error is reported, never
      // allowed to take the editor down with it.
      if (runSink !== undefined) {
        try {
          await runSink.flush();
        } catch (error) {
          this.health?.runContractFailure(error, this.lastRunEventPath ?? "unavailable");
        } finally {
          await runSink.close().catch(() => undefined);
        }
      }
      this.activeRun = undefined;
      this.running = false;
      this.turnController = undefined;
      this.post({ type: "turn_done" });
      if (!this.writer.recording) this.postRecordingState();
      // Drained HERE and not in the try: handleUserMessage refuses while
      // `running` is true, and inside the try it still is — the queued message
      // was shifted off and pushed straight back, forever. Draining after the
      // flag is cleared is also what makes a FAILED turn release the queue
      // instead of stranding it.
      if (this.disposed) {
        this.messageQueue = [];
        this.resolveIdleWaiters();
      } else {
        void this.processQueuedMessage();
      }
    }
  }

  /**
   * A slash command of the chat box. None of them reaches the model or the
   * transcript: the answer is a card in the view, and /new and /profile go
   * back to the view as the same requests its buttons make, so their guards
   * (no switch during a turn, a profile that exists) stay in one place.
   */
  private async runChatCommand(command: Exclude<ChatCommand, { kind: "message" }>): Promise<void> {
    const output = (title: string, text: string, ok = true) =>
      this.post({ type: "command_output", title, text, ok });
    switch (command.kind) {
      case "help":
        output(command.topic ? "Help" : "Commands", chatHelpText(VSCODE_CHAT_COMMANDS, command.topic));
        return;
      case "unknown":
        output("Unknown command", unknownChatCommandText(command.name, VSCODE_CHAT_COMMANDS), false);
        return;
      case "memory":
        output(
          command.query ? `Memory: ${command.query}` : "Memory",
          await memoryCommandText(
            this.prompt.memory,
            this.memoryIndexChars,
            command.query,
            this.memoryConfigured
              ? "The profile enables memory but the store is not open (locked storage key, or an error in the LocalHarness output)."
              : undefined,
          ),
        );
        return;
      case "status":
        output("Status", this.statusText());
        return;
      case "new":
        this.post({ type: "command_action", action: "new_chat" });
        return;
      case "profile":
        this.post({ type: "command_action", action: "select_profile", ...(command.name ? { name: command.name } : {}) });
        return;
      case "mirror":
        // The chat box's /mirror is the + menu's switch, nothing more: the hub
        // and the token file are asked for in the editor's own dialogs, never
        // typed here, where what is typed is recorded and then copied.
        if (command.argument !== undefined) {
          output(
            "Mirror",
            "In VS Code /mirror takes no arguments: it switches the copy on or off and asks for the hub. Text a viewer left is under + → Text from the viewer.",
            false,
          );
          return;
        }
        this.post({ type: "command_action", action: "mirror_toggle" });
        return;
      case "diff": {
        const stat = await runGit(this.workspaceRoot, ["diff", "--stat", "--no-color", "--no-ext-diff"]);
        if (stat.exitCode !== 0) {
          output("Git changes", `git diff is not available here: ${stat.stderr.trim() || `exit ${stat.exitCode}`}`, false);
          return;
        }
        output("Git changes", stat.stdout.trim() === "" ? "No tracked Git change." : stat.stdout.trimEnd());
        void vscode.commands.executeCommand("workbench.view.scm");
        return;
      }
    }
  }

  /** `/status`: what this chat runs on, in the order a support question asks it. */
  private statusText(): string {
    const reachable =
      this.endpointReachable === undefined ? "checking" : this.endpointReachable ? "reachable" : "not reachable";
    return statusCommandText([
      ["Profile", this.profileName],
      ["Model", this.configuredModel ?? "(the server's)"],
      ["Endpoint", `${this.apiBase} · ${reachable}`],
      ["Context", this.contextSize === undefined ? "unknown" : `${this.contextSize.toLocaleString("en-US")} tokens`],
      ["Images", this.supportsImages ? "supported" : "not supported"],
      ["Permissions", this.permissionMode],
      ["SSH", this.sessionSshPolicy],
      ["Recording", recordingStatus(this.writer, this.storage)],
      ["Encryption", this.storage.encrypted ? "on" : this.storage.locked ? "required, key locked: nothing is written" : "off"],
      ["Memory", !this.memoryConfigured ? "off" : this.prompt.memory ? "on" : "enabled but not open"],
      ["Mirror", this.mirrorStatus?.()],
      ["Chat file", this.writer.recording ? this.writer.filePath : NOT_RECORDED],
      ["Workspace", this.workspaceRoot],
    ]);
  }

  /**
   * `/compact [focus]`: the model summarizes the conversation, which goes on
   * from the summary, the newest messages and the current text of recent
   * files. Busy like a turn, so Stop cancels it and messages queue behind it.
   */
  private async compactConversation(focus?: string): Promise<void> {
    // Compaction is an event like any other: the chat it belongs to gets its
    // provenance line first, so the file never starts with a handoff.
    this.ensurePrologue();
    this.running = true;
    this.turnController = new AbortController();
    this.post({ type: "turn_started" });
    try {
      const result = await this.orchestrator.compact(focus, this.turnController.signal);
      this.post({
        type: "status",
        ok: result.compacted,
        text: result.compacted
          ? `Conversation compacted: ${result.detail}.`
          : `Not compacted: ${result.detail}.`,
      });
    } catch (error) {
      this.post({ type: "status", ok: false, text: `Compaction failed: ${String(error)}` });
    } finally {
      try {
        await this.writer.flush();
      } catch (error) {
        this.health?.persistenceFailure(error, this.writer.filePath);
      }
      this.running = false;
      this.turnController = undefined;
      this.post({ type: "turn_done" });
      if (this.disposed) {
        this.messageQueue = [];
        this.resolveIdleWaiters();
      } else {
        void this.processQueuedMessage();
      }
    }
  }

  /**
   * Process the next queued message, if any. Called after a turn completes.
   */
  private async processQueuedMessage(): Promise<void> {
    const next = this.messageQueue.shift();
    this.post({ type: "queue_state", count: this.messageQueue.length });
    if (!next) {
      this.resolveIdleWaiters();
      return;
    }
    await this.handleUserMessage(next.text, next.images);
  }

  /**
   * What this session observed, for the support report. Config-level facts
   * (profile, policies, configured servers) belong to the provider, which owns
   * the catalog; what is only knowable here is the endpoint's behaviour.
   */
  diagnosticObservations(): {
    endpointReachable?: boolean;
    modelCompatible?: boolean;
    httpStatus?: number;
    contextSize?: number;
    supportsImages: boolean;
    lastStopReason?: string;
  } {
    return {
      ...(this.endpointReachable === undefined
        ? {}
        : { endpointReachable: this.endpointReachable }),
      ...(this.modelCompatible === undefined
        ? {}
        : { modelCompatible: this.modelCompatible }),
      ...(this.providerFailure?.httpStatus === undefined
        ? {}
        : { httpStatus: this.providerFailure.httpStatus }),
      ...(this.contextSize === undefined ? {} : { contextSize: this.contextSize }),
      supportsImages: this.supportsImages,
      ...(this.lastStopReason ? { lastStopReason: this.lastStopReason } : {}),
    };
  }

  /** Forward live MCP tool progress to the webview (transient UI only). */
  postMcpProgress(event: McpToolProgressEvent): void {
    this.post({ type: "mcp_progress", ...event });
  }

  /** Forward live background-process output to the webview (transient UI only). */
  postProcessOutput(event: ProcessOutputEvent): void {
    this.post({ type: "process_output", ...event });
  }

  /**
   * Honor the webview Stop button. Aborting the controller stops streaming
   * immediately and the orchestrator closes the turn at the next host
   * boundary; a pending edit review is resolved as Undo because stopping the
   * turn must not silently keep an unreviewed workspace change.
   */
  cancelTurn(): void {
    this.messageQueue = [];
    this.post({ type: "queue_state", count: 0 });
    if (!this.running) {
      this.resolveIdleWaiters();
      return;
    }
    this.approvals.cancelAll();
    this.reviews.cancelAll();
    this.turnController?.abort();
  }

  /** Resolve an inline review promise from a webview decision. */
  handleReviewDecision(
    reviewId: string,
    decision: "accept" | "accept_chat" | "undo",
  ): void {
    if (decision === "accept_chat") this.setPermissionMode("allow", true);
    this.reviews.decide(reviewId, decision === "undo" ? "undo" : "accept");
  }

  /** Resolve one inline pre-execution request. */
  handleApprovalDecision(
    approvalId: string,
    decision: ApprovalDecision,
  ): void {
    this.approvals.decide(approvalId, decision);
  }

  /** Change only this chat's admission preset; config and future chats stay put. */
  setPermissionMode(mode: ChatPermissionMode, whileBusy = false): void {
    if (this.running && !whileBusy) return;
    this.permissionMode = mode;
    this.postPermissionState();
  }
  /** Change only the SSH policy for this chat; config and future chats stay put. */
  setSshPolicy(mode: ChatSshMode): void {
    if (this.running) return;
    this.sessionSshPolicy = mode;
    this.postSshState();
  }

  /** Show the immutable before/after diff for one reviewed path. */
  showReviewDiff(reviewId: string, path?: string): Promise<void> {
    return this.reviews.showDiff(reviewId, path);
  }

  /**
   * Close persistence and fail safe on unresolved reviews. Undo is selected for
   * every pending edit because disappearing UI must not be interpreted as user
   * consent to keep a mutation. The returned promise resolves once pending
   * writes landed, so a caller about to reopen or delete this chat's file
   * observes the complete transcript.
   */
  async dispose(): Promise<void> {
    // Closing the view must not silently accept a pending workspace change.
    this.approvals.cancelAll();
    this.reviews.cancelAll();
    // A startup probe may still settle after a fast model switch. Retired
    // sessions must not overwrite the new session's status pills.
    this.disposed = true;
    if (this.reprobeTimer !== undefined) clearTimeout(this.reprobeTimer);
    this.cancelTurn();
    if (this.running) {
      await new Promise<void>((resolve) => this.idleWaiters.add(resolve));
    }
    await this.flush();
    // A mirrored chat lets go of its client with the session, or every chat
    // ever opened in this window would keep a heartbeat and a held read.
    await this.writer.close?.().catch(() => undefined);
  }

  /**
   * Stream one generation and mirror it into the webview. The text-channel
   * circuit breaker is armed here because a verbatim loop never proposes a tool
   * call, so LoopBudget alone cannot stop it (a model once repeated a planning
   * block verbatim for minutes).
   */
  private generateFn(config: LocalHarnessConfig): GenerateFn {
    const streamGeneration = createGenerateFn(this.client, config, {
      getContextSize: () => this.contextSize,
      // The transport's own account of a failed generation: a 401 and a dead
      // endpoint are different bugs, and the support report must not have to
      // infer which one from the sentence the stop was written in.
      onProviderError: (error) => {
        const observed = observeProviderFailure(error);
        if (!observed) return;
        this.providerFailure = observed;
        if (observed.endpointReachable !== undefined) {
          this.endpointReachable = observed.endpointReachable;
        }
      },
      onStreamEvent: (event) => {
        // A streaming endpoint is a reachable endpoint. The status line is
        // otherwise only refreshed by the probe at chat start, so a server
        // started (or restarted) after the chat was opened kept showing
        // "offline" while it generated.
        if (this.endpointReachable !== true) {
          this.endpointReachable = true;
          void this.probe(this.client, this.apiBase);
        }
        if (event.type === "text_delta") {
          this.post({ type: "delta", text: event.text });
        } else if (event.type === "reasoning_delta") {
          this.post({ type: "reasoning_delta", text: event.text });
        } else if (event.type === "prompt_progress") {
          this.post({ type: "prompt_progress", progress: event.progress });
        } else if (event.type === "generation_progress") {
          this.post({
            type: "generation_progress",
            metrics: { ...event.metrics, contextSize: this.contextSize },
          });
        }
      },
    });
    return async (messages, tools, signal) => {
      this.post({ type: "generation_started", contextSize: this.contextSize });
      return streamGeneration(messages, tools, signal);
    };
  }

  /**
   * Assemble this session's tool set. Tree-sitter and the LSP bridge must
   * analyze the same text, so both prefer the live editor buffer over the
   * saved file.
   *
   * ## The SSH verdict is read per call, not frozen here
   *
   * The orchestrator indexes its adapters once, in its constructor, and
   * `composeHostTools` bakes `allowSsh` into the command adapter. This method
   * used to read the chat's override while composing, so the set stayed on
   * whatever the policy was at that instant and `setSshPolicy` — which only
   * moves a field and posts a label — changed nothing that runs. A chat put on
   * `SSH: block` over a profile that admits SSH went on admitting it while the
   * composer line said it was blocked, and the opposite pairing rejected every
   * `ssh` with the UI claiming it was allowed.
   *
   * Both catalogues are composed here and each call is delegated to the one the
   * chat is running under at that moment, so the selector and the tool cannot
   * disagree — nor can the run manifest, whose isolation descriptor is written
   * from the adapter that actually ran. The other surfaces reach the same
   * result by rebuilding the orchestrator, which this one cannot do mid-chat.
   */
  private buildTools(
    config: LocalHarnessConfig,
    lspBridge: VsCodeLspBridge,
    extraTools: readonly ToolAdapter[],
  ): ToolAdapter[] {
    const compose = (sshPolicy: "allow" | "blocked"): ToolAdapter[] =>
      composeHostTools({
        workspaceRoot: this.workspaceRoot,
        config: { ...config, tools: { ...config.tools, sshPolicy } },
        lspBridge,
        // The editor is the only host that can read an unsaved buffer, and both
        // Tree-sitter and the bridge must analyze the same text.
        hostTools: extraTools,
        ...(this.prompt.memory ? { memory: this.prompt.memory } : {}),
        recording: () => this.writer.recording,
        // consult.editor: the Claude Code extension of this window answers.
        editorConsultant: claudeCodeConsultant({
          getExtension: (id) => vscode.extensions.getExtension(id),
          getCommands: () => vscode.commands.getCommands(true),
          executeCommand: (command, ...args) => vscode.commands.executeCommand(command, ...args),
          notify: (message) => void vscode.window.showInformationMessage(message),
        }),
        // consult.mode: abstract — the exact bytes in a read-only tab, then a modal.
        consult: {
          profile: this.profileName,
          auditCodec: () => this.storage.codec("audit"),
          approve: editorConsultApproval(vsCodeConsultPreviewUi()),
        },
      });
    return withLiveSshPolicy(compose("blocked"), compose("allow"), () =>
      this.sshAdmitted(),
    );
  }

  /**
   * Whether SSH is admitted right now: the chat's override if it states one,
   * the profile otherwise. The single answer `buildTools` and `postSshState`
   * both derive from, so the label and the behaviour come from one rule.
   */
  private sshAdmitted(): boolean {
    return this.sessionSshPolicy === "profile"
      ? this.configuredTools.sshPolicy === "allow"
      : this.sessionSshPolicy === "allow";
  }

  /**
   * Expand @file and @mcp mentions into the text the model actually receives,
   * and report to the renderer what was attached or skipped.
   */
  private async composeTurn(
    trimmed: string,
    images?: string[],
  ): Promise<{ text: string; images: string[] }> {
    const composed = await composeUserTurn(trimmed, this.workspaceRoot, {
      supportsImages: this.supportsImages,
      ...(this.mcpResources ? { readMcpResource: this.mcpResources } : {}),
    });
    const label = (note: { kind: string; label: string }): string =>
      note.kind === "mcp" ? `mcp:${note.label}` : note.label;
    const attached = composed.attached.map(label);
    const skipped = composed.skipped.map((note) =>
      note.kind === "image"
        ? `${note.label} (image: server is text-only)`
        : label(note),
    );
    if (attached.length || skipped.length) {
      this.post({ type: "context", attached, skipped });
    }
    return {
      text: composed.text,
      // Mention images join pasted screenshots; the cap protects the webview
      // transcript, which carries every image as a base64 data URL.
      images: [...(images ?? []), ...composed.images].slice(
        0,
        MAX_IMAGES_PER_MESSAGE,
      ),
    };
  }

  /**
   * Probe model identity and effective context with a bounded request. The
   * result updates presentation metadata only; failure produces an honest
   * offline status and does not synthesize a model name or context size.
   */
  private async probe(client: LlamaCppClient, apiBase: string): Promise<void> {
    if (this.reprobeTimer !== undefined) {
      clearTimeout(this.reprobeTimer);
      this.reprobeTimer = undefined;
    }
    try {
      const runtime = await probeRuntime(client);
      this.endpointReachable = true;
      this.supportsImages = imageSupport(
        this.configuredSupportsImages,
        runtime.supportsImages,
      );
      this.contextSize = contextWindow(this.configuredContextSize, runtime.contextSize);
      // Absent ids prove nothing either way; only a catalog that listed
      // something without the configured id is an incompatibility.
      if (this.configuredModel && runtime.ids.length > 0) {
        this.modelCompatible = runtime.ids.includes(this.configuredModel);
      }
      // `model.requireListedModel`: the endpoint answers, but not with this
      // profile's model. The status says so; the per-turn check in
      // createGenerateFn refuses to send.
      const readiness = modelReadiness(this.readinessModel, { ids: runtime.ids });
      if (readiness.stop) {
        this.post({
          type: "status",
          ok: false,
          text: readiness.state === "different" ? "different model — session stopped" : "model not listed — session stopped",
          detail: `${readiness.message}; the profile requires it (model.requireListedModel)`,
          inlineApiKey: this.inlineApiKey,
          supportsImages: this.supportsImages,
        });
        return;
      }
      this.post({
        type: "status",
        ok: true,
        profile: this.profileName,
        model: this.configuredModel ?? runtime.label,
        reportedModel: runtime.label,
        modelListed:
          this.configuredModel === undefined ||
          !apiBase.startsWith("https://") ||
          runtime.ids.includes(this.configuredModel),
        inlineApiKey: this.inlineApiKey,
        contextSize: this.contextSize,
        supportsImages: this.supportsImages,
        text: `connected to ${apiBase}`,
      });
    } catch (error) {
      if (this.disposed) return;
      this.endpointReachable = false;
      // Keep looking for the server while the chat is idle: the status turns
      // to "connected" by itself once llama-server is up.
      this.reprobeTimer = setTimeout(() => {
        this.reprobeTimer = undefined;
        if (!this.disposed && this.endpointReachable !== true) void this.probe(client, apiBase);
      }, 5000);
      this.post({
        type: "status",
        ok: false,
        text: this.readinessModel.unreachableHint
          ? `server not reachable — ${this.readinessModel.unreachableHint}`
          : apiBase.startsWith("https://")
            ? "connection failed — check endpoint, API key and model id"
            : `server not reachable at ${apiBase} — retrying`,
        detail: this.readinessModel.unreachableHint
          ? unreachableMessage({ ...this.readinessModel, apiBase }, error)
          : String(error),
        inlineApiKey: this.inlineApiKey,
        // A failed probe proves nothing about vision either way, so the
        // declared capability survives it. Without this the composer would
        // refuse a paste the profile explicitly allows.
        supportsImages: this.supportsImages,
      });
    }
  }

  /**
   * Keep host-to-webview messaging behind one fire-and-forget boundary. Domain
   * state is already committed to the transcript before this method is called,
   * so a disposed or temporarily unavailable webview cannot change truth.
   */
  private post(message: unknown): void {
    if (this.disposed) return;
    void Promise.resolve(this.deliver(message)).then(
      (delivered) => {
        if (!delivered) {
          this.health?.deliveryFailure(
            "postMessage returned false",
            this.writer.filePath,
          );
        }
      },
      (error: unknown) =>
        this.health?.deliveryFailure(error, this.writer.filePath),
    );
  }

  /**
   * Whether this chat reaches the disk, for the header pill and the status bar.
   * Hidden while recording was never configured and the chat is written, as
   * before recording could be turned off.
   */
  private postRecordingState(): void {
    this.post({
      type: "recording_state",
      visible: this.storage.recording.source !== "default" || !this.writer.recording,
      recording: this.writer.recording,
      undecided: this.writer.undecided,
      held: this.writer.held,
      encrypted: this.storage.encrypted,
      text: recordingStatus(this.writer, this.storage),
    });
  }

  /** Events held in memory only: lost if the chat closes without /record save. */
  get unsavedEvents(): number {
    return this.writer.recording ? 0 : this.writer.held;
  }

  /** Every event of this chat and how many are on disk, for a profile switch that keeps it. */
  chatEvents(): { events: readonly TranscriptEvent[]; written: number; recording: boolean } {
    return { events: this.writer.events, written: this.writer.written, recording: this.writer.recording };
  }

  private reviewEdits(): boolean {
    return this.sessionTools().fileWritesPolicy === "ask";
  }

  /** The chat's mode over the profile: it may relax or tighten, but never lift a deny. */
  private sessionTools(): LocalHarnessConfig["tools"] {
    return toolsUnderMode(this.configuredTools, this.permissionMode);
  }

  private postPermissionState(): void {
    this.post({
      type: "permission_state",
      mode: this.permissionMode,
      fileWritesDenied: this.configuredTools.fileWritesPolicy === "deny",
      terminalDenied: this.configuredTools.terminalPolicy === "deny",
      // What the mode amounts to, for the composer line: "Profile" alone does
      // not say whether this chat asks.
      effective: {
        files: this.sessionTools().fileWritesPolicy,
        terminal: this.sessionTools().terminalPolicy,
      },
    });
  }
  private postSshState(): void {
    const sshPolicy = this.sshAdmitted() ? "allow" : "blocked";
    this.post({
      type: "ssh_state",
      mode: this.sessionSshPolicy,
      sshPolicy,
    });
  }

  private resolveIdleWaiters(): void {
    if (this.running || this.messageQueue.length > 0) return;
    for (const resolve of this.idleWaiters) resolve();
    this.idleWaiters.clear();
  }
}

export type { ChatPermissionMode };
export type ChatSshMode = "allow" | "deny" | "profile";
