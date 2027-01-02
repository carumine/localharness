/**
 * LocalHarness VS Code extension (M5) — a thin adapter, by design:
 * the extension host provides workspace, consent dialogs and a sidebar
 * webview; every decision about tool success lives in @localharness/core.
 */

import * as vscode from "vscode";
import { TreeSitterAnalyzer } from "@localharness/syntax-tree";
import { describeRecovery, recoverJournals } from "@localharness/tools-node";
import { randomUUID } from "node:crypto";
import { ChatViewProvider, currentRemote, REMOTE_URL_SETTING } from "./view/chatView.js";
import { parseRemoteUrl } from "./remote/remoteUrl.js";
import { REMOTE_DIFF_SCHEME } from "./remote/remoteChanges.js";
import { runWorkspaceRecovery } from "./recoveryBarrier.js";
import { runVsCodeDiagnosticReport } from "./diagnostics.js";
import { SessionHealthReporter } from "./chat/sessionHealth.js";
import { openConfigurationFile } from "./openConfig.js";
import { ChatFullscreenController } from "./view/chatFullscreen.js";

/**
 * KAT-TS-03 measurement hooks, local observability only.
 *
 * `activate()` fires the Tree-sitter warmup fire-and-forget (fail-open,
 * unchanged) and records activation and warmup timestamps on `__kat`. The
 * e2e harness awaits `__katWarmup()` to learn when the warmup settles, then
 * compares `activateEnd` with `warmupEnd`: activation returns first because
 * it never awaits the warmup promise.
 *
 * These hooks are not a product surface: no command, no setting, no
 * documentation contract. They are enabled only for the isolated KAT harness
 * through LOCALHARNESS_KAT=1; normal activation never returns them.
 */
const KAT_ENABLED = process.env.LOCALHARNESS_KAT === "1";
let activeProvider: ChatViewProvider | undefined;
const __kat = {
  /** Run identifier, fresh at every `activate()` call. */
  runId: undefined as string | undefined,
  /** Timestamp (ms) when `activate()` started. */
  activateStart: undefined as number | undefined,
  /** Timestamp (ms) just before `activate()` returned. */
  activateEnd: undefined as number | undefined,
  /** Timestamp (ms) when the warmup call was issued. */
  warmupStart: undefined as number | undefined,
  /** Timestamp (ms) when the warmup promise settled (success or failure). */
  warmupEnd: undefined as number | undefined,
  /** Warmup failure message, when it failed; fail-open still applies. */
  warmupError: undefined as string | undefined,
  /** The warmup promise, fail-open: it never rejects. */
  warmupPromise: undefined as Promise<void> | undefined,
};

/**
 * Measurement hook for the e2e harness. Returns a promise that settles when
 * the background warmup fired by `activate()` settles. It never rejects:
 * warmup is fail-open by design, and a failure is recorded in
 * `__kat.warmupError` instead of breaking activation.
 */
function __katWarmup(): Promise<void> {
  const promise = __kat.warmupPromise;
  if (!promise) {
    throw new Error("__katWarmup() called before activate()");
  }
  return promise;
}

/**
 * Register the sidebar provider and the compatibility focus command.
 * Activation performs no model or workspace work itself: a concrete webview
 * and folder must exist before ChatViewProvider creates a session with
 * side-effect authority — and every such view resolves only after the
 * crash-recovery barrier has settled.
 *
 * The extension activates on onStartupFinished in EVERY workspace, so code
 * intelligence is ready no matter which project is opened: the Tree-sitter
 * runtime and grammars warm up in the background (the shared language cache
 * makes every later session start hot), and LSP tools need no warmup at all —
 * they ride whatever language providers VS Code activates for the workspace.
 */
export function activate(context: vscode.ExtensionContext): {
  __katWarmup: typeof __katWarmup;
  __kat: typeof __kat;
} | undefined {
  if (KAT_ENABLED) {
    __kat.runId = randomUUID();
    __kat.activateStart = Date.now();
    __kat.warmupStart = Date.now();
  }
  const warmup = new TreeSitterAnalyzer().warmup();
  // Fail-open, unchanged: a missing WASM asset surfaces as a proper tool
  // error on first use; it must never break activation. The harness awaits
  // __katWarmup(); activation itself never awaits this promise.
  __kat.warmupPromise = warmup.catch(() => {});
  if (KAT_ENABLED) {
    void warmup.then(
      () => {
        __kat.warmupEnd = Date.now();
      },
      (error: unknown) => {
        __kat.warmupEnd = Date.now();
        __kat.warmupError = error instanceof Error ? error.message : String(error);
      },
    );
  }
  // A previous window killed mid-patch can leave a folder half published.
  // The repair runs behind a barrier and is announced in the open: a repair
  // nobody is told about is indistinguishable from a mystery. A failure is
  // shown as an error, never swallowed, and never deactivates the extension.
  // Whether this window actually repaired something is a fact a bug report
  // needs: "it fixed itself after a restart" and "a publication was finished
  // for you" are different stories.
  let recoveryExecuted = false;
  const recovery = runWorkspaceRecovery(
    (vscode.workspace.workspaceFolders ?? []).map((folder) => ({
      name: folder.name,
      fsPath: folder.uri.fsPath,
    })),
    async (fsPath) => describeRecovery(await recoverJournals(fsPath)),
    {
      info: (message) => {
        recoveryExecuted = true;
        void vscode.window.showInformationMessage(message);
      },
      error: (message) => void vscode.window.showErrorMessage(message),
    },
  );
  const supportOutput = vscode.window.createOutputChannel("LocalHarness Support");
  const sessionOutput = vscode.window.createOutputChannel("LocalHarness Session");
  const health = new SessionHealthReporter(sessionOutput, (message) => {
    void vscode.window.showWarningMessage(message);
  });
  // The storage key, once unlocked, is cached in the system keychain
  // (context.secrets: DPAPI, Keychain, libsecret), never in a file.
  const provider = new ChatViewProvider(context.extensionUri, health, context.secrets);
  const fullscreen = new ChatFullscreenController();
  activeProvider = provider;
  context.subscriptions.push(
    // The provider itself is disposable: it owns the MCP server processes,
    // which must not outlive the extension host.
    provider,
    supportOutput,
    sessionOutput,
    vscode.window.registerWebviewViewProvider(
      ChatViewProvider.viewId,
      {
        // The real provider sits behind the recovery barrier: no webview —
        // and therefore no session with workspace authority — resolves
        // before the repair has finished, however slow it is.
        resolveWebviewView: (view) => {
          void recovery.then(() => {
            // The provider loads the page, so listening just before it still
            // catches the renderer's first message.
            context.subscriptions.push(fullscreen.attach(view));
            return provider.resolveWebviewView(view);
          });
        },
      },
      { webviewOptions: { retainContextWhenHidden: true } },
    ),
    vscode.commands.registerCommand("localharness.toggleFullscreen", () =>
      fullscreen.toggle(),
    ),
    // Open Chat also restores the original sidebar after a file was opened
    // while the phone layout was maximized.
    vscode.commands.registerCommand("localharness.openChat", () =>
      fullscreen.openChat(),
    ),
    vscode.commands.registerCommand("localharness.supportReport", () =>
      recovery.then(() =>
        runVsCodeDiagnosticReport(
          context,
          supportOutput,
          provider.diagnosticFacts(recoveryExecuted),
        ),
      ),
    ),
    vscode.commands.registerCommand("localharness.openTranscript", () =>
      provider.openCurrentTranscript(),
    ),
    vscode.commands.registerCommand("localharness.connectRemote", () =>
      connectRemote(provider),
    ),
    vscode.commands.registerCommand("localharness.disconnectRemote", () =>
      disconnectRemote(provider),
    ),
    vscode.commands.registerCommand("localharness.setRemoteToken", () =>
      setRemoteToken(provider),
    ),
    // ~/.localharness/config.yaml in the editor; a missing file is offered with
    // a minimal profile, and the chat view rereads it once written.
    vscode.commands.registerCommand("localharness.openConfig", () =>
      openConfigurationFile(process.env, () => void recovery.then(() => provider.reload())),
    ),
    // Before/after of the remote host's changes: read-only, fetched from the
    // host when the diff editor opens them (remote/remoteChanges.ts).
    vscode.workspace.registerTextDocumentContentProvider(REMOTE_DIFF_SCHEME, {
      provideTextDocumentContent: (uri) => provider.remoteDiffContent(uri),
    }),
    // The view follows the setting, whichever way it was changed: the two
    // commands above, the Settings editor or settings.json.
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration(`localharness.${REMOTE_URL_SETTING}`)) {
        void recovery.then(() => provider.reload());
      }
    }),
  );
  // A view that has never been opened has no renderer to report a phone.
  // Focus it only in VS Code for Web; desktop activation stays unchanged.
  if (vscode.env.uiKind !== undefined && vscode.env.uiKind === vscode.UIKind.Web) {
    void vscode.commands.executeCommand("localharness.chatView.focus");
  }
  if (KAT_ENABLED) {
    __kat.activateEnd = Date.now();
    return { __katWarmup, __kat };
  }
  return undefined;
}

/**
 * Switching mode retires the local chats, and a running turn with them (its
 * pending approvals fail closed). Ask before doing that to someone mid-turn.
 */
async function confirmModeSwitch(provider: ChatViewProvider, action: string): Promise<boolean> {
  if (!provider.hasRunningLocalTurn()) return true;
  const answer = await vscode.window.showWarningMessage(
    `LocalHarness: a local turn is running. ${action} stops it.`,
    { modal: true },
    action,
  );
  return answer === action;
}

/** "LocalHarness: Connect to Remote Host": ask for the URL, store it, reload. */
async function connectRemote(provider: ChatViewProvider): Promise<void> {
  const settings = vscode.workspace.getConfiguration("localharness");
  const value = await vscode.window.showInputBox({
    title: "LocalHarness: Connect to Remote Host",
    prompt: "URL of a running localharness-web, e.g. https://<machine>.<tailnet>.ts.net through `tailscale serve` (it must be started with a matching --allowed-host)",
    value: settings.get<string>(REMOTE_URL_SETTING) ?? "",
    placeHolder: "http://<host>:<port>",
    ignoreFocusOut: true,
    validateInput: (input) => {
      const parsed = parseRemoteUrl(input);
      if (!parsed) return "Enter the host's URL";
      return parsed.ok ? undefined : parsed.error;
    },
  });
  if (value === undefined) return;
  const parsed = parseRemoteUrl(value);
  if (!parsed?.ok) return;
  if (!(await confirmModeSwitch(provider, "Connect"))) return;
  await settings.update(REMOTE_URL_SETTING, parsed.target.origin, vscode.ConfigurationTarget.Global);
  await vscode.commands.executeCommand("localharness.chatView.focus");
}

/**
 * "LocalHarness: Disconnect from Remote Host": back to the local session.
 *
 * The setting is the only thing this command can take back. A host named by
 * `remote.url` in config.yaml is the user's own file, so the command says
 * where it is instead of rewriting it.
 */
async function disconnectRemote(provider: ChatViewProvider): Promise<void> {
  const settings = vscode.workspace.getConfiguration("localharness");
  const fileHint =
    'it comes from remote.url in ~/.localharness/config.yaml: remove it there ("LocalHarness: Open Configuration File") to run locally';
  if (!settings.get<string>(REMOTE_URL_SETTING)) {
    const remote = await currentRemote();
    void vscode.window.showInformationMessage(
      remote?.source === "config.yaml" && remote.result.ok
        ? `LocalHarness: connected to ${remote.result.target.label} because ${fileHint}.`
        : "LocalHarness: not connected to a remote host.",
    );
    return;
  }
  await settings.update(REMOTE_URL_SETTING, undefined, vscode.ConfigurationTarget.Global);
  const remaining = await currentRemote();
  void vscode.window.showInformationMessage(
    remaining?.result.ok
      ? `LocalHarness: the setting is cleared, but the chat still connects to ${remaining.result.target.label}: ${fileHint}.`
      : `LocalHarness: disconnected${provider.remoteLabel ? ` from ${provider.remoteLabel}` : ""}; the chat runs locally again.`,
  );
}

/**
 * "LocalHarness: Set Remote Host Token": the shared token of a host started
 * with --auth-token-file, kept in the system keychain for that origin only.
 */
async function setRemoteToken(provider: ChatViewProvider): Promise<void> {
  // The host this window uses, whether the setting or config.yaml names it.
  const remote = (await currentRemote())?.result;
  if (!remote?.ok) {
    void vscode.window.showInformationMessage(
      "LocalHarness: connect to a remote host first (LocalHarness: Connect to Remote Host); the token is stored for that host.",
    );
    return;
  }
  const token = await vscode.window.showInputBox({
    title: `LocalHarness: token of ${remote.target.label}`,
    prompt: "The content of the host's --auth-token-file. Stored in the system keychain for this host only. Empty removes it.",
    password: true,
    ignoreFocusOut: true,
    validateInput: (input) =>
      input === "" || /^[\x21-\x7e]{24,}$/u.test(input.trim())
        ? undefined
        : "At least 24 printable characters, without spaces",
  });
  if (token === undefined) return;
  if (token.trim() !== "" && remote.target.origin.startsWith("http://")) {
    const answer = await vscode.window.showWarningMessage(
      `LocalHarness: ${remote.target.label} is reached over plain http. The token is sent unencrypted on every request, also when Tailscale is off and another machine answers at that address.`,
      { modal: true, detail: "Prefer https through `tailscale serve`." },
      "Store anyway",
    );
    if (answer !== "Store anyway") return;
  }
  try {
    await provider.setRemoteToken(remote.target.origin, token.trim());
  } catch (error) {
    void vscode.window.showErrorMessage(`LocalHarness: could not store the token: ${String(error)}`);
    return;
  }
  void vscode.window.showInformationMessage(
    token.trim() === ""
      ? `LocalHarness: token of ${remote.target.label} removed.`
      : `LocalHarness: token of ${remote.target.label} stored in the system keychain.`,
  );
  await provider.reload();
}

/** Close the native session before the Extension Host exits. */
export async function deactivate(): Promise<void> {
  const provider = activeProvider;
  activeProvider = undefined;
  await provider?.shutdown();
}
