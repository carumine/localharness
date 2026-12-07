/**
 * Sidebar chat view (WebviewViewProvider). It owns everything that outlives a
 * single chat — config, MCP servers and background processes —
 * and hands ready-made adapters to each ChatSession it creates.
 *
 * Configuration is global: ~/.localharness/config.yaml applies to every folder
 * VS Code opens; there is no per-workspace config file anymore.
 *
 * The session itself, inline edit review and the view's presentation helpers
 * live in ./chat/; chat list/open/new/delete navigation lives in
 * ./chatNavigation.ts behind a narrow host contract.
 */

import { randomBytes } from "node:crypto";
import { basename, isAbsolute, relative } from "node:path";
import * as vscode from "vscode";
import {
  latestChatProfile,
  type HostSettings,
  type LocalHarnessConfig,
  type RemoteConfig,
} from "@localharness/core";
import type { SystemPromptSourceBytes } from "@localharness/protocol";
import { isTranscriptOnlyEvent, outsideTranscriptView, type TranscriptEvent } from "@localharness/protocol";
import { browserManagerFor, HostMemory, memoryOpenOptions, missingConfigText, sessionPromptOptions, type OpenedMemory } from "@localharness/host";
import {
  BackgroundProcessManager,
  type BrowserSessionManager,
  composeCodingSystemPrompt,
  createBrowserTools,
  connectMcpServers,
  createBackgroundProcessTools,
  createWebTools,
  deleteChat,
  endpointLocation,
  createChatStorage,
  describeKeyring,
  deserializeKeys,
  initKeyring,
  keyringExists,
  resolveRecording,
  serializeKeys,
  unlockKeyring,
  type StorageKeys,
  createMirrorGate,
  loadGlobalConfigCatalog,
  loadHostSettings,
  loadProjectInstructions,
  loadWorkspacePolicy,
  mirrorSettingsFromEnv,
  type MirrorGate,
  modelApiKey,
  pruneRunEvents,
  pruneTranscripts,
  resolveChatPath,
  resolveShell,
  type ChatStorage,
  type McpRuntime,
  type WorkspacePolicy,
} from "@localharness/tools-node";
import type { ToolAdapter } from "@localharness/protocol";
import { ChatNavigationController } from "./chatNavigation.js";
import { webviewHtml } from "./webviewHtml.js";
import { ArtifactPanels } from "./artifactPanels.js";
import { parseArtifactAction } from "../chat/artifactView.js";
import type { VsCodeSessionFacts } from "../diagnostics.js";
import { ChatSession, type ResumedChat } from "../chat/session.js";
import { isChatPermissionMode, permissionModeAfterProfileSwitch } from "../chat/permissions.js";
import type { ChatSurface } from "../chat/surface.js";
import { LiveChats } from "../chat/liveChats.js";
import { sanitizeImages, simpleMessageHtml } from "../chat/presentation.js";
import type { SessionHealthReporter } from "../chat/sessionHealth.js";
import { pickMentionPaths } from "./mentionPicker.js";
import { chooseRemoteUrl, type RemoteTarget } from "../remote/remoteUrl.js";
import { RemoteChatController } from "../remote/remoteChat.js";
import { parseRemoteDiffUri } from "../remote/remoteChanges.js";
import { mirrorConfig, mirrorEnv, mirrorOrigin } from "../chat/mirrorSettings.js";
import { createMirrorControl, type MirrorControl } from "../chat/mirrorControl.js";
import { vsCodeMirrorControlUi } from "./mirrorControlUi.js";
import { vsCodeConsultPreviewUi } from "../chat/consultPreviewEditor.js";

/** The setting that turns the view into a client of a remote `localharness-web`. */
export const REMOTE_URL_SETTING = "remote.url";

/**
 * The remote host this window uses, if any: the user setting over `remote.url`
 * of config.yaml (see remoteUrl.ts), with the place it came from.
 */
export function configuredRemote(file?: RemoteConfig): ReturnType<typeof chooseRemoteUrl> {
  return chooseRemoteUrl(
    vscode.workspace.getConfiguration("localharness").get<string>(REMOTE_URL_SETTING),
    file?.url,
  );
}

/**
 * The same, reading config.yaml now: for the commands, which run outside a
 * view. A file that cannot be read counts as naming no host — the view itself
 * reports that error when it loads.
 */
export async function currentRemote(): Promise<ReturnType<typeof chooseRemoteUrl>> {
  const loaded = await loadHostSettings(process.env).catch(() => undefined);
  return configuredRemote(loaded?.settings?.remote);
}

/**
 * Where the shared token of a remote host (`--auth-token-file`) is kept: the
 * system keychain, one entry per origin, so a token is only ever sent to the
 * host it was entered for and never sits in settings.json.
 */
export function remoteTokenKey(origin: string): string {
  return `localharness.remote.token:${origin}`;
}

/** Where the unlocked storage keys are cached in the system keychain. */
const STORAGE_SECRET = "localharness.storageKeys";

/** Resource reader for @mcp:server:uri mentions. */
type ResourceReader = (
  server: string,
  uri: string,
) => Promise<{ text: string; truncated: boolean }>;

interface SessionResources {
  mcpRuntime: McpRuntime | undefined;
  processAdapters: readonly ToolAdapter[];
  webAdapters: readonly ToolAdapter[];
  browserAdapters: readonly ToolAdapter[];
}

export class ChatViewProvider
  implements vscode.WebviewViewProvider, vscode.Disposable
{
  static readonly viewId = "localharness.chatView";
  private session: ChatSurface | undefined;
  /** Every live chat keeps its own orchestrator and may run in background. */
  private readonly liveChats = new LiveChats<ChatSurface, LocalHarnessConfig>();
  private readonly artifactPanels = new ArtifactPanels();
  /** Exact provider-owned adapters captured when each live chat was created. */
  private readonly sessionResources = new WeakMap<ChatSurface, SessionResources>();
  /** Chat list/open/new/delete; sees only the narrow navigation contract. */
  private readonly navigation: ChatNavigationController;
  private webview: vscode.Webview | undefined;
  private workspaceRoot: string | undefined;
  private config: LocalHarnessConfig | undefined;
  private profileName: string | undefined;
  private profileConfigs = new Map<string, LocalHarnessConfig>();
  /** Content-free sizes of the system prompt blocks for each profile. */
  private profilePromptSources = new Map<string, SystemPromptSourceBytes>();
  /** Each profile's own system message, before the workspace blocks are added. */
  private profileBaseMessages = new Map<string, string>();
  private instructions: Awaited<ReturnType<typeof loadProjectInstructions>>;
  /** Memory across sessions of the active profile; reopened on a switch. */
  private readonly hostMemory = new HostMemory();
  private memory: OpenedMemory = {};
  /** Where chats and run contracts are read and written. */
  private storage: ChatStorage = createChatStorage();
  /** The unlocked storage keys, when the profile requires encryption. */
  private storageKeys: StorageKeys | undefined;
  /**
   * The copy of these chats on another device, always present and off unless
   * the settings or the "+" → Remote control switch light it. A gate rather
   * than a client, so the switch works on the chat that is already open.
   */
  private mirrorGate: MirrorGate | undefined;
  /** The switch itself: the questions it asks and the state it reports. */
  private mirrorControl: MirrorControl | undefined;
  /**
   * Where the running copy came from, for `/status`: a setting, the
   * environment, config.yaml, or the switch. Undefined while it is off.
   */
  private mirrorStartedFrom: string | undefined;
  /** The root-level machine settings of config.yaml (`mirror:`, `remote:`). */
  private hostSettings: HostSettings | undefined;
  private profileSwitching = false;
  private workspacePolicy: WorkspacePolicy | undefined;
  private webviewReady = false;
  private webviewReadyTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * MCP server processes live at provider scope: new/reopened chats reuse the
   * same connections, and closing the sidebar does not restart every server.
   * Cached by MCP configuration so profiles can stay live concurrently; every
   * runtime is closed when the extension deactivates.
   */
  private mcpRuntime: McpRuntime | undefined;
  /**
   * In-flight or completed launch backing mcpRuntime. Held as a promise so
   * overlapping view resolves share one runtime instead of leaking a second,
   * and so dispose can retire a launch that is still connecting.
   */
  private readonly mcpLaunches = new Map<string, Promise<McpRuntime | undefined>>();
  /** Background processes live across chats and die with the provider. */
  private processManager: BackgroundProcessManager | undefined;
  private processAdapters: readonly ToolAdapter[] = [];
  /** Empty unless the profile declares a `web:` section. */
  private webAdapters: readonly ToolAdapter[] = [];
  /**
   * The browser (browser: section) lives with the provider like the
   * background processes: shared by the extension's chats, closed when the
   * view shuts down or after browser.idleCloseMs without a call.
   */
  private browserManager: BrowserSessionManager | undefined;
  private browserAdapters: readonly ToolAdapter[] = [];
  private shutdownPromise: Promise<void> | undefined;
  /** The resolved sidebar view, kept so a change of mode can rebuild it in place. */
  private view: vscode.WebviewView | undefined;
  /** Listeners bound to the current view build; released when it is rebuilt. */
  private viewListeners: vscode.Disposable[] = [];
  /** Set in remote mode, where it replaces every local session. */
  private remote: RemoteChatController | undefined;

  /** The extension install root; dist/webview.js is served from under it. */
  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly health: SessionHealthReporter,
    private readonly secrets?: vscode.SecretStorage,
  ) {
    this.navigation = new ChatNavigationController(
      {
        workspaceRoot: () => this.workspaceRoot,
        isReady: () =>
          Boolean(this.webview && this.workspaceRoot && this.config),
        session: () => this.session,
        sessions: () => this.liveChats.entries().map((entry) => entry.session),
        sessionByPath: (filePath) => this.liveChats.find(filePath)?.session,
        profileSwitching: () => this.profileSwitching,
        replaceSession: (resumed) => {
          const session = this.createSession(resumed);
          this.activateSession(session);
          if (this.webviewReady) session.start();
          return session;
        },
        activateSession: (session) => this.activateSession(session as ChatSurface),
        replaySession: (session) => this.replaySession(session as ChatSurface),
        removeSession: (session) => this.removeSession(session as ChatSurface),
        chatActivity: (filePath) => this.liveChats.activity(filePath),
        backgroundActivity: () => this.liveChats.backgroundActivity(),
        post: (outgoing) => this.post(outgoing),
        notifyInfo: (text) => void vscode.window.showInformationMessage(text),
        notifyError: (text) => void vscode.window.showErrorMessage(text),
        adoptChatProfile: (storedEvents) => this.adoptChatProfile(storedEvents),
        postProfileState: () => this.postProfileState(),
        postChatState: () => this.postChatState(),
      },
      {
        resolvePath: resolveChatPath,
        readEvents: (path) => this.storage.readEvents(path),
        list: (workspaceRoot) => this.storage.list(workspaceRoot),
        delete: deleteChat,
      },
    );
  }

  /**
   * Configure the resolved webview first, register inbound messages, then begin
   * asynchronous initialization. This order is part of the bootstrap contract:
   * neither `webview_ready` nor an early status event may be lost.
   */
  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    this.releaseViewListeners();
    this.webviewReady = false;
    this.clearWebviewReadyTimer();
    webviewView.webview.options = {
      enableScripts: true,
      // The renderer bundle is the only local resource the webview loads.
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "dist")],
    };
    void this.initialize(webviewView);
  }

  /**
   * Create a session only for a real workspace folder and validated config.
   * Initialization failures are rendered as inert HTML, which leaves no
   * half-configured orchestrator holding tools or filesystem authority.
   */
  private async initialize(webviewView: vscode.WebviewView): Promise<void> {
    // The machine settings of config.yaml first, and only them: remote mode
    // needs no profile, so a mistake in one must not keep the editor from the
    // host. A mistake in these sections is reported like any config error.
    try {
      this.hostSettings = (await loadHostSettings(process.env)).settings;
    } catch (error) {
      webviewView.webview.html = simpleMessageHtml(String(error));
      void vscode.window.showErrorMessage(`LocalHarness: ${String(error)}`);
      return;
    }
    // Remote mode first: it needs no folder, no profile and no local tool,
    // because the host on the other machine owns all of them.
    const remote = configuredRemote(this.hostSettings?.remote);
    if (remote) {
      if (!remote.result.ok) {
        // Only the setting can be malformed here: config.yaml was validated.
        webviewView.webview.html = simpleMessageHtml(
          `localharness.remote.url is not valid: ${remote.result.error}. Fix it in Settings, or run "LocalHarness: Disconnect from Remote Host".`,
        );
        void vscode.window.showErrorMessage(`LocalHarness: localharness.remote.url — ${remote.result.error}`);
        return;
      }
      await this.initializeRemote(webviewView, remote.result.target);
      return;
    }
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
      webviewView.webview.html = simpleMessageHtml(
        "Open a folder first — LocalHarness tools need a workspace root.",
      );
      return;
    }
    const workspaceRoot = folder.uri.fsPath;

    let config: LocalHarnessConfig;
    let loadedProfiles: Array<{ name: string; config: LocalHarnessConfig }>;
    let workspacePolicy: WorkspacePolicy | undefined;
    let configNotice: string | undefined;
    try {
      // Global config: ~/.localharness/config.yaml, same for every folder.
      const catalog = await loadGlobalConfigCatalog(process.env);
      loadedProfiles = catalog.profiles;
      this.profileName = catalog.active.name;
      config = catalog.active.config;
      if (catalog.active.source === "defaults") {
        configNotice = `${missingConfigText(catalog.active.path, config.model.apiBase)} "LocalHarness: Open Configuration File" creates it.`;
      }
      workspacePolicy = await loadWorkspacePolicy(workspaceRoot);
    } catch (error) {
      webviewView.webview.html = simpleMessageHtml(String(error));
      void vscode.window.showErrorMessage(`LocalHarness: ${String(error)}`);
      return;
    }

    // Workspace conventions (LOCALHARNESS.md) ride at the tail of the system
    // prompt with an explicit provenance marker. Loaded once per view
    // resolution: reopening the sidebar rereads the file.
    const instructions = await loadProjectInstructions(workspaceRoot);
    this.instructions = instructions;
    this.profileConfigs = new Map();
    this.profilePromptSources = new Map();
    this.profileBaseMessages = new Map();
    for (const profile of loadedProfiles) {
      this.profileBaseMessages.set(profile.name, profile.config.systemMessage);
      const systemPrompt = composeCodingSystemPrompt(
        profile.config.systemMessage,
        {
          workspaceRoot,
          terminalShell: resolveShell(profile.config.tools.shell).label,
        },
        instructions,
      );
      this.profileConfigs.set(profile.name, {
        ...profile.config,
        systemMessage: systemPrompt.message,
      });
      this.profilePromptSources.set(profile.name, systemPrompt.sourceBytes);
    }
    config = this.profileConfigs.get(this.profileName)!;

    // Trim the shared store before this session appends its own transcript.
    // Failures are non-fatal — retention is hygiene, never a reason to refuse
    // a chat. Validated configs carry a privacy-safe default.
    if (config.transcripts) {
      void Promise.all([
        pruneTranscripts(config.transcripts.maxTotalBytes),
        pruneRunEvents(config.transcripts.maxTotalBytes),
      ]).catch(() => undefined);
    }

    // Whether chats reach the disk: the profile's storage.recording (or
    // LOCALHARNESS_RECORDING), tightened by the workspace policy.
    this.storageKeys =
      config.storage?.encryption === "required" ? await this.unlockStorageKeys(config) : undefined;
    if (config.storage?.encryption === "required" && !this.storageKeys) {
      void vscode.window.showWarningMessage(
        "LocalHarness: encrypted storage is required and the key is not unlocked — chats will not be written to disk.",
      );
    }
    try {
      // The mirror is installed always and lit only when asked for. A gate that
      // is off costs one boolean per event and holds nothing; what it buys is
      // that "+" → Remote control can start the copy on the chat already open,
      // from its first event, instead of only on the next chat you start.
      const gate = createMirrorGate();
      this.mirrorGate = gate;
      this.mirrorControl = createMirrorControl({
        gate,
        ui: vsCodeMirrorControlUi(),
        configured: () => ({
          ...mirrorConfig(process.env, this.hostSettings?.mirror),
          ...(this.profileName ? { profile: this.profileName } : {}),
        }),
        onState: () => {
          // Lit by anything but the settings, it was the switch; off, it came
          // from nowhere.
          if (!gate.enabled) this.mirrorStartedFrom = undefined;
          else this.mirrorStartedFrom ??= "the + menu switch";
          this.postMirrorState();
        },
        // Text a viewer left goes to the composer as a draft, and nowhere else:
        // not into the chat, not into a tool. The person at this keyboard reads it
        // and decides, which is the whole difference between a draft and a command.
        onViewerText: (texts) => this.postViewerText(texts),
        log: (message) => void vscode.window.setStatusBarMessage(`LocalHarness: ${message}`, 5_000),
      });
      // Settings or environment may already ask for a copy: that is the switch
      // found on when the window opens. A wrong URL or token file is said once
      // and the local chat still opens: the mirror is an extra, not a dependency.
      const wanted = await mirrorSettingsFromEnv(
        mirrorEnv(process.env, this.hostSettings?.mirror),
        this.profileName,
      ).catch(
        (error: unknown) => {
          void vscode.window.showErrorMessage(`LocalHarness mirror: ${String((error as Error).message)}`);
          return undefined;
        },
      );
      // Through the control and not straight into the gate: that is where the
      // mailbox is attached, so a mirror that came from the settings takes viewer
      // text under the same offer and closes with the same menu item.
      if (wanted !== undefined) {
        this.mirrorStartedFrom = mirrorOrigin(process.env, this.hostSettings?.mirror);
        this.mirrorControl?.enableFromSettings(wanted);
      }
      this.storage = createChatStorage({
        ...(config.storage ? { encryption: config.storage.encryption } : {}),
        ...(this.storageKeys ? { keys: this.storageKeys } : {}),
        mirror: gate.factory,
        recording: resolveRecording({
          ...(config.storage ? { storage: config.storage } : {}),
          env: process.env,
          ...(workspacePolicy ? { workspacePolicy } : {}),
        }),
      });
    } catch (error) {
      webviewView.webview.html = simpleMessageHtml(String(error));
      void vscode.window.showErrorMessage(`LocalHarness: ${String(error)}`);
      return;
    }
    await this.configureProfileResources(config, workspaceRoot);

    this.webview = webviewView.webview;
    this.workspaceRoot = workspaceRoot;
    this.config = config;
    this.workspacePolicy = workspacePolicy;
    try {
      this.session = this.createSession();
      this.activateSession(this.session);
    } catch (error) {
      webviewView.webview.html = simpleMessageHtml(String(error));
      void vscode.window.showErrorMessage(`LocalHarness: ${String(error)}`);
      return;
    }

    this.viewListeners.push(
      webviewView.webview.onDidReceiveMessage((message: unknown) =>
        this.handleWebviewMessage(message),
      ),
    );
    // Assign HTML only after the host listener exists; the script sends a
    // ready handshake once its own message listener has been registered.
    webviewView.webview.html = webviewHtml(
      randomBytes(16).toString("base64"),
      workspaceRoot,
      config.tools.fileWritesPolicy,
      webviewView.webview
        .asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "dist", "webview.js"))
        .toString(),
      configNotice,
    );
    this.webviewReadyTimer = setTimeout(() => {
      if (this.webview === webviewView.webview && !this.webviewReady) {
        this.health.rendererTimeout(this.session?.transcriptPath);
      }
    }, 10_000);
    this.viewListeners.push(
      webviewView.onDidDispose(() => {
        this.clearWebviewReadyTimer();
        void this.liveChats.disposeAll();
        this.session = undefined;
        this.webview = undefined;
        this.webviewReady = false;
        this.view = undefined;
      }),
    );
  }

  /**
   * The text of a read-only before/after document of the remote host's
   * changes (scheme REMOTE_DIFF_SCHEME). Without a remote chat there is
   * nothing to fetch it from, and the document says so.
   */
  async remoteDiffContent(uri: vscode.Uri): Promise<string> {
    const parsed = parseRemoteDiffUri(uri);
    if (!parsed) return "[LocalHarness: not a document of a remote change.]\n";
    if (!this.remote) return "[LocalHarness: not connected to a remote host.]\n";
    return this.remote.changeContent(parsed.id, parsed.path, parsed.side);
  }

  /**
   * Remote mode: the same webview, driven by a `localharness-web` host on
   * another machine. No session, MCP server, background process or local
   * tool is created; the controller only relays (see remote/remoteChat.ts).
   */
  private async initializeRemote(webviewView: vscode.WebviewView, target: RemoteTarget): Promise<void> {
    const authToken = await this.secrets?.get(remoteTokenKey(target.origin)).then(
      (value) => value,
      () => undefined,
    );
    // Someone is here only while this window has the focus and the chat is on
    // screen; otherwise the host counts this device as away, and its phone
    // notifications go out even with the editor connected.
    const watched = (): boolean => remoteChatWatched(vscode.window.state, webviewView);
    const controller = new RemoteChatController(target, {
      post: (message) => {
        void Promise.resolve(webviewView.webview.postMessage(message)).then(undefined, () => undefined);
      },
      copyToClipboard: (text) => void vscode.env.clipboard.writeText(text),
      notifyWarning: (text) => void vscode.window.showWarningMessage(text),
      confirmWarning: async (detail) =>
        (await vscode.window.showWarningMessage(
          `LocalHarness (${target.label}): the model did not resolve a warning about its own change.`,
          { modal: true, detail },
          "Keep the change",
        )) !== undefined,
      // The host's private consultation: the same read-only tab and modal as a local one.
      confirmConsult: async (preview) => {
        const ui = vsCodeConsultPreviewUi();
        try {
          await ui.show(preview.id, preview.detail);
          return await ui.ask(
            `LocalHarness (${target.label}): send ${preview.bytes} bytes to Anthropic?`,
            `The full request is open in the editor tab "consultation preview". SHA-256 ${preview.sha256}. Nothing else leaves.`,
          );
        } finally {
          ui.forget?.(preview.id);
        }
      },
      // The host's changes: read-only documents of REMOTE_DIFF_SCHEME, served
      // by remoteDiffContent below, in VS Code's own diff editor.
      openDiff: async (left, right, title) => {
        await vscode.commands.executeCommand("vscode.diff", vscode.Uri.parse(left), vscode.Uri.parse(right), title, {
          preview: true,
        });
      },
      confirmUndo: async (question, detail, action) =>
        (await vscode.window.showWarningMessage(question, { modal: true, detail }, action)) === action,
    }, { ...(authToken ? { authToken } : {}), active: watched() });
    this.remote = controller;
    const reportWatched = (): void => controller.setActive(watched());
    this.viewListeners.push(
      vscode.window.onDidChangeWindowState(reportWatched),
      webviewView.onDidChangeVisibility(reportWatched),
      webviewView.webview.onDidReceiveMessage((message: unknown) => {
        // Artifacts open on this machine: from the host's artifacts server,
        // never through the chat link (see chat/artifactView.ts).
        const artifactAction = parseArtifactAction(message);
        if (artifactAction) {
          void this.artifactPanels.handle(artifactAction, { mode: "remote", label: target.label });
          return;
        }
        controller.handleWebviewMessage(message);
      }),
      webviewView.onDidDispose(() => {
        controller.dispose();
        if (this.remote === controller) this.remote = undefined;
        this.view = undefined;
      }),
    );
    webviewView.webview.html = webviewHtml(
      randomBytes(16).toString("base64"),
      `remote: ${target.label}`,
      "ask",
      webviewView.webview
        .asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "dist", "webview.js"))
        .toString(),
    );
  }

  /** Whether a local chat has a turn in flight; switching mode would stop it. */
  hasRunningLocalTurn(): boolean {
    return this.liveChats.entries().some((entry) => entry.session.busy);
  }

  /** Store (or, empty, remove) the shared token of a remote host in the keychain. */
  async setRemoteToken(origin: string, token: string): Promise<void> {
    if (!this.secrets) throw new Error("the secret store is not available");
    if (token === "") await this.secrets.delete(remoteTokenKey(origin));
    else await this.secrets.store(remoteTokenKey(origin), token);
  }

  /** The remote host the view is connected to right now, if any. */
  get remoteLabel(): string | undefined {
    return this.remote?.label;
  }

  /**
   * Rebuild the view after `localharness.remote.url` changed: local sessions
   * (which fail closed on their pending approvals) or the remote link are
   * retired, and the view is initialized again in the mode now configured.
   */
  async reload(): Promise<void> {
    this.remote?.dispose();
    this.remote = undefined;
    this.clearWebviewReadyTimer();
    await this.liveChats.disposeAll();
    this.session = undefined;
    this.webview = undefined;
    this.webviewReady = false;
    const view = this.view;
    if (view) this.resolveWebviewView(view);
  }

  private releaseViewListeners(): void {
    for (const listener of this.viewListeners.splice(0)) listener.dispose();
  }

  /**
   * Launch configured MCP servers at provider scope. Failures are warnings, not
   * fatal: the chat works, the failed server's tools are simply absent this
   * session. Runtimes are cached per profile configuration so switching model
   * in one chat cannot retire the MCP connections of a background chat.
   */
  private async launchMcpServers(
    config: LocalHarnessConfig,
    workspaceRoot: string,
  ): Promise<McpRuntime | undefined> {
    const mcpConfigKey = this.mcpConfigKey(config);
    if (!config.mcp) {
      this.mcpRuntime = undefined;
      return undefined;
    }
    let launch = this.mcpLaunches.get(mcpConfigKey);
    if (!launch) {
      launch = connectMcpServers(config.mcp, {
        cwd: workspaceRoot,
        clientName: "LocalHarness VS Code",
        allowSsh: config.tools.sshPolicy === "allow",
        onServerEvent: (event) => {
          const text = `LocalHarness: MCP server "${event.server}" ${event.kind.replace("_", " ")} — ${event.detail}`;
          if (event.kind === "restarted") {
            void vscode.window.setStatusBarMessage(text, 5_000);
          } else {
            void vscode.window.showWarningMessage(text);
          }
        },
        // Progress is transient presentation. The authoritative tool result
        // still lands in the owning session's transcript.
        onToolProgress: (event) => {
          // A runtime can be shared by several concurrent chats. Only forward
          // transient progress when one running session owns it unambiguously;
          // the durable tool outcome still reaches every owning transcript.
          const candidates = this.liveChats.entries().filter(
            (entry) =>
              entry.session.busy && this.mcpConfigKey(entry.config) === mcpConfigKey,
          );
          if (candidates.length === 1) {
            candidates[0]!.session.postMcpProgress(event);
          }
        },
      }).then(
        (runtime) => {
          for (const failure of runtime.failures) {
            void vscode.window.showWarningMessage(
              `LocalHarness: MCP server "${failure.server}" is unavailable — ${failure.reason}`,
            );
          }
          return runtime;
        },
        (error) => {
          void vscode.window.showWarningMessage(
            `LocalHarness: MCP startup failed — ${String(error)}`,
          );
          return undefined;
        },
      );
      this.mcpLaunches.set(mcpConfigKey, launch);
    }
    const runtime = await launch;
    this.mcpRuntime = runtime;
    return runtime;
  }

  /** Route one renderer message. Unknown or malformed shapes are ignored. */
  private handleWebviewMessage(message: unknown): void {
    const artifactAction = parseArtifactAction(message);
    if (artifactAction) {
      if (this.config) void this.artifactPanels.handle(artifactAction, { mode: "local", config: this.config });
      return;
    }
    const m = message as {
      type?: string;
      text?: string;
      images?: unknown;
      reviewId?: string;
      decision?: string;
      trigger?: string;
      approvalId?: string;
      mode?: string;
      name?: string;
      id?: string;
      path?: unknown;
      accept?: unknown;
      count?: unknown;
    };
    if (m?.type === "webview_ready") {
      this.webviewReady = true;
      this.clearWebviewReadyTimer();
      this.postProfileState();
      // Whether a copy is already leaving: the badge has to be there from the
      // first frame, not only after someone touches the switch.
      this.postMirrorState();
      // And whatever a viewer left while this view did not exist: it waited in the
      // host, and now it can become a draft.
      this.postPendingViewerText();
      // The starting page or the conversation: the renderer cannot know which
      // until the host says what this chat holds, and it must be told before
      // it draws anything else.
      this.postChatState();
      this.session?.start();
    } else if (
      m?.type === "user_message" &&
      typeof m.text === "string" &&
      !this.profileSwitching
    ) {
      void this.session?.handleUserMessage(m.text, sanitizeImages(m.images));
    } else if (m?.type === "cancel_turn") {
      this.session?.cancelTurn();
    } else if (
      m?.type === "review_decision" &&
      typeof m.reviewId === "string" &&
      (m.decision === "accept" ||
        m.decision === "accept_chat" ||
        m.decision === "undo")
    ) {
      this.session?.handleReviewDecision(m.reviewId, m.decision);
    } else if (
      m?.type === "approval_decision" &&
      typeof m.approvalId === "string" &&
      (m.decision === "deny" ||
        m.decision === "allow_once" ||
        m.decision === "allow_chat")
    ) {
      this.session?.handleApprovalDecision(m.approvalId, m.decision);
    } else if (
      m?.type === "set_permission_mode" &&
      isChatPermissionMode(m.mode)
    ) {
      this.session?.setPermissionMode(m.mode);
    } else if (
      m?.type === "set_ssh_policy" &&
      (m.mode === "allow" || m.mode === "deny" || m.mode === "profile")
    ) {
      this.session?.setSshPolicy(m.mode);
    } else if (m?.type === "select_profile" && typeof m.name === "string") {
      void this.selectProfile(m.name);
    } else if (m?.type === "mirror_toggle") {
      // The switch asks its own questions here in the host: the hub URL and the
      // path of the token file are never typed into the webview, because what is
      // typed into a chat is recorded and then copied.
      void this.mirrorControl?.toggle();
    } else if (m?.type === "mirror_input_toggle") {
      // The mailbox, opened or closed. The webview only asks for it: whether text
      // is wanted is a decision about this machine, and the host holds the answer.
      this.mirrorControl?.setInputAccept(m.accept === true);
    } else if (m?.type === "viewer_text_ack") {
      // The view says the oldest `count` messages are on screen as a draft. Until
      // it does, they are still waiting and still counted.
      const count = Number(m.count);
      if (Number.isSafeInteger(count) && count > 0) this.mirrorControl?.ackViewerText(count);
    } else if (m?.type === "pick_workspace_files") {
      void this.pickWorkspaceFiles();
    } else if (m?.type === "pick_mention") {
      void this.pickMention();
    } else if (m?.type === "view_diff" && typeof m.reviewId === "string") {
      void this.session?.showReviewDiff(
        m.reviewId,
        typeof m.path === "string" ? m.path : undefined,
      );
    } else if (m?.type === "open_verifiable_transcript") {
      void this.openCurrentVerificationRecord();
    } else if (m?.type === "copy_code" && typeof m.text === "string") {
      // Clipboard writes stay host-side; the webview context never needs
      // clipboard permission of its own.
      void vscode.env.clipboard.writeText(m.text);
    } else if (m?.type === "new_chat") {
      void this.navigation.startNewChat();
    } else if (m?.type === "list_chats") {
      void this.navigation.postChatList();
    } else if (m?.type === "open_chat" && typeof m.id === "string") {
      void this.navigation.openChat(m.id);
    } else if (m?.type === "delete_chat" && typeof m.id === "string") {
      void this.navigation.deleteChat(m.id);
    }
  }

  /**
   * Continue under another profile, in the same chat. The conversation follows
   * the switch: it is what the user does by hand when moving work between
   * models.
   */
  private async selectProfile(name: string): Promise<void> {
    if (!this.webview || !this.workspaceRoot || !this.config) return;
    if (this.session?.readOnly) {
      void vscode.window.showInformationMessage(
        "LocalHarness: legacy advisor audit chats are pinned and read-only.",
      );
      this.postProfileState();
      return;
    }
    if (this.profileSwitching || this.navigation.turnInFlight()) {
      this.postProfileState();
      return;
    }
    const nextConfig = this.profileConfigs.get(name);
    if (!nextConfig || name === this.profileName) {
      this.postProfileState();
      return;
    }
    // Fail before retiring a healthy session when the selected remote profile
    // references an environment variable that is not available to VS Code.
    try {
      modelApiKey(nextConfig.model, process.env);
    } catch (error) {
      void vscode.window.showErrorMessage(`LocalHarness: ${String(error)}`);
      this.postProfileState();
      return;
    }

    this.profileSwitching = true;
    try {
      await this.switchProfileKeepingChat(name, nextConfig);
    } catch (error) {
      void vscode.window.showErrorMessage(
        `LocalHarness: could not switch model profile: ${String(error)}`,
      );
    } finally {
      this.profileSwitching = false;
      this.postProfileState();
    }
  }

  /** Quick Pick over the workspace's files for @ mentions ("+" menu). */
  private async pickMention(): Promise<void> {
    const root = this.workspaceRoot;
    if (!root || this.navigation.turnInFlight()) return;
    const paths = await pickMentionPaths(root, {
      findFiles: (exclude, maxResults) =>
        vscode.workspace.findFiles(new vscode.RelativePattern(root, "**/*"), exclude, maxResults),
      showQuickPick: (items, options) => vscode.window.showQuickPick(items, options),
    });
    if (paths.length) this.post({ type: "files_selected", paths });
  }

  /** Native picker for bounded @file mentions; only workspace files return. */
  private async pickWorkspaceFiles(): Promise<void> {
    if (!this.workspaceRoot || this.navigation.turnInFlight()) return;
    const picked = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: true,
      defaultUri: vscode.Uri.file(this.workspaceRoot),
      openLabel: "Attach to LocalHarness",
    });
    if (!picked?.length) return;
    const paths = picked
      .map((uri) => relative(this.workspaceRoot!, uri.fsPath))
      .filter(
        (path) =>
          path !== "" &&
          !isAbsolute(path) &&
          path !== ".." &&
          !path.startsWith(`..\\`) &&
          !path.startsWith("../.."),
      )
      .map((path) => path.replaceAll("\\", "/"));
    if (paths.length) this.post({ type: "files_selected", paths });
  }

  /**
   * Switch profile while keeping the conversation.
   *
   * This used to open a NEW chat and send the destination model
   * a bundle of host-built pointers — never the prose, never the history of
   * calls. That mechanism was born to carry work past the wall of a full
   * context, where the conversation by definition does not fit, and it had
   * been reused here, where there is no wall.
   *
   * Changing model mid-work means continuing THIS work elsewhere: the same
   * thing a user does by hand when copying the chat. The session is recreated
   * on the SAME transcript, with the history replayed from initialHistory, and
   * the next message goes out with everything behind it.
   */
  private async switchProfileKeepingChat(
    nextProfileName: string,
    nextConfig: LocalHarnessConfig,
  ): Promise<void> {
    if (!this.webview || !this.workspaceRoot || !this.config) return;
    const previous = this.session;
    const transcriptPath = previous?.transcriptPath;
    if (!previous || !transcriptPath) return;
    const previousConfig = this.config;
    const previousProfileName = this.profileName;
    const previousPermission = previous.currentPermissionMode;
    await previous.flush();
    // A chat that is not (or not fully) on disk travels from memory, with how
    // much of it the file holds, so the new session keeps the file a prefix.
    const live = previous.chatEvents?.();
    const fromMemory = live !== undefined && live.written < live.events.length;
    const events = fromMemory ? [...live.events] : await this.storage.readEvents(transcriptPath);
    const workspaceRoot = this.workspaceRoot;

    try {
      await this.configureProfileResources(nextConfig, workspaceRoot);
      this.config = nextConfig;
      this.profileName = nextProfileName;
    } catch (error) {
      this.config = previousConfig;
      this.profileName = previousProfileName;
      await this.configureProfileResources(previousConfig, workspaceRoot).catch(
        () => undefined,
      );
      throw error;
    }

    let nextSession: ChatSurface;
    try {
      // Same file, same events: it is the same chat, served by another
      // endpoint. No chat_reset, because there is nothing to reset.
      nextSession = this.createSession({
        filePath: transcriptPath,
        events,
        ...(fromMemory ? { written: live.written, recording: live.recording } : {}),
        // Another endpoint: the history goes without reasoning, as before.
        cause: "profile_switch",
      });
      // Never relaxed by a switch: see permissionModeAfterProfileSwitch.
      const carried = permissionModeAfterProfileSwitch(previousPermission, nextConfig.tools);
      nextSession.setPermissionMode(carried.mode);
      if (carried.dropped) {
        void vscode.window.showInformationMessage(
          `LocalHarness: profile "${nextProfileName}" asks before commands and edits, so ` +
            '"Allow" was not carried over: the chat is on "Ask". Select "Allow" again to keep approving in this chat.',
        );
      }
    } catch (error) {
      this.config = previousConfig;
      this.profileName = previousProfileName;
      await this.configureProfileResources(previousConfig, workspaceRoot).catch(
        () => undefined,
      );
      throw error;
    }
    await previous.dispose();
    this.activateSession(nextSession);
    if (this.webviewReady) nextSession.start();
  }

  /**
   * Build a session over the current workspace, config and provider-owned
   * adapters. Every call site (first resolve, new chat, reopen, delete) needs
   * exactly this wiring, so it exists once.
   */
  private createSession(resume?: ResumedChat): ChatSurface {
    const config = this.config!;
    const profileName = this.profileName ?? "unknown";
    const resources: SessionResources = {
      mcpRuntime: this.mcpRuntime,
      processAdapters: this.processAdapters,
      webAdapters: this.webAdapters,
      browserAdapters: this.browserAdapters,
    };
    let session: ChatSurface | undefined;
    session = new ChatSession(
      (message) => session ? this.postSessionMessage(session, message) : true,
      this.workspaceRoot!,
      config,
      profileName,
      this.workspacePolicy,
      this.sessionPrompt(config, profileName),
      resume,
      this.extraAdapters(resources),
      this.resourceReader(resources.mcpRuntime),
      this.health,
      this.storage,
      () => this.mirrorStatusText(),
    );
    this.sessionResources.set(session, resources);
    this.liveChats.register(
      session,
      { profileName, config },
      (resume?.events ?? [])
        .filter((event) => !isTranscriptOnlyEvent(event))
        .map((event) => ({ type: "event", event: outsideTranscriptView(event) })),
    );
    return session;
  }

  /**
   * The system prompt of a new chat: the profile's message, LOCALHARNESS.md
   * and the memory index, composable again at every compaction.
   */
  private sessionPrompt(config: LocalHarnessConfig, profileName: string) {
    const workspaceRoot = this.workspaceRoot!;
    const memory = this.memory.memory;
    return {
      ...sessionPromptOptions({
        config: {
          ...config,
          systemMessage: this.profileBaseMessages.get(profileName) ?? config.systemMessage,
        },
        context: { workspaceRoot, terminalShell: resolveShell(config.tools.shell).label },
        ...(this.instructions ? { instructions: this.instructions } : {}),
        loadInstructions: () => loadProjectInstructions(workspaceRoot),
        ...(memory ? { memory } : {}),
        browserTools: this.browserAdapters.length > 0,
      }),
      ...(memory ? { memory } : {}),
    };
  }

  /** Select which live session owns the sidebar without touching the others. */
  private activateSession(session: ChatSurface): void {
    const entry = this.liveChats.find(session.transcriptPath ?? "");
    if (!entry || entry.session !== session) return;
    this.liveChats.activate(session);
    this.session = session;
    this.config = entry.config;
    this.profileName = entry.profileName;
    const resources = this.sessionResources.get(session);
    if (resources) {
      this.mcpRuntime = resources.mcpRuntime;
      this.processAdapters = resources.processAdapters;
      this.webAdapters = resources.webAdapters;
      this.browserAdapters = resources.browserAdapters;
    }
    this.postBackgroundActivity();
  }

  /** Replay a live chat's cached UI, including an unfinished streamed turn. */
  private replaySession(session: ChatSurface): void {
    for (const message of this.liveChats.activate(session)) this.post(message);
    this.postBackgroundActivity();
  }

  private async removeSession(session: ChatSurface): Promise<void> {
    await session.dispose();
    this.liveChats.remove(session);
    if (this.session === session) this.session = undefined;
    this.postBackgroundActivity();
  }

  /** Cache every session message, forwarding only the chat currently shown. */
  private postSessionMessage(session: ChatSurface, message: unknown): boolean {
    const recorded = this.liveChats.record(session, message);
    if (recorded.deliver) this.post(message);
    if (recorded.deliver) this.updateRecordingStatusBar(message);
    if (recorded.completedInBackground) {
      void vscode.window.setStatusBarMessage(
        `LocalHarness: background chat ${basename(session.transcriptPath ?? "chat")} finished`,
        5_000,
      );
    }
    if (recorded.activityChanged) this.postBackgroundActivity();
    return true;
  }

  /**
   * The storage key for `storage.encryption: required`: from the keychain
   * cache, else the passphrase (storage.keyEnv, or a password box), else —
   * on a device with no key yet — a new key whose recovery form is shown once.
   * Undefined when the user declines: the store then writes nothing.
   */
  private async unlockStorageKeys(config: LocalHarnessConfig): Promise<StorageKeys | undefined> {
    const cached = await this.secrets?.get(STORAGE_SECRET).then(
      (value) => value,
      () => undefined,
    );
    if (cached) {
      try {
        const keys = deserializeKeys(cached);
        // A key rotated or imported elsewhere is not in the cache: ask again.
        const keyring = await describeKeyring();
        if (!keyring || keys.byKid.has(keyring.active)) return keys;
      } catch {
        // A damaged cache entry is replaced below.
      }
    }
    const askPassphrase = (prompt: string) =>
      Promise.resolve(
        vscode.window.showInputBox({ password: true, prompt, ignoreFocusOut: true }),
      ).then((value) => value ?? undefined);
    if (!(await keyringExists())) {
      const choice = await vscode.window.showWarningMessage(
        "LocalHarness: this profile requires encrypted storage and this device has no storage key yet.",
        "Create key",
        "Not now",
      );
      if (choice !== "Create key") return undefined;
      const passphrase = await askPassphrase("New LocalHarness storage passphrase (at least 8 characters)");
      if (!passphrase) return undefined;
      if ((await askPassphrase("Repeat the passphrase")) !== passphrase) {
        void vscode.window.showErrorMessage("LocalHarness: the two passphrases differ; no key was created.");
        return undefined;
      }
      try {
        const created = await initKeyring(passphrase);
        await this.secrets?.store(STORAGE_SECRET, serializeKeys(created.keys));
        const copy = await vscode.window.showWarningMessage(
          `LocalHarness recovery key, shown only now — keep it in your password manager: ${created.recoveryKey}`,
          { modal: true },
          "Copy to clipboard",
        );
        if (copy) await vscode.env.clipboard.writeText(created.recoveryKey);
        return created.keys;
      } catch (error) {
        void vscode.window.showErrorMessage(`LocalHarness: ${String(error)}`);
        return undefined;
      }
    }
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const keys = await unlockKeyring({
          env: process.env,
          ...(config.storage?.keyEnv ? { keyEnv: config.storage.keyEnv } : {}),
          prompt: () => askPassphrase("LocalHarness storage passphrase"),
        });
        if (keys) await this.secrets?.store(STORAGE_SECRET, serializeKeys(keys));
        return keys;
      } catch (error) {
        void vscode.window.showErrorMessage(`LocalHarness: ${error instanceof Error ? error.message : String(error)}`);
        if (!/wrong passphrase/u.test(String(error))) return undefined;
      }
    }
    return undefined;
  }

  /** Status bar entry for the visible chat's recording, shown once recording is a choice. */
  private recordingItem: vscode.StatusBarItem | undefined;

  private updateRecordingStatusBar(message: unknown): void {
    const state = message as { type?: unknown; visible?: unknown; recording?: unknown; text?: unknown };
    if (state?.type !== "recording_state") return;
    if (state.visible !== true) {
      this.recordingItem?.hide();
      return;
    }
    this.recordingItem ??= vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
    this.recordingItem.text = state.recording === true ? "$(record) LocalHarness" : "$(circle-outline) LocalHarness";
    this.recordingItem.tooltip = typeof state.text === "string" ? state.text : undefined;
    this.recordingItem.show();
  }

  private postBackgroundActivity(): void {
    this.post({
      type: "background_activity",
      ...this.liveChats.backgroundActivity(),
    });
  }

  /**
   * Everything the support report needs from this window, or undefined when no
   * chat exists yet — a report about a session that never started would
   * describe the extension, not the user's problem.
   */
  diagnosticFacts(recoveryExecuted: boolean): VsCodeSessionFacts | undefined {
    if (!this.session || !this.config) return undefined;
    return {
      profile: this.profileName ?? "unknown",
      config: this.config,
      apiBase: this.config.model.apiBase,
      mcpFailures: (this.mcpRuntime?.failures ?? []).map(
        (failure) => failure.server,
      ),
      recoveryExecuted,
      ...this.session.diagnosticObservations(),
    };
  }

  /**
   * Adopt the profile a reopened chat was written with, before navigation
   * recreates the session over its events. Returns false — after reporting to
   * the user — when the chat cannot be opened under its stored profile.
   */
  private async adoptChatProfile(
    events: readonly TranscriptEvent[],
  ): Promise<boolean> {
    const storedProfile = latestChatProfile(events)?.profile;
    if (!storedProfile || storedProfile === this.profileName) return true;
    const storedConfig = this.profileConfigs.get(storedProfile);
    if (!storedConfig) {
      void vscode.window.showErrorMessage(
        `LocalHarness: chat profile "${storedProfile}" is no longer configured.`,
      );
      return false;
    }
    try {
      modelApiKey(storedConfig.model, process.env);
      await this.configureProfileResources(storedConfig, this.workspaceRoot!);
    } catch (error) {
      // Resource switching may already have closed the previous MCP set;
      // restore the still-live chat's adapters before returning.
      await this.configureProfileResources(
        this.config!,
        this.workspaceRoot!,
      ).catch(() => undefined);
      void vscode.window.showErrorMessage(
        `LocalHarness: could not restore chat profile "${storedProfile}": ${String(error)}`,
      );
      return false;
    }
    this.config = storedConfig;
    this.profileName = storedProfile;
    return true;
  }

  private post(message: unknown): void {
    const webview = this.webview;
    if (!webview) return;
    void Promise.resolve(webview.postMessage(message)).then(
      (delivered) => {
        if (!delivered) {
          this.health.deliveryFailure(
            "postMessage returned false",
            this.session?.transcriptPath,
          );
        }
      },
      (error: unknown) =>
        this.health.deliveryFailure(error, this.session?.transcriptPath),
    );
  }

  /** Open the authoritative JSONL even when the renderer itself is unavailable. */
  async openCurrentTranscript(): Promise<void> {
    if (this.remote) {
      void vscode.window.showInformationMessage(
        `LocalHarness: in remote mode the transcript is on ${this.remote.label}, under ~/.localharness/.`,
      );
      return;
    }
    const path = this.session?.transcriptPath;
    if (!path) {
      void vscode.window.showInformationMessage(
        "LocalHarness: no chat transcript is open yet.",
      );
      return;
    }
    await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(path));
  }

  /** Open the latest RunEventV1 record that the CLI validator can check. */
  private async openCurrentVerificationRecord(): Promise<void> {
    const runPath = this.session?.runEventPath;
    if (runPath) {
      await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(runPath));
      return;
    }
    void vscode.window.showInformationMessage(
      "LocalHarness: no RunEventV1 record is available yet. Send a message first; use Open Current Transcript for the chat journal.",
    );
  }

  private clearWebviewReadyTimer(): void {
    if (this.webviewReadyTimer === undefined) return;
    clearTimeout(this.webviewReadyTimer);
    this.webviewReadyTimer = undefined;
  }

  /**
   * Tell the renderer whether the chat on screen holds anything. A chat with
   * nothing in it is presented as the view's starting page — pick a chat that
   * exists, or write the message that creates this one — rather than as an
   * empty conversation that reads like a lost one.
   */
  private postChatState(): void {
    this.post({ type: "chat_state", untouched: this.session?.untouched ?? true });
  }

  /** Send display-only profile metadata; API keys never enter the webview. */
  private postProfileState(): void {
    this.post({
      type: "profile_state",
      active: this.profileName,
      profiles: [...this.profileConfigs].map(([name, config]) => ({
        name,
        model: config.model.model,
        location: endpointLocation(config.model.apiBase),
      })),
    });
  }

  /**
   * The command palette's way to the same switch the "+" menu's Remote control
   * item is: one handler, two doors. The switch needs the view, because that is
   * where the chats and the storage live.
   */
  async toggleRemoteControl(): Promise<void> {
    const control = this.mirrorControl;
    if (control === undefined) {
      void vscode.window.showInformationMessage(
        "LocalHarness: open the LocalHarness chat view first — the mirror belongs to the chats it runs.",
      );
      return;
    }
    await control.toggle();
  }

  /**
   * Tell the renderer where a copy of these chats is going, or that none is.
   * The report is the gate's own: origin, machine label, whether credentials are
   * masked, how many chats it covers. Never the token, never the token's path —
   * the webview has no use for either and everything in it is drawn from text.
   */
  /** The Mirror row of `/status`: off, or where the copy goes and where that came from. */
  private mirrorStatusText(): string {
    const gate = this.mirrorGate;
    if (!gate?.enabled) return "off";
    return `${gate.hubUrl} as ${gate.hostLabel}${gate.redact ? " · credentials masked" : ""}${
      this.mirrorStartedFrom === undefined ? "" : ` · from ${this.mirrorStartedFrom}`
    }`;
  }

  private postMirrorState(): void {
    const report = this.mirrorControl?.report();
    if (report === undefined) return;
    this.post({ type: "mirror_state", ...report });
  }

  /**
   * Hand text a viewer left to the composer, as a draft and nothing more.
   *
   * The words travel as text, never as a message the host would send: the composer
   * is where a person reads them, and Send is where a person decides. A webview
   * that is not open simply does not receive them, and they stay in the host's
   * inbox for the next one — the hub has already forgotten them, so this is the
   * only copy on this machine.
   */
  private postViewerText(texts: readonly string[]): void {
    if (texts.length === 0) return;
    this.post({ type: "viewer_text", texts });
  }

  /** What arrived while no view was listening, offered again to the one that just opened. */
  private postPendingViewerText(): void {
    this.postViewerText((this.mirrorControl?.pendingViewerText() ?? []).map((item) => item.text));
  }

  /** Apply every profile-owned adapter while retaining provider-owned state. */
  private async configureProfileResources(
    config: LocalHarnessConfig,
    workspaceRoot: string,
  ): Promise<void> {
    await this.launchMcpServers(config, workspaceRoot);
    this.memory = await this.hostMemory.open(
      config,
      workspaceRoot,
      process.env,
      memoryOpenOptions(this.storage, this.storageKeys),
    );
    if (this.memory.problem) void vscode.window.showWarningMessage(`LocalHarness: ${this.memory.problem}`);
    // Web tools own no process or connection, so rebuilding is sufficient.
    this.webAdapters = createWebTools(config.web);
    this.browserManager = browserManagerFor(this.browserManager, workspaceRoot, config);
    this.browserAdapters = this.browserManager ? createBrowserTools(this.browserManager) : [];
    if (config.tools.backgroundProcesses) {
      if (!this.processManager) {
        this.processManager = new BackgroundProcessManager({
          // Process ids are provider-global and output is presentation-only.
          // With multiple chats there is no safe owner correlation, so never
          // paint one chat's ticker over another chat's active tool chip.
          onOutput: (event) => {
            const entries = this.liveChats.entries();
            if (entries.length === 1) entries[0]!.session.postProcessOutput(event);
          },
        });
      }
      this.processAdapters = createBackgroundProcessTools(
        workspaceRoot,
        resolveShell(config.tools.shell),
        this.processManager,
        {
          allowSsh: config.tools.sshPolicy === "allow",
          maxAwaitMs: config.tools.commandTimeouts.maxMs,
        },
      );
    } else {
      // Existing background chats retain their adapters and manager. Only the
      // newly created session omits background-process tools.
      this.processAdapters = [];
    }
  }

  /** Provider-owned adapters survive new/open/delete chat operations. */
  private extraAdapters(resources: SessionResources): readonly ToolAdapter[] {
    return [
      ...(resources.mcpRuntime?.adapters ?? []),
      ...resources.processAdapters,
      ...resources.webAdapters,
      ...resources.browserAdapters,
    ];
  }

  /**
   * Resource reader for @mcp mentions, pinned to this session's runtime so a
   * later profile switch in another chat cannot redirect resource reads.
   */
  private resourceReader(runtime: McpRuntime | undefined): ResourceReader | undefined {
    return runtime
      ? (server, uri) => runtime.readResource(server, uri)
      : undefined;
  }

  private mcpConfigKey(config: LocalHarnessConfig): string {
    return JSON.stringify({
      mcp: config.mcp ?? null,
      sshPolicy: config.tools.sshPolicy,
    });
  }

  /**
   * Extension-deactivation hook (registered in context.subscriptions): the
   * MCP server processes are the only provider-scoped resources that VS Code
   * does not tear down with the webview.
   */
  dispose(): void {
    void this.shutdown();
  }

  /** Idempotent, awaitable teardown used by the extension deactivation hook. */
  shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shutdownPromise = this.shutdownResources();
    return this.shutdownPromise;
  }

  private async shutdownResources(): Promise<void> {
    this.clearWebviewReadyTimer();
    this.artifactPanels.dispose();
    // Give the copy the events queued up to here. Bounded per client, so a hub
    // that is not answering delays the teardown by one attempt, not forever.
    const mirrorGate = this.mirrorGate;
    this.mirrorGate = undefined;
    this.mirrorControl = undefined;
    await mirrorGate?.closeAll();
    this.remote?.dispose();
    this.remote = undefined;
    this.releaseViewListeners();
    this.hostMemory.close();
    this.session = undefined;
    // Close through every launch handle so runtimes still connecting for a
    // foreground or background profile are retired too, not leaked.
    const launches = [...this.mcpLaunches.values()];
    this.mcpLaunches.clear();
    this.mcpRuntime = undefined;
    const mcpClose = Promise.allSettled(
      launches.map((launch) => launch.then((runtime) => runtime?.close())),
    );
    // Kill surviving background process trees; on Windows children outlive
    // a dead extension host, so this must be an explicit taskkill sweep.
    const processClose = this.processManager?.closeAll();
    this.processManager = undefined;
    this.processAdapters = [];
    const browserClose = this.browserManager?.closeAll();
    this.browserManager = undefined;
    this.browserAdapters = [];
    await Promise.allSettled([this.liveChats.disposeAll(), mcpClose, processClose, browserClose]);
  }
}

/**
 * Whether the remote chat counts as watched: the editor window has the focus
 * and the chat view is visible. Both fields are read defensively, so an editor
 * that does not report them keeps the old behaviour (watched while connected).
 */
export function remoteChatWatched(
  windowState: { focused?: boolean } | undefined,
  view: { visible?: boolean } | undefined,
): boolean {
  return windowState?.focused !== false && view?.visible !== false;
}
