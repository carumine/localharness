/**
 * The VS Code host, driven through the message channel the renderer uses.
 *
 * The Extension Host itself is not available under vitest, so the `vscode`
 * module resolves to the extension's own stub (see vitest.config.mjs). Nothing
 * else is substituted: this adapter calls the extension's real `activate()`,
 * resolves a webview through the provider activation registered — barriers
 * included, which is why crash recovery is exercised here at all — and then
 * speaks exactly the messages `src/webview/main.ts` posts: `user_message`,
 * `cancel_turn`, `review_decision`, `select_profile`. The
 * provider, the session, the orchestrator, the tools and the transcript are
 * the shipped ones.
 *
 * The consent difference is deliberate and declared: under
 * `fileWritesPolicy: ask` this host admits a reviewed file tool and collects
 * consent afterwards, against the diff it actually produced. The scenario's
 * postcondition is unchanged — a refusal must leave no change on disk.
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHostContract } from "./contract.mjs";

const EXTENSION_ROOT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "apps",
  "vscode-extension",
);

export const VSCODE = {
  name: "vscode",
  /** Consent is collected after execution, against the produced diff. */
  consentStyle: "post-execution-review",
  supports: new Set([
    "send",
    "stop",
    "consent",
    "profile",
    "recovery",
    "startupRecovery",
    "diagnostics",
  ]),

  /**
   * @param {import("../harness/environment.mjs").ScenarioEnvironment} environment
   * @param {{ profile?: string }} [options]
   */
  async start(environment, options = {}) {
    const previous = swapEnv(environment.env, options.profile);
    const vscodeStub = await import("../../../apps/vscode-extension/src/test/vscodeStub.js");
    const { activate, deactivate } = await import(
      "../../../apps/vscode-extension/src/extension.js"
    );

    vscodeStub.resetMock();
    vscodeStub.resetWindowStub();
    vscodeStub.resetDebugStub();
    vscodeStub.resetCommandRegistry();
    vscodeStub.debugMock.workspaceFolders = [
      { uri: vscodeStub.Uri.file(environment.workspace), name: "workspace", index: 0 },
    ];

    /** Everything the host posted to the renderer, in order. */
    const posted = [];
    const listeners = new Set();
    const receive = (message) => listeners.forEach((listener) => listener(message));
    let consentDecision = "allow";
    let turnsDone = 0;
    let answeredReviews = 0;
    let answeredApprovals = 0;

    const webview = {
      options: {},
      html: "",
      cspSource: "vscode-resource:",
      asWebviewUri: (uri) => ({ toString: () => `vscode-resource:${uri.fsPath}` }),
      // An event, as in the editor: every listener gets every message.
      onDidReceiveMessage(listener) {
        listeners.add(listener);
        return { dispose: () => listeners.delete(listener) };
      },
      postMessage(message) {
        posted.push(message);
        if (message?.type === "turn_done") turnsDone += 1;
        // Consent, answered the moment it is asked — the renderer's buttons
        // are the only difference between this and a person clicking.
        if (message?.type === "review_requested") {
          answeredReviews += 1;
          queueMicrotask(() =>
            receive?.({
              type: "review_decision",
              reviewId: message.reviewId,
              decision: consentDecision === "allow" ? "accept" : "undo",
            }),
          );
        }
        if (message?.type === "approval_requested") {
          answeredApprovals += 1;
          queueMicrotask(() =>
            receive?.({
              type: "approval_decision",
              approvalId: message.approvalId,
              decision: consentDecision === "allow" ? "allow_once" : "deny",
            }),
          );
        }
        return Promise.resolve(true);
      },
    };

    const view = {
      webview,
      visible: true,
      onDidDispose(listener) {
        view.disposeListener = listener;
        return { dispose() {} };
      },
      onDidChangeVisibility() {
        return { dispose() {} };
      },
    };

    // The editor's side of activation: subscriptions it will dispose, the
    // install root the webview bundle is served from, and nothing else this
    // extension asks for.
    const context = {
      subscriptions: [],
      extensionUri: vscodeStub.Uri.file(EXTENSION_ROOT),
      extensionPath: EXTENSION_ROOT,
      // The editor hands the extension its own manifest; commands that report
      // the running version read it from here and not from the source tree.
      extension: { packageJSON: { version: "0.12.0" } },
      globalState: memento(),
      workspaceState: memento(),
      environmentVariableCollection: { replace() {}, append() {}, prepend() {}, clear() {} },
    };
    activate(context);
    const registered = vscodeStub.windowMock.webviewProviders.get("localharness.chatView");
    if (!registered) throw new Error("activation registered no chat view provider");
    registered.resolveWebviewView(view);

    // initialize() is asynchronous: the renderer handshake may only be sent
    // once the host has registered its listener, which is the same ordering
    // rule the extension documents for the real bootstrap. Waiting for it is
    // also what proves the recovery barrier let the view through.
    // The page is loaded last, so its HTML is the sign that the host listens.
    await waitFor("the VS Code host to load its page", () => webview.html !== "");
    receive({ type: "webview_ready" });
    await waitFor(
      "the VS Code host to publish its profile state",
      () => posted.some((message) => message?.type === "profile_state"),
    );

    return createHostContract({
      name: "vscode",
      environment,
      uiEvents: posted,
      setConsent(decision) {
        consentDecision = decision;
      },
      async submit(text) {
        turnsDone = 0;
        receive({ type: "user_message", text });
      },
      isIdle: () => turnsDone > 0,
      async stop() {
        receive({ type: "cancel_turn" });
      },
      async diagnostics() {
        // The editor command, run through the registry activation contributed
        // to — the same path the command palette takes. The dialog is left
        // unanswered by the stub's default, so nothing is saved.
        await vscodeStub.commands.executeCommand("localharness.supportReport");
        const channel = vscodeStub.windowMock.outputChannels.find(
          (item) => item.name === "LocalHarness Support",
        );
        if (!channel) throw new Error("the extension opened no support output channel");
        const text = channel.lines.join("\n");
        const cause = /^Cause: (\S+)$/m.exec(text)?.[1];
        const errors = /^Errors: (.*)$/m.exec(text)?.[1];
        return { cause, errorCodes: errors ? errors.split(", ") : [], text };
      },
      async switchProfile(name) {
        receive({ type: "select_profile", name });
        await waitFor(
          `the VS Code host to activate profile ${name}`,
          () =>
            posted
              .filter((message) => message?.type === "profile_state")
              .at(-1)?.active === name,
        );
      },
      async close() {
        view.disposeListener?.();
        // What the editor does at shutdown: dispose every subscription
        // activation handed it, then deactivate.
        for (const subscription of context.subscriptions) subscription?.dispose?.();
        deactivate();
        VSCODE.lastPosted = posted;
        VSCODE.lastConsent = { reviews: answeredReviews, approvals: answeredApprovals };
        restoreEnv(previous);
      },
    });
  },
};

/** The editor's key/value store, only as much of it as activation touches. */
function memento() {
  const values = new Map();
  return {
    get: (key, fallback) => (values.has(key) ? values.get(key) : fallback),
    update: (key, value) => {
      values.set(key, value);
      return Promise.resolve();
    },
    keys: () => [...values.keys()],
    setKeysForSync: () => {},
  };
}

async function waitFor(description, predicate, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function swapEnv(env, profile) {
  const keys = [
    "HOME",
    "USERPROFILE",
    "LOCALHARNESS_CONFIG",
    "LOCALHARNESS_WORKSPACE",
    "LOCALHARNESS_PROFILE",
    // The scenario.s sentinel credential: an in-process host has to run with
    // it too, or the leak check would only ever cover the CLI child.
    "LOCALHARNESS_API_KEY",
  ];
  const previous = {};
  for (const key of keys) {
    previous[key] = process.env[key];
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  }
  // The extension has no --profile flag: the active profile comes from the
  // environment the editor was started with, or from the document's default.
  if (profile !== undefined) process.env.LOCALHARNESS_PROFILE = profile;
  return previous;
}

function restoreEnv(previous) {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}
