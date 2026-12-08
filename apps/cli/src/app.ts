/**
 * LocalHarness trial CLI (migration step 5, M4 config + @file).
 *
 * Wires provider-llamacpp + tools-node into the core orchestrator against a
 * local llama-server. Mutating tools follow tools.fileWritesPolicy (ask by
 * default); every tool lifecycle event is printed from the transcript, so
 * what the user sees is derived from the same events the model sees.
 *
 * Config: global ~/.localharness/config.yaml with named profiles, valid for
 * every workspace (validated at startup, unknown keys are fatal). Flags:
 *   --profile <name>     profile name; wins over LOCALHARNESS_PROFILE
 *   --help               print usage and exit
 * Env overrides:
 *   LOCALHARNESS_CONFIG     config file path (default ~/.localharness/config.yaml)
 *   LOCALHARNESS_PROFILE    profile name (default: defaultProfile, "default")
 *   LOCALHARNESS_API_KEY    model key when the profile sets no model.apiKeyEnv
 *   LOCALHARNESS_API_BASE   wins over model.apiBase
 *   LOCALHARNESS_WORKSPACE  workspace root (default process.cwd())
 *   LOCALHARNESS_VERBOSE    set to 1 for raw tool output and generation metrics
 *
 * Message syntax: @path/to/file attaches the file content to the message.
 * Session command /profile swaps the endpoint and keeps the conversation by
 * rebuilding provider history from the append-only transcript.
 */

import { homedir } from "node:os";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { stderr, stdin, stdout } from "node:process";
import {
  ConfigError,
  LspSelfCorrection,
  latestPlanFromEvents,
  policyFromConfig,
  historyFromEvents,
  TurnOrchestrator,
  type GenerateFn,
} from "@localharness/core";
import {
  applyRecordCommand,
  artifactBuildId,
  browserManagerFor,
  chatCommandHelpText,
  composeHostTools,
  composeUserTurn,
  createGenerateFn,
  defaultDiagnosticReportPath,
  HostMemory,
  HistoryRecorder,
  drainHistoryQueue,
  historyPromptBlock,
  memoryOpenOptions,
  missingConfigText,
  sessionPromptOptions,
  artifactLocation,
  hostDiagnosticReport,
  contextWindow,
  imageSupport,
  observeProviderFailure,
  modelReadiness,
  probeRuntime,
  type ModelReadiness,
  profileOrchestratorOptions,
  renderDiagnosticReport,
  formatSessionCost,
  recordingStatus,
  unsavedWarning,
  undoRefusedByPolicy,
  type ProviderFailureObservation,
} from "@localharness/host";
import { cliDiagnosticState } from "./chat/diagnostics.js";
import { runHeadless } from "./headless.js";
import { runLspDoctor } from "./lspDoctor.js";
import { runTranscriptCommand } from "./transcript.js";
import { runMemoryCommand } from "./memory.js";
import { isEncryptedFile, readPlainRecord, runStorageCommand, runTranscriptExport, unlockStorage } from "./storage.js";
import { runTranscriptReasoning } from "./transcriptReasoning.js";
import { openConsolidation } from "./consolidation.js";
import { readSecret } from "./terminal/secret.js";
import {
  ActivityIndicator,
  ModelReasoningPanel,
  compactTerminalText,
  mentionLine,
  megabytes,
  renderEvent,
  renderDiff,
  renderSessionBanner,
  renderTurnFooter,
  statusLine,
} from "./terminal/renderer.js";
import { paint } from "./terminal/format.js";
import { ChatController, type ChatProfileIdentity } from "./chat/chatController.js";
import {
  configForSession,
  permissionModeLabel,
  permissionsSummary,
  type SessionPermissionMode,
  type SessionSshMode,
} from "./chat/sessionPermissions.js";
import { QueuedLineInput } from "./chat/inputQueue.js";
import {
  cliUsage,
  CliUsageError,
  cliEnv,
  parseCliOptions,
} from "./options.js";
import {
  parseSessionInput,
  renderProfileList,
  resolveNamedTarget,
  SESSION_HELP,
  type ProfileChoice,
} from "./chat/commands.js";
import {
  applyRemoteCommand,
  remoteArrivalText,
  mirrorOriginLabel,
  remoteConfigFromEnv,
  type RemoteInputHandle,
  shortHub,
} from "./chat/remoteCommand.js";
import { decideProfileSwitch } from "./chat/switching.js";
import type { PlanSnapshot } from "@localharness/protocol";
import { LlamaCppClient } from "@localharness/provider-llamacpp";
import {
  BackgroundProcessManager,
  type BrowserSessionManager,
  createChatStorage,
  resolveRecording,
  connectLspServers,
  connectMcpServers,
  describeRecovery,
  recoverJournals,
  endpointLocation,
  formatConsultPreview,
  loadGlobalConfigCatalog,
  modelApiKey,
  loadProjectInstructions,
  loadWorkspacePolicy,
  createMirrorGate,
  createMirrorInbox,
  MirrorConfigError,
  type MirrorIncoming,
  mirrorEnvWithConfig,
  mirrorSettingsFromEnv,
  profileCards,
  pruneRunEvents,
  pruneTranscripts,
  readErrorDiagnostics,
  resolveShell,
  runGit,
  transcriptUsage,
  undoLastVerifiedMutation,
  withWorkspacePolicy,
  workspaceWarningRecheck,
} from "@localharness/tools-node";
import { cliVersion } from "./version.js";

/**
 * Compose the CLI from independent adapters, then keep one orchestrator alive
 * for the interactive session. The readline loop owns human messages only;
 * tool recursion stays inside core so CLI and VS Code share identical safety
 * and verification semantics.
 */
/**
 * Finish any publication a previous run died in the middle of, and say so.
 * Repairing in silence would leave the next person with a file they never
 * saw written and no way to learn why.
 */
async function announceRecovery(workspaceRoot: string): Promise<boolean> {
  const message = describeRecovery(await recoverJournals(workspaceRoot));
  if (message !== undefined) stdout.write(`${message}\n`);
  return message !== undefined;
}

export async function runCli(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const options = parseCliOptions([...argv]);
  if (options.help) {
    stdout.write(`${cliUsage(options.helpTopic)}\n`);
    return;
  }
  if (options.version) {
    // The same two facts the support report starts with: what the source
    // claims, and which bytes are answering.
    const version = await cliVersion(join(__dirname, "..", "package.json"));
    stdout.write(`localharness ${version} (build ${await artifactBuildId()})\n`);
    return;
  }
  if (options.command === "run") {
    process.exitCode = await runHeadless(options as Parameters<typeof runHeadless>[0]);
    return;
  }
  if (options.command === "storage" && options.storageCommand !== undefined) {
    process.exitCode = await runStorageCommand(options.storageCommand, {
      stdout,
      stderr,
      env: process.env,
      prompt: readSecret,
    });
    return;
  }
  if (options.command === "transcript" && options.transcriptCommand !== undefined) {
    const io = { stdout, stderr, env: process.env, prompt: readSecret };
    if (options.transcriptCommand.subcommand === "export") {
      process.exitCode = await runTranscriptExport(options.transcriptCommand.input, io);
      return;
    }
    if (options.transcriptCommand.subcommand === "reasoning") {
      process.exitCode = await runTranscriptReasoning(options.transcriptCommand, {
        stdout,
        stderr,
        read: (path) => readPlainRecord(path, io),
      });
      return;
    }
    // An encrypted run contract is read with this device's key; a plain one
    // exactly as before, without loading a profile at all.
    if (await isEncryptedFile(options.transcriptCommand.input)) {
      const loaded = await loadGlobalConfigCatalog(process.env);
      const keys = await unlockStorage(
        {
          ...loaded.active.config,
          storage: { recording: "on", ...loaded.active.config.storage, encryption: "required" },
        },
        io,
      );
      process.exitCode = await runTranscriptCommand(
        options.transcriptCommand,
        createChatStorage({ encryption: "required", ...(keys ? { keys } : {}) }),
      );
      return;
    }
    process.exitCode = await runTranscriptCommand(options.transcriptCommand);
    return;
  }
  if (options.command === "memory" && options.memoryCommand !== undefined) {
    process.exitCode = await runMemoryCommand(options.memoryCommand, {
      stdout,
      stderr,
      env: process.env,
      prompt: readSecret,
    });
    return;
  }
  // One environment from here on: --profile has already won over
  // LOCALHARNESS_PROFILE inside it, so every later reader agrees on the profile.
  const env = cliEnv(options);
  const workspaceRoot = env.LOCALHARNESS_WORKSPACE ?? process.cwd();
  // The whole catalog, not just the selection: /profile can only offer
  // profiles that were validated at startup, so a switch mid-session
  // can never be the moment a config typo is discovered.
  const catalog = await loadGlobalConfigCatalog(env);
  const loaded = catalog.active;
  if (options.lspDoctor) {
    process.exitCode = await runLspDoctor(
      {
        profile: loaded.name,
        lsp: loaded.config.lsp,
        workspaceRoot,
        allowSsh: loaded.config.tools.sshPolicy === "allow",
      },
      { stdout },
    );
    return;
  }
  // Two independent session overrides. Neither is written into the profile,
  // and both are re-applied together wherever `config` is rebuilt — setting
  // one must never revert the other.
  let permissionMode: SessionPermissionMode = "profile";
  let sshMode: SessionSshMode = "profile";
  let config = configForSession(loaded.config, permissionMode, sshMode);
  let profileName = loaded.name;
  const profileConfigs = new Map(
    catalog.profiles.map((profile) => [profile.name, profile.config]),
  );
  const profileChoices: ProfileChoice[] = profileCards(catalog.profiles);
  const workspacePolicy = await loadWorkspacePolicy(workspaceRoot);
  // With storage.encryption: required the key is unlocked before anything is
  // written: from storage.keyEnv, or asked here without echo. No key, no
  // files — never a plain fallback.
  const storageKeys = await unlockStorage(config, { stderr, env, prompt: readSecret });
  // A read-only copy of this session's chats on another device, if asked for.
  // Both halves are needed and neither is a secret on the command line: the URL
  // and the file holding the hub's token. The copy follows the recording, and
  // nothing arriving from the hub can steer this session.
  // The gate is installed whether or not the flags were given: while it is dark
  // the tee forwards nothing, and `/mirror on` can light a session that started
  // with nothing configured, carrying the chat from its first event.
  const mirror = createMirrorGate();
  // What `/mirror` shows and asks. Read once: the environment does not change
  // while the session runs, and the token itself is never read from here.
  // config.yaml's mirror: section sits under the environment, which the
  // --mirror-* flags have already filled: flag > variable > file.
  const fileMirror = loaded.hostSettings?.mirror;
  const mirrorEnv = mirrorEnvWithConfig(env, fileMirror);
  const remoteConfig = remoteConfigFromEnv(mirrorEnv, profileName);
  // What /status says the running copy came from; "/mirror on" once the
  // command starts one.
  let mirrorOrigin = mirrorOriginLabel({
    ...(options.mirrorTo === undefined ? {} : { flag: options.mirrorTo }),
    env,
    ...(fileMirror?.url === undefined ? {} : { configUrl: fileMirror.url }),
  });
  // What a viewer leaves on the hub lands here and waits: it is never sent, never
  // run, and whether it is picked up at all is the owner's call (`/mirror input`).
  const viewerInbox = createMirrorInbox({
    onProblem: (message) => stdout.write(`${statusLine("warning", message, stdout)}\n`),
  });
  let takeViewerText = true;
  const viewerInput: RemoteInputHandle = {
    inbox: viewerInbox,
    acceptsInput: () => takeViewerText,
    setAcceptsInput: (on) => {
      takeViewerText = on;
      // Opening is nudged so the next read is now and the box on the other screen
      // appears with the command; closing needs nothing, because while the offer is
      // off the client asks for nothing at all.
      if (on) mirror.inputsChanged();
    },
  };
  // The notice printed the moment text arrives, without the owner asking. It lands
  // wherever the terminal is: readline does not redraw a half-typed line, so a
  // message that arrives while the owner is typing shows up above it, not inside it.
  const collectViewerText = (items: readonly MirrorIncoming[], chatId: string): void => {
    if (viewerInbox.collect(items, chatId) === 0) return;
    stdout.write(
      `\n${statusLine("info", remoteArrivalText(items.map((item) => item.text), viewerInbox.count), stdout)}`,
    );
  };
  // --no-mirror starts dark whatever the file and the environment say; their
  // hub and token file remain what /mirror on offers.
  const mirrorSettings = options.noMirror ? undefined : await mirrorSettingsFromEnv(mirrorEnv, profileName);
  if (mirrorSettings !== undefined) {
    mirror.enable({
      ...mirrorSettings,
      onInput: collectViewerText,
      acceptsInput: () => viewerInput.acceptsInput(),
    });
    stdout.write(
      `${statusLine("info", `chats mirrored to ${mirror.hubUrl} as ${mirror.hostLabel} · nothing runs from there${mirror.redact ? " · credentials masked" : ""}`, stdout)}\n`,
    );
  }
  // storage.consolidate: each chat is handed to the memory service when its
  // session ends, through the same tee as the mirror; absent, nothing changes.
  const consolidation = await openConsolidation({
    config,
    workspaceRoot,
    profile: profileName,
    env,
    locked: config.storage?.encryption === "required" && storageKeys === undefined,
    storage: () => storage,
  });
  // Whether chats reach the disk: --record/--no-record (LOCALHARNESS_RECORDING)
  // over the profile's storage.recording, tightened by the workspace policy.
  const storage = createChatStorage({
    ...(config.storage ? { encryption: config.storage.encryption } : {}),
    ...(storageKeys ? { keys: storageKeys } : {}),
    mirror: mirror.factory,
    ...(consolidation.consolidator ? { consolidate: consolidation.consolidator.factory } : {}),
    recording: resolveRecording({
      ...(config.storage ? { storage: config.storage } : {}),
      env,
      ...(workspacePolicy ? { workspacePolicy } : {}),
    }),
  });
  // The prompt marks recording only once it is a choice: with no storage
  // section and no override the prompt stays exactly as it always was.
  const showRecording = (): boolean =>
    storage.recording.source !== "default" || !writer.recording;
  // Before any tool reads a file: a previous run killed mid-patch may have left
  // the workspace half published, and reading it in that state would show the
  // model a file set that never existed as a whole.
  const recoveryExecuted = await announceRecovery(workspaceRoot);
  // The env override pins the endpoint of the profile the session STARTED on.
  // It is dropped on an explicit switch: asking for another profile is asking
  // for that profile's endpoint.
  let apiBase = env.LOCALHARNESS_API_BASE ?? config.model.apiBase;
  let client = new LlamaCppClient({
    apiBase,
    apiKey: modelApiKey(config.model, env),
    model: config.model.model,
  });
  // Subscribe before the asynchronous startup probes: piped input may arrive
  // immediately and must be queued until the first prompt is ready.
  const lineInput = new QueuedLineInput(stdin, stdout);
  let verbose = env.LOCALHARNESS_VERBOSE === "1";
  const activity = new ActivityIndicator(stdout);
  const startupNotes: string[] = [];
  let startupReady = false;

  // The declared window holds from the start, and through a probe that fails.
  let contextSize = contextWindow(config.model.contextSize);
  // False is the safe pre-probe default: an image sent to a text-only
  // server fails the whole turn with HTTP 500. A profile that declares
  // model.supportsImages overrides it, and keeps it even if the probe throws.
  let supportsImages = imageSupport(config.model.supportsImages);
  // What the probe and the generations observed about the endpoint, kept for
  // /diagnostics only: nothing here changes how a turn runs.
  let endpointReachable: boolean | undefined;
  let modelCompatible: boolean | undefined;
  let providerFailure: ProviderFailureObservation | undefined;
  let reportedModel: string | undefined = config.model.model;
  // Ready, unreachable, a different model, or none listed: the startup check
  // of `model.requireListedModel` and the model line of the banner.
  let readiness: ModelReadiness | undefined;
  // Probing is per-endpoint, so a profile switch runs it again: context size
  // and vision belong to the server now answering, not to the session.
  const probeActiveModel = async (announce = false): Promise<void> => {
    supportsImages = imageSupport(config.model.supportsImages);
    contextSize = contextWindow(config.model.contextSize);
    modelCompatible = undefined;
    readiness = undefined;
    try {
      const probe = await probeRuntime(client);
      endpointReachable = true;
      readiness = modelReadiness(config.model, { ids: probe.ids });
      // Absent ids prove nothing either way; only a catalog that listed
      // something without the configured id is an incompatibility.
      if (config.model.model && probe.ids.length > 0) {
        modelCompatible = probe.ids.includes(config.model.model);
      }
      supportsImages = imageSupport(
        config.model.supportsImages,
        probe.supportsImages,
      );
      contextSize = contextWindow(config.model.contextSize, probe.contextSize);
      reportedModel = config.model.model ?? probe.label ?? probe.ids[0];
      if (announce) {
        const context = contextSize ? ` · ctx ${contextSize}` : "";
        stdout.write(statusLine("ok", `${reportedModel ?? "model"} online${context}`, stdout));
      }
      // Only for a profile that requires its model: llama-server ignores the
      // name and lists a .gguf path, so elsewhere a mismatch is ordinary.
      if (readiness.state !== "ready" && config.model.requireListedModel === true) {
        if (announce) {
          stdout.write(statusLine(readiness.stop ? "error" : "warning", `model · ${readiness.message}`, stdout));
        } else {
          startupNotes.push(`model: ${compactTerminalText(readiness.message)}`);
        }
      }
    } catch (error) {
      endpointReachable = false;
      readiness = modelReadiness(config.model, { error });
      // The profile's hint (where to start the server) replaces the bare error.
      const said = config.model.unreachableHint ? readiness.message : String(error);
      if (announce) {
        stdout.write(statusLine("error", `model unreachable · ${said}`, stdout));
      } else {
        startupNotes.push(`provider: ${compactTerminalText(said)}`);
      }
    }
  };
  await probeActiveModel();
  // `model.requireListedModel`: a server that answers with another model, or
  // lists none, is not the one this profile was written for. Stop before the
  // first prompt rather than refuse it later. An endpoint that does not answer
  // is reported and left to the per-turn check, which runs before anything is
  // sent: the server may be started from the panel while the chat is open.
  if (readiness?.stop && readiness.state !== "unreachable") {
    stdout.write(
      statusLine("error", `${readiness.message} · the profile requires it (model.requireListedModel); session stopped`, stdout),
    );
    lineInput.close();
    process.exitCode = 1;
    return;
  }
  // Prune BEFORE this session's file exists, so the new chat can never be the
  // one deleted to make room. Validated configs carry a privacy-safe default.
  if (config.transcripts) {
    const pruned = await Promise.all([
      pruneTranscripts(config.transcripts.maxTotalBytes),
      pruneRunEvents(config.transcripts.maxTotalBytes),
    ]);
    const deletedFiles = pruned.reduce((total, item) => total + item.deletedFiles, 0);
    const freedBytes = pruned.reduce((total, item) => total + item.freedBytes, 0);
    if (deletedFiles > 0) {
      startupNotes.push(
        `${deletedFiles} old history files removed · ${megabytes(freedBytes)} freed`,
      );
    }
  }
  // MCP servers are session-scoped: launched before the orchestrator exists,
  // closed after the readline loop ends. One dead server degrades into a
  // visible warning and missing tools, never into a broken chat. Mid-session
  // crashes are supervised: the banner narrates death and restart honestly.
  const lifecycleBanner =
    (channel: string) =>
    (event: { server: string; kind: string; detail: string }) => {
      const message = `${channel.toUpperCase()} ${event.server} ${event.kind.replace("_", " ")} · ${event.detail}`;
      if (!startupReady) {
        startupNotes.push(message);
        return;
      }
      activity.stop();
      stdout.write(`\n${statusLine(event.kind === "restarted" ? "ok" : "warning", message, stdout)}`);
    };
  const mcpRuntime = await connectMcpServers(config.mcp, {
    cwd: workspaceRoot,
    allowSsh: config.tools.sshPolicy === "allow",
    onServerEvent: lifecycleBanner("mcp"),
    // Tool progress prints between stream chunks: tools execute between
    // generations, so these lines never interleave with model text.
    onToolProgress: (event) => {
      activity.stop();
      const ratio =
        event.total === undefined
          ? `${event.progress}`
          : `${event.progress}/${event.total}`;
      const note = event.message ? ` — ${event.message}` : "";
      stdout.write(statusLine("info", `${event.server}/${event.tool} ${ratio}${note}`, stdout));
    },
  });
  if (verbose) startupNotes.push(...mcpRuntime.summaries.map((line) => `MCP: ${line}`));

  // Stdio language servers give the CLI the same eight LSP tools the
  // extension gets from VS Code providers, over the same LspBridge contract.
  const lspRuntime = await connectLspServers(config.lsp, workspaceRoot, {
    allowSsh: config.tools.sshPolicy === "allow",
    onServerEvent: lifecycleBanner("lsp"),
  });
  if (verbose) startupNotes.push(...lspRuntime.summaries.map((line) => `LSP: ${line}`));

  // Workspace conventions ride at the tail of the system prompt with an
  // explicit provenance marker; a missing or empty LOCALHARNESS.md changes
  // nothing.
  const instructions = await loadProjectInstructions(workspaceRoot);
  if (instructions) startupNotes.push(
    `LOCALHARNESS.md · ${instructions.text.length} characters${instructions.truncated ? " · truncated" : ""}`,
  );

  // Memory across sessions follows the profile: opened here, reopened on a
  // switch to a profile with another store, closed on exit.
  const hostMemory = new HostMemory();
  let memory = await hostMemory.open(config, workspaceRoot, env, memoryOpenOptions(storage, storageKeys));
  if (memory.problem) startupNotes.push(memory.problem);
  else if (memory.memory) startupNotes.push(`memory · ${memory.memory.semantic ? "semantic + full-text" : "full-text"} search`);

  // The shared work history: the startup block (history.inject) and the
  // entries a sleeping service left in the queue. Neither is ever fatal.
  let historyBlock: string | undefined;
  if (config.history) {
    startupNotes.push(
      `history · ${config.history.share ? "entries shared" : "entries kept in this transcript only (history.share: false)"}`,
    );
    const injected = await historyPromptBlock({
      config,
      workspaceRoot,
      ...(contextSize ? { contextSize } : {}),
      env,
    });
    if (injected.block) {
      historyBlock = injected.block;
      startupNotes.push(`history · ${injected.count} recent entries of ${injected.category} in the prompt`);
    } else if (injected.problem) {
      startupNotes.push(`history · ${injected.problem}`);
    }
    void drainHistoryQueue(config, env).catch(() => undefined);
  }
  startupNotes.push(...consolidation.notes);
  // Chats an earlier session could not hand over leave now, in the background.
  void consolidation.consolidator?.drain().catch(() => undefined);

  const activeProfileIdentity = (): ChatProfileIdentity => ({
    profile: profileName,
    ...(config.model.model ? { model: config.model.model } : {}),
    location: endpointLocation(apiBase),
  });
  const chats = new ChatController(
    workspaceRoot,
    (event) => {
      if (event.type !== "generation_metrics" || verbose) activity.stop();
      renderEvent(event, stdout, {
        verbose,
        artifactLocation: (artifact) => artifactLocation(config, artifact),
      });
    },
    activeProfileIdentity(),
    storage,
  );
  let writer = chats.writer;
  let transcript = chats.transcript;
  // One history recorder per chat: a new or reopened chat gets its own.
  let historyRecorder: HistoryRecorder | undefined;
  const currentHistory = (): HistoryRecorder | undefined => {
    if (!config.history) return undefined;
    if (!historyRecorder || historyRecorder.transcriptPath !== writer.filePath) {
      historyRecorder = new HistoryRecorder({
        config,
        workspaceRoot,
        profile: profileName,
        transcriptPath: writer.filePath,
        append: (event) => transcript.append(event),
        recording: () => writer.recording,
        env,
      });
    }
    return historyRecorder;
  };
  const recordingLine = (): string =>
    `${writer.recording ? "on" : writer.undecided ? "ask" : "off"} · ${storage.recording.source}` +
    (storage.recording.allowed ? "" : " · forbidden here");
  // The status card mentions the mirror only while it is lit: a session that
  // copies nothing shows the card it always showed.
  const mirrorBanner = (): { mirror: string } | Record<string, never> =>
    mirror.enabled
      ? {
          mirror: `→ ${shortHub(mirror.hubUrl)} as ${mirror.hostLabel}${mirror.redact ? " · credentials masked" : ""}${
            mirrorOrigin === undefined ? "" : ` · from ${mirrorOrigin}`
          }`,
        }
      : {};
  const stored = await transcriptUsage();
  const configOrigin =
    loaded.source === "file" ? loaded.path : "built-in defaults";
  const policyDetail = workspacePolicy
    ? `${workspacePolicy.path} · ${workspacePolicy.ruleCount} ${workspacePolicy.ruleCount === 1 ? "rule" : "rules"}`
    : "no workspace policy";
  renderSessionBanner(
    {
      workspace: basename(workspaceRoot) || workspaceRoot,
      profile: loaded.name,
      location: endpointLocation(apiBase),
      ...(reportedModel ? { model: reportedModel } : {}),
      ...(contextSize ? { contextSize } : {}),
      access: permissionsSummary(config),
      chats: stored.files,
      storage: megabytes(stored.totalBytes),
      ...(showRecording() ? { recording: recordingLine() } : {}),
      ...mirrorBanner(),
      connected: endpointReachable === true,
      unavailableServices: mcpRuntime.failures.length + lspRuntime.failures.length,
      details: [
        workspaceRoot,
        `endpoint ${apiBase}`,
        `config ${configOrigin}`,
        `policy ${policyDetail}`,
        `transcript ${writer.recording ? writer.filePath : "(not recorded)"}`,
        ...startupNotes,
      ],
    },
    stdout,
    { verbose },
  );
  if (loaded.source === "defaults") {
    // Written whole, not through statusLine: its 120-column cut would drop the
    // part that says what to do.
    stdout.write(`  ${paint("!", "yellow", stdout)} ${missingConfigText(loaded.path, apiBase)}\n`);
  }
  startupReady = true;
  // Background processes are session-scoped: closeAll() on every exit path
  // reuses the kill-tree discipline so no dev server outlives the chat.
  // The ticker makes a watched run visible to the human at the same time the
  // model is watching it: the same discipline as MCP progress — transient,
  // throttled by the manager, and never the source of truth for the outcome.
  const processManager = new BackgroundProcessManager({
    onOutput: (event) => {
      activity.stop();
      if (verbose) {
        stdout.write(`  ${paint("Process", "blue", stdout)} ${event.id} ${event.stream}  ${event.text}\n`);
      } else {
        stdout.write(statusLine("info", `${event.id} ${event.stream} · ${event.text}`, stdout));
      }
    },
  });
  // The chat's browser (browser: section): matched to the profile at every
  // rebuild, closed with the chat like the background processes.
  let browserManager: BrowserSessionManager | undefined;
  /**
   * Everything the active profile owns, in one place, so switching model is
   * rebuilding this and nothing else. The transcript, the writer, the MCP and
   * LSP servers and the background processes are session-scoped and survive:
   * they are not what the user asked to change.
   */
  /**
   * @param initialHistory the conversation to replay into the new
   * orchestrator. Profile switching needs it: the orchestrator keeps the
   * history inside itself, so rebuilding it without replaying would restart
   * the new model from zero — exactly what a switch must not do.
   * @param initialPlan the last persisted plan, when a chat is reopened from
   * disk: without it, /resume would restart without the plan the chat had.
   */
  const buildOrchestrator = (
    initialHistory?: ReturnType<typeof historyFromEvents>,
    initialPlan?: PlanSnapshot,
  ): TurnOrchestrator => {
    // Stream text to the terminal while assembling the assistant turn. The
    // trailing newline is owned here rather than by the shared generator: only
    // this host writes model text straight to a tty, and it must close the line
    // on the error path too.
    let printedAny = false;
    let reasoningPanel = new ModelReasoningPanel(stdout);
    const streamGeneration = createGenerateFn(client, config, {
      getContextSize: () => contextSize,
      // The transport's own account of a failed generation, which is what
      // /diagnostics reports: a 401 and a dead endpoint are different bugs.
      onProviderError: (error) => {
        const observed = observeProviderFailure(error);
        if (!observed) return;
        providerFailure = observed;
        if (observed.endpointReachable !== undefined) {
          endpointReachable = observed.endpointReachable;
        }
      },
      onStreamEvent: (event) => {
        if (event.type === "reasoning_delta") {
          activity.stop();
          reasoningPanel.write(event.text);
          return;
        }
        if (event.type !== "text_delta") return;
        if (!printedAny) {
          activity.stop();
          reasoningPanel.close();
          stdout.write(`\n${paint("LocalHarness AI ›", "cyan", stdout)}\n`);
        }
        stdout.write(event.text);
        printedAny = true;
      },
    });
    const generate: GenerateFn = async (messages, tools, signal) => {
      reasoningPanel = new ModelReasoningPanel(stdout);
      activity.start();
      try {
        return await streamGeneration(messages, tools, signal);
      } finally {
        activity.stop();
        reasoningPanel.close();
        if (printedAny) stdout.write("\n");
        printedAny = false;
      }
    };
    browserManager = browserManagerFor(browserManager, workspaceRoot, config);
    // LOCALHARNESS.md and the memory index, composed again at every
    // handoff or compaction so what changed in the session reaches it.
    const promptOptions = sessionPromptOptions({
      config,
      browserTools: browserManager !== undefined,
      context: { workspaceRoot, terminalShell: resolveShell(config.tools.shell).label },
      ...(instructions ? { instructions } : {}),
      loadInstructions: () => loadProjectInstructions(workspaceRoot),
      ...(memory.memory ? { memory: memory.memory } : {}),
      recording: () => writer.recording,
      ...(historyBlock ? { historyBlock } : {}),
      ...(config.history
        ? {
            onSummary: async (summary: string) => {
              const outcome = await currentHistory()?.onSummary(summary);
              if (outcome?.detail && outcome.delivery !== "local") {
                stdout.write(statusLine(outcome.delivery === "sent" ? "ok" : "warning", `history · ${outcome.delivery} · ${outcome.detail}`, stdout));
              }
            },
          }
        : {}),
    });
    const primaryTools = composeHostTools({
      workspaceRoot,
      config,
      processManager,
      ...(browserManager ? { browserManager } : {}),
      // MCP adapters are the CLI's alone: it is the host that runs the
      // servers, so nothing shared can build them.
      hostTools: mcpRuntime.adapters,
      ...(lspRuntime.bridge ? { lspBridge: lspRuntime.bridge } : {}),
      // The CLI has no Accept/Undo review: one host commit per verified
      // mutation on localharness/auto is the safe state behind `/undo`.
      autoCommitVerifiedMutations: true,
      ...(memory.memory ? { memory: memory.memory } : {}),
      recording: () => writer.recording,
      // The private consultant's preview: the exact bytes, printed in full,
      // approved only by typing "send". No session mode skips it.
      consult: {
        profile: profileName,
        auditCodec: () => storage.codec("audit"),
        approve: async (preview) => {
          activity.stop();
          stdout.write(`\n${statusLine("warning", "external consultation · preview of the exact request", stdout)}`);
          stdout.write(`${formatConsultPreview(preview)}\n`);
          const answer = await lineInput.read(
            `${paint("Confirm ›", "yellow", stdout)} send these ${preview.bytes} bytes (SHA-256 ${preview.sha256.slice(0, 16)}…) to Anthropic? type "send" to approve: `,
          );
          return { approved: answer?.trim().toLowerCase() === "send", surface: "cli" };
        },
      },
    });
    const tools = primaryTools;
    return new TurnOrchestrator({
      generate,
      tools,
      transcript,
      ...promptOptions,
      ...(initialHistory ? { initialHistory } : {}),
      ...(initialPlan ? { initialPlan } : {}),
      ...profileOrchestratorOptions(config, () => contextSize),
      ...(lspRuntime.bridge
        ? {
            selfCorrection: new LspSelfCorrection(
              (file) => readErrorDiagnostics(lspRuntime.bridge!, file),
              config.agent.selfCorrection,
            ),
          }
        : {}),
      policy: withWorkspacePolicy(policyFromConfig(config.tools, { workspaceRoot, homeDir: homedir() }), workspacePolicy),
      confirm: async (request) => {
        activity.stop();
        const answer = await lineInput.read(
          `${paint("Confirm ›", "yellow", stdout)} run ${request.name} ${compactTerminalText(JSON.stringify(request.arguments), 80)}? [y/N] `,
        );
        return answer?.trim().toLowerCase() === "y";
      },
      // Supplying this is what lets a blocking warning hold the turn open: the
      // host can now ask a detector whether its finding is still true instead of
      // taking the model's word for it.
      recheckWarnings: workspaceWarningRecheck(workspaceRoot),
      acknowledgeWarning: async (warning) => {
        activity.stop();
        stdout.write(`\n${statusLine("warning", warning.message, stdout)}`);
        const answer = await lineInput.read(
          `${paint("Confirm ›", "yellow", stdout)} keep the change anyway? [y/N] `,
        );
        return answer?.trim().toLowerCase() === "y"
          ? "accepted at the CLI prompt by the user"
          : undefined;
      },
    });
  };
  let orchestrator = buildOrchestrator();

  /**
   * Move work to another profile. The conversation stays: the next message
   * reaches the new endpoint with the whole history behind it.
   *
   * Nothing is retired before the new endpoint is known to be usable: a remote
   * profile whose key variable is unset fails here, with the old session still
   * running.
   */
  const switchProfile = async (name: string): Promise<void> => {
    const profileConfig = profileConfigs.get(name);
    if (!profileConfig) return;
    // Session modes are choices made for one profile: the next one starts
    // from what it says, so a `/permissions allow` or `/ssh allow` granted
    // to a local model never travels to another profile.
    const nextConfig = configForSession(profileConfig, "profile", "profile");
    let nextClient: LlamaCppClient;
    try {
      nextClient = new LlamaCppClient({
        apiBase: nextConfig.model.apiBase,
        apiKey: modelApiKey(nextConfig.model, env),
        model: nextConfig.model.model,
      });
    } catch (error) {
      stdout.write(statusLine("error", `profile "${name}" unavailable · ${String(error)}`, stdout));
      return;
    }
    const decision = decideProfileSwitch({
      env,
      currentApiBase: apiBase,
      current: config,
      next: nextConfig,
    });
    for (const note of decision.notes) {
      stdout.write(statusLine("info", note, stdout));
    }
    /*
     * The conversation STAYS. A switch used to open a new chat
     * and send the destination model a bundle of host-built pointers, never
     * the history: that mechanism was born to carry work past the wall of a
     * full context, where the conversation by definition does not fit, and it
     * had been reused here, where there is no wall.
     *
     * Changing model mid-work means continuing THIS work elsewhere, which is
     * exactly what a user does by hand when copying the chat from one model to
     * another. Now a switch changes the endpoint and nothing else: the next
     * message goes out with the whole history behind it.
     */
    const hadSessionModes = permissionMode !== "profile" || sshMode !== "profile";
    permissionMode = "profile";
    sshMode = "profile";
    config = nextConfig;
    profileName = name;
    if (hadSessionModes) {
      stdout.write(statusLine("info", "session permissions back to the profile", stdout));
    }
    client = nextClient;
    apiBase = nextConfig.model.apiBase;
    memory = await hostMemory.open(config, workspaceRoot, env, memoryOpenOptions(storage, storageKeys));
    if (memory.problem) stdout.write(statusLine("warning", memory.problem, stdout));
    // Replayed with the NEXT profile's projection, because that profile is the
    // one about to send the history: a switch that changed the observation
    // budgets already invalidates the cached prefix, and rebuilding with the
    // old policy would only hide which bytes the new provider receives.
    orchestrator = buildOrchestrator(
      historyFromEvents(chats.allEvents(), config.agent.observationProjection),
    );
    chats.appendProfile(activeProfileIdentity());
    await writer.flush();
    stdout.write(statusLine("ok", `profile "${name}" · ${endpointLocation(apiBase)}`, stdout));
    await probeActiveModel(true);
  };

  /**
   * List this workspace's stored chats, most recently touched first, marking
   * the one this session is writing. The id is the only token `/resume`
   * accepts back — the same basename gate the extension resolves through.
   */
  const listStoredChats = async (query?: string): Promise<void> => {
    const summaries = await chats.list(query);
    if (summaries.length === 0) {
      stdout.write(
        statusLine(
          "info",
          query ? `no chat matches "${query}"` : "no chat for this workspace",
          stdout,
        ),
      );
      stdout.write("\n");
      return;
    }
    const activePath = writer.filePath;
    const lines = summaries.map((chat) => {
      const marker = chat.filePath === activePath ? "*" : " ";
      return `${marker} ${chat.id} — ${chat.title} (${chat.lastModified})`;
    });
    stdout.write(`${lines.join("\n")}\n\n`);
  };

  /**
   * Reopen a persisted chat. It is the same mechanism as a profile switch —
   * historyFromEvents replaying the conversation into the new orchestrator —
   * with disk as the source instead of the live transcript. The session keeps
   * writing into the reopened file, without reusing seq numbers already used.
   */
  /**
   * Session modes belong to one chat: another chat, new or reopened, starts
   * from the profile again, so an `allow` granted for one task does not stay
   * on for the next one.
   */
  const resetSessionModes = (): void => {
    if (permissionMode === "profile" && sshMode === "profile") return;
    permissionMode = "profile";
    sshMode = "profile";
    const profile = profileConfigs.get(profileName);
    if (profile) config = configForSession(profile, permissionMode, sshMode);
    stdout.write(statusLine("info", "session permissions back to the profile", stdout));
  };

  const resumeChat = async (id: string): Promise<void> => {
    await closeHistory();
    let events: Awaited<ReturnType<typeof chats.reopen>>["events"];
    try {
      ({ events } = await chats.reopen(id, activeProfileIdentity()));
    } catch (error) {
      stdout.write(`[resume] ${error instanceof Error ? error.message : String(error)}\n\n`);
      return;
    }
    if (events.length === 0) {
      stdout.write(`[resume] ${id} has no readable events\n\n`);
      return;
    }
    if (writer !== chats.writer) {
      const lost = unsavedWarning(writer);
      if (lost) stdout.write(statusLine("warning", lost.replace(" will be lost", " were not saved"), stdout));
    }
    writer = chats.writer;
    transcript = chats.transcript;
    resetSessionModes();
    orchestrator = buildOrchestrator(
      historyFromEvents(events, config.agent.observationProjection),
      latestPlanFromEvents(events),
    );
    stdout.write(statusLine("ok", `chat ${id} reopened · ${events.length} events`, stdout));
    if (verbose) stdout.write(statusLine("info", `transcript ${writer.filePath}`, stdout));
    stdout.write("\n");
  };

  /**
   * The chat is ending (exit, /new, /resume): one short generation writes its
   * history entries, which land in its transcript before the file is closed.
   * Bounded: a model that does not answer in 90 s leaves the host's entry.
   */
  const closeHistory = async (): Promise<void> => {
    const recorder = currentHistory();
    if (!recorder || !config.history?.writeOnClose) return;
    if (!chats.allEvents().some((event) => event.type === "user_message")) return;
    if (!writer.recording) return;
    stdout.write(statusLine("info", "history · writing this chat's entries…", stdout));
    activity.start();
    try {
      const generate = createGenerateFn(client, config, { getContextSize: () => contextSize });
      const outcome = await recorder.onClose(chats.allEvents(), generate, AbortSignal.timeout(90_000));
      activity.stop();
      if (outcome.written > 0 && outcome.delivery !== "local") {
        stdout.write(
          statusLine(outcome.delivery === "sent" ? "ok" : "warning", `history · ${outcome.delivery}${outcome.detail ? ` · ${outcome.detail}` : ""}`, stdout),
        );
      }
    } catch (error) {
      activity.stop();
      stdout.write(statusLine("warning", `history · not written: ${error instanceof Error ? error.message : String(error)}`, stdout));
    }
    await writer.flush().catch(() => undefined);
  };

  const startNewChat = async (): Promise<void> => {
    await closeHistory();
    const lost = unsavedWarning(writer);
    if (lost) stdout.write(statusLine("warning", lost.replace(" will be lost", " were not saved"), stdout));
    await chats.startNew(activeProfileIdentity());
    // A new chat starts without the old chat's browser.
    await browserManager?.closeAll();
    writer = chats.writer;
    transcript = chats.transcript;
    resetSessionModes();
    orchestrator = buildOrchestrator();
    lastStopReason = undefined;
    stdout.write(statusLine("ok", "new conversation opened", stdout));
    if (verbose) stdout.write(statusLine("info", `transcript ${writer.filePath}`, stdout));
    stdout.write("\n");
  };

  let lastStopReason: string | undefined;

  const showStatus = async (): Promise<void> => {
    const usage = await transcriptUsage();
    renderSessionBanner(
      {
        workspace: basename(workspaceRoot) || workspaceRoot,
        profile: profileName,
        location: endpointLocation(apiBase),
        ...(reportedModel ? { model: reportedModel } : {}),
        ...(contextSize ? { contextSize } : {}),
        access: `${permissionsSummary(config)} · mode ${permissionModeLabel(permissionMode)}`,
        chats: usage.files,
        storage: megabytes(usage.totalBytes),
        ...(showRecording() ? { recording: recordingLine() } : {}),
        ...mirrorBanner(),
        connected: endpointReachable === true,
        unavailableServices: mcpRuntime.failures.length + lspRuntime.failures.length,
        details: [
          workspaceRoot,
          `transcript ${writer.recording ? writer.filePath : "(not recorded)"}`,
          ...(lastStopReason ? [`last stop ${lastStopReason}`] : []),
        ],
      },
      stdout,
      { verbose },
    );
  };

  /** The memory index the model starts from, or what a search finds. */
  const showMemory = async (query?: string): Promise<void> => {
    if (!memory.memory || !config.memory) {
      stdout.write(
        `${statusLine("info", memory.problem ?? "memory is off for this profile · enable memory: { enabled: true }", stdout)}\n`,
      );
      return;
    }
    if (query === undefined) {
      stdout.write(`\n${memory.memory.promptBlock(config.memory.maxIndexChars)}\n\n`);
      return;
    }
    const result = await memory.memory.search(query, 10);
    if (result.note) stdout.write(statusLine("warning", result.note, stdout));
    if (result.records.length === 0) {
      stdout.write(`${statusLine("info", `no memory matches "${query}"`, stdout)}\n`);
      return;
    }
    const lines = result.records.map(
      (record) =>
        `- [${record.kind}${record.workspace === undefined ? ", global" : ""}] ${record.name} (${record.updatedAt.slice(0, 10)}): ${record.description}`,
    );
    stdout.write(`${lines.join("\n")}\n\n`);
  };

  const showWorkspaceDiff = async (): Promise<void> => {
    const diff = await runGit(workspaceRoot, [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--",
    ]);
    if (diff.exitCode !== 0) {
      stdout.write(statusLine("error", `diff unavailable · ${diff.stderr}`, stdout));
      stdout.write("\n");
      return;
    }
    if (diff.stdout === "") {
      stdout.write(`${statusLine("info", "no tracked Git change", stdout)}\n`);
      return;
    }
    renderDiff(diff.stdout, stdout);
  };

  const undoLastChange = async (): Promise<void> => {
    // An undo writes files: a profile (or session mode) that denies writes
    // denies it too, as the web host's Undo does.
    const denied = undoRefusedByPolicy(config.tools, profileConfigs.get(profileName)?.tools);
    if (denied) {
      stdout.write(`${statusLine("error", `undo refused: ${denied}`, stdout)}\n\n`);
      return;
    }
    const result = await undoLastVerifiedMutation(workspaceRoot);
    const detail = result.status === "restored"
      ? `reverted change ${result.commit.slice(0, 7)} · ${result.paths.join(", ")}`
      : result.reason;
    transcript.append({
      type: "workspace_undo",
      status: result.status,
      ...(result.status === "restored" ? { commit: result.commit } : {}),
      paths: result.status === "restored" ? result.paths : [],
      detail,
    });
    await writer.flush();
    if (result.status === "restored") {
      orchestrator = buildOrchestrator(
        historyFromEvents(chats.allEvents(), config.agent.observationProjection),
        latestPlanFromEvents(chats.allEvents()),
      );
    }
    stdout.write("\n");
  };

  const setSessionPermissions = (mode: SessionPermissionMode): void => {
    permissionMode = mode;
    const profile = profileConfigs.get(profileName);
    if (!profile) return;
    config = configForSession(profile, mode, sshMode);
    orchestrator = buildOrchestrator(
      historyFromEvents(chats.allEvents(), config.agent.observationProjection),
      latestPlanFromEvents(chats.allEvents()),
    );
    stdout.write(
      `${statusLine("ok", `session permissions: ${permissionModeLabel(mode)} · ${permissionsSummary(config)}`, stdout)}\n`,
    );
  };
  const setSshPolicy = (mode: SessionSshMode): void => {
    const profile = profileConfigs.get(profileName);
    if (!profile) return;
    sshMode = mode;
    config = configForSession(profile, permissionMode, sshMode);
    orchestrator = buildOrchestrator(
      historyFromEvents(chats.allEvents(), config.agent.observationProjection),
      latestPlanFromEvents(chats.allEvents()),
    );
    const label = mode === "profile" ? "profile default" : mode === "allow" ? "allow" : "blocked";
    stdout.write(
      `${statusLine("ok", `ssh ${label} · ${permissionsSummary(config)}`, stdout)}\n`,
    );
  };

  /**
   * Print the support report for this session, then offer to save it.
   *
   * The order is the whole point: the redacted text is on screen before any
   * file exists, so what leaves the machine in a bug report is what the user
   * has already read. Nothing is written without an explicit "y".
   */
  const showDiagnostics = async (): Promise<void> => {
    const report = hostDiagnosticReport(
      {
        host: "cli",
        // dist/main.js and src/main.ts both sit one directory below the
        // package manifest, so the version is the running package's either way.
        version: await cliVersion(join(__dirname, "..", "package.json")),
        buildId: await artifactBuildId(),
      },
      cliDiagnosticState({
        profile: profileName,
        config,
        apiBase,
        ...(endpointReachable === undefined ? {} : { endpointReachable }),
        ...(modelCompatible === undefined ? {} : { modelCompatible }),
        ...(providerFailure?.httpStatus === undefined
          ? {}
          : { httpStatus: providerFailure.httpStatus }),
        ...(contextSize === undefined ? {} : { contextSize }),
        supportsImages,
        lspFailures: lspRuntime.failures.map((failure) => failure.server),
        mcpFailures: mcpRuntime.failures.map((failure) => failure.server),
        recoveryExecuted,
        ...(lastStopReason ? { lastStopReason } : {}),
      }),
      env,
    );
    const text = renderDiagnosticReport(report);
    stdout.write(`\n${text}\n\n`);
    const path = defaultDiagnosticReportPath("cli");
    const answer = await lineInput.read(`[diagnostics] save this report to ${path}? [y/N] `);
    if (answer?.trim().toLowerCase() !== "y") {
      stdout.write("[diagnostics] not saved — the report above is the whole artifact\n\n");
      return;
    }
    try {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, `${text}\n`, "utf8");
      stdout.write(`[diagnostics] saved ${path}\n\n`);
    } catch (error) {
      stdout.write(`[diagnostics] could not save: ${String(error)}\n\n`);
    }
  };

  // Ctrl+C during a turn cancels that turn only; at the prompt it exits.
  // The orchestrator honors the signal at host boundaries, so a tool that is
  // already executing finishes and its outcome is still verified.
  let turnController: AbortController | undefined;
  let shuttingDown = false;
  lineInput.onSigint(() => {
    activity.stop();
    if (turnController && !turnController.signal.aborted) {
      stdout.write(`\n${statusLine("warning", "turn cancelled · Ctrl+C at the prompt exits", stdout)}`);
      turnController.abort();
      return;
    }
    // A bare process.exit would orphan the stdio servers on Windows (children
    // survive parent death) and drop buffered transcript writes. Retire both
    // first; a second Ctrl+C skips the grace period.
    if (shuttingDown) process.exit(0);
    shuttingDown = true;
    if (config.mcp || config.lsp) {
      stdout.write(`\n${statusLine("info", "shutting down services…", stdout)}`);
    }
    void Promise.allSettled([
      processManager.closeAll(),
      browserManager?.closeAll(),
      mcpRuntime.close(),
      lspRuntime.close(),
      writer.flush(),
    ]).then(() => {
      lineInput.close();
      process.exit(0);
    });
  });

  while (true) {
    // The prompt says what this session is doing beyond answering: ●/○ whether
    // the chat reaches the disk, → whether a hub is being sent a copy of it.
    const promptMarks = [
      ...(showRecording() ? [writer.recording ? "●" : "○"] : []),
      ...(mirror.enabled ? ["→"] : []),
    ];
    const label = promptMarks.length > 0 ? `You ${promptMarks.join("")} ›` : "You ›";
    const input = await lineInput.read(`${paint(label, "cyan", stdout)} `);
    if (input === undefined) break;
    const line = input.trim();
    if (line === "") continue;

    const command = parseSessionInput(line);
    if (command.kind === "exit") {
      const lost = unsavedWarning(writer);
      if (lost) {
        const answer = await lineInput.read(`${lost} Exit anyway? [y/N] `);
        if (answer?.trim().toLowerCase() !== "y") continue;
      }
      break;
    }
    if (command.kind === "record") {
      const outcome = await applyRecordCommand(command.action, writer, storage);
      stdout.write(`${statusLine(outcome.level === "warning" ? "warning" : "info", outcome.text, stdout)}\n`);
      continue;
    }
    if (command.kind === "remote") {
      const wasMirroring = mirror.enabled;
      const outcome = await applyRemoteCommand(
        {
          action: command.action,
          ...(command.hub === undefined ? {} : { hub: command.hub }),
          ...(command.tokenFile === undefined ? {} : { tokenFile: command.tokenFile }),
          ...(command.clear === undefined ? {} : { clear: command.clear }),
          ...(command.accept === undefined ? {} : { accept: command.accept }),
        },
        {
          gate: mirror,
          configured: remoteConfig,
          // The prompt line is not the chat: a hub URL or a token path asked
          // here is not written to the transcript, so it cannot be copied.
          ask: (question) => lineInput.read(`${paint(question, "yellow", stdout)} `),
          write: (text) => stdout.write(`${text}\n\n`),
          input: viewerInput,
        },
      );
      if (!wasMirroring && mirror.enabled) mirrorOrigin = "/mirror on";
      stdout.write(`${statusLine(outcome.level, outcome.text, stdout)}\n`);
      continue;
    }
    if (command.kind === "help") {
      stdout.write(`${command.topic ? chatCommandHelpText(command.topic) : SESSION_HELP}\n\n`);
      continue;
    }
    if (command.kind === "unknown") {
      stdout.write(
        `${statusLine("warning", `unknown command ${command.command} · /help lists the commands`, stdout)}\n`,
      );
      continue;
    }
    if (command.kind === "list_profiles") {
      stdout.write(`${renderProfileList(profileChoices, profileName)}\n\n`);
      continue;
    }
    if (command.kind === "diagnostics") {
      await showDiagnostics();
      continue;
    }
    if (command.kind === "toggle_verbose") {
      verbose = !verbose;
      stdout.write(
        `${statusLine("ok", `verbose details ${verbose ? "on" : "off"}`, stdout)}\n`,
      );
      continue;
    }
    if (command.kind === "show_status") {
      await showStatus();
      continue;
    }
    if (command.kind === "new_chat") {
      await startNewChat();
      continue;
    }
    if (command.kind === "show_diff") {
      await showWorkspaceDiff();
      continue;
    }
    if (command.kind === "compact") {
      // Ctrl+C cancels it like a turn, and a cancelled compaction changes nothing.
      turnController = new AbortController();
      try {
        const result = await orchestrator.compact(command.focus, turnController.signal);
        stdout.write(
          statusLine(
            result.compacted ? "ok" : "warning",
            result.compacted ? `conversation compacted · ${result.detail}` : `not compacted · ${result.detail}`,
            stdout,
          ),
        );
      } catch (error) {
        stdout.write(statusLine("error", `compaction failed · ${String(error)}`, stdout));
      } finally {
        activity.stop();
        turnController = undefined;
        await writer.flush();
      }
      stdout.write("\n");
      continue;
    }
    if (command.kind === "memory") {
      await showMemory(command.query);
      continue;
    }
    if (command.kind === "undo") {
      await undoLastChange();
      continue;
    }
    if (command.kind === "show_permissions") {
      stdout.write(
        `${statusLine("info", `session permissions: ${permissionModeLabel(permissionMode)} · ${permissionsSummary(config)}`, stdout)}\n`,
      );
      continue;
    }
    if (command.kind === "set_permissions") {
      setSessionPermissions(command.mode);
      continue;
    }
    if (command.kind === "ssh") {
      setSshPolicy(command.mode);
      continue;
    }
    if (command.kind === "switch_profile") {
      const target = resolveNamedTarget(profileChoices, command.name, profileName);
      if (!target.ok) {
        stdout.write(`[profile] ${target.reason}\n\n`);
        continue;
      }
      await switchProfile(target.name);
      stdout.write("\n");
      continue;
    }
    if (command.kind === "list_chats") {
      await listStoredChats(command.query);
      continue;
    }
    if (command.kind === "resume_chat") {
      await resumeChat(command.id);
      continue;
    }
    if (command.text === "") continue;

    // `ask`: the first message of each chat asks whether to record it.
    if (writer.undecided) {
      const answer = await lineInput.read("Record this chat? [y/N] ");
      // The Italian answers of the earlier prompt still count as yes.
      const yes = ["y", "yes", "s", "si", "sì"].includes(answer?.trim().toLowerCase() ?? "");
      if (yes) writer.start();
      else writer.stop();
      stdout.write(statusLine("info", recordingStatus(writer, storage), stdout));
    }

    const composed = await composeUserTurn(command.text, workspaceRoot, {
      supportsImages,
      readMcpResource: (server, uri) => mcpRuntime.readResource(server, uri),
    });
    for (const note of composed.attached) stdout.write(mentionLine(note, true));
    for (const note of composed.skipped) stdout.write(mentionLine(note, false));

    turnController = new AbortController();
    try {
      const result = await orchestrator.runTurn(
        composed.text,
        composed.images.length > 0 ? composed.images : undefined,
        turnController.signal,
      );
      lastStopReason = result.stopReason;
      // Session summary — one line, common formatter, no per-surface divergence.
      renderTurnFooter(formatSessionCost(result.sessionCost.snapshot(), contextSize), stdout);
    } finally {
      activity.stop();
      turnController = undefined;
    }
    stdout.write("\n");
  }
  await closeHistory();
  lineInput.close();
  await Promise.allSettled([
    processManager.closeAll(),
    browserManager?.closeAll(),
    mcpRuntime.close(),
    lspRuntime.close(),
  ]);
  hostMemory.close();
  const lost = unsavedWarning(writer);
  if (lost) stdout.write(statusLine("warning", lost.replace(" will be lost", " were not saved"), stdout));
  try {
    await writer.flush();
  } catch (error) {
    stdout.write(`WARNING: transcript not fully saved: ${String(error)}\n`);
  }
  // After the last flush, so the copy is given the same final events the file
  // got. A hub that is not answering costs one bounded attempt, not a hang.
  await mirror.closeAll();
  // The same for the memory service: one bounded attempt per open chat; what
  // is not acknowledged stays queued for the next session.
  if (consolidation.consolidator) {
    const done = await consolidation.consolidator.closeAll();
    for (const message of consolidation.messages) stdout.write(`${statusLine("info", message, stdout)}\n`);
    if (done.delivered + done.queued > 0) {
      stdout.write(
        `${statusLine(done.queued > 0 ? "warning" : "info", `consolidation · ${done.delivered} delivered, ${done.queued} queued`, stdout)}\n`,
      );
    }
  }
}

/** Executable boundary kept separate so the interactive application is testable. */
export async function startCli(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  try {
    await runCli(argv);
  } catch (error) {
    if (error instanceof CliUsageError) {
      // A wrong invocation is a human error, not a crash: say what is wrong and
      // how to invoke it, then fail loudly enough for a script to notice.
      console.error(`${error.message}\n\n${cliUsage(error.topic)}`);
    } else if (error instanceof ConfigError) {
      console.error(`config error — ${error.message}`);
    } else if (error instanceof MirrorConfigError) {
      // The mirror is an extra the user asked for: say what is missing and
      // stop, rather than start a session that quietly does not mirror.
      console.error(`mirror error — ${error.message}`);
    } else {
      console.error(error);
    }
    process.exitCode = 1;
  }
}
