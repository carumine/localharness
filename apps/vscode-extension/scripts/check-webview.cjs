/**
 * Webview contract check. The shell lives in src/webview/main.ts while the
 * transcript renderer lives in src/webview/transcriptRenderer.ts; both are
 * bundled by esbuild to dist/webview.js BEFORE this script runs (see the
 * build script order in package.json). Three layers are verified:
 *  1. string tripwires on the renderer SOURCE (meter math, statusArea rule);
 *  2. the generated HTML shell (nonce'd external script, no inline script,
 *     writes policy carried as a data attribute);
 *  3. the BUILT bundle executed against a simulated DOM — bootstrap
 *     handshake, send, Stop and chat controls must behave.
 */

const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

// --- 1. Renderer source tripwires ---------------------------------------
// The renderer is several modules (main, dom, metrics, attachments, and the
// Markdown renderer it shares with the web page, @localharness/markdown), so
// every tripwire below is checked against the WHOLE renderer source: moving a
// rule into another module — or another package — must not silently retire
// its check.
const rendererDir = "src/webview";
const sharedMarkdownDir = "../../packages/markdown/src";
const sourcesIn = (dir) =>
  fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
    .map((name) => path.join(dir, name));
const rendererFiles = sourcesIn(rendererDir);
if (rendererFiles.length === 0) {
  throw new Error("no renderer sources found in src/webview");
}
const sharedMarkdownFiles = sourcesIn(sharedMarkdownDir);
if (sharedMarkdownFiles.length === 0) {
  throw new Error("no shared Markdown renderer sources found in packages/markdown/src");
}
const rendererSource = [...rendererFiles, ...sharedMarkdownFiles]
  .map((file) => fs.readFileSync(file, "utf8"))
  .join("\n");
const mainSource = fs.readFileSync(path.join(rendererDir, "main.ts"), "utf8");
const transcriptRendererSource = fs.readFileSync(
  path.join(rendererDir, "transcriptRenderer.ts"),
  "utf8",
);
if (!transcriptRendererSource.includes("class TranscriptRenderer")) {
  throw new Error("TranscriptRenderer boundary is missing");
}
for (const forbidden of ["const chips", "let streamRaw", "function onEvent"]) {
  if (mainSource.includes(forbidden)) {
    throw new Error(`transcript state remains duplicated in main.ts: ${forbidden}`);
  }
}
for (const required of [
  "onDelta(",
  "onReasoningDelta(",
  "onToolProgress(",
  "onEvent(",
]) {
  if (!transcriptRendererSource.includes(required)) {
    throw new Error(`TranscriptRenderer is missing ${required}`);
  }
}
if (!rendererSource.includes("m.promptTokens / m.contextSize")) {
  throw new Error("context meter is not based on full prompt tokens");
}
if (rendererSource.includes("m.totalTokens / m.contextSize")) {
  throw new Error("context meter still includes generated output tokens");
}
// The status handler rebuilds its own container only: wiping #topbar would
// also remove the chat controls that live next to the status pills.
if (rendererSource.includes("topbar.replaceChildren")) {
  throw new Error("status handler wipes #topbar (would delete the chat buttons)");
}
if (!rendererSource.includes("statusArea.replaceChildren")) {
  throw new Error("status pills are not rendered into their own container");
}
// Markdown rendering must build DOM nodes with textContent only: model
// output styled as HTML would be an injection surface inside the webview.
// Checked against the code with its comments removed: the modules that keep
// the rule explain it in their comments, and a tripwire that fired on the
// explanation would push the explanation out rather than the API.
const printer = ts.createPrinter({ removeComments: true });
const rendererCode = [...rendererFiles, ...sharedMarkdownFiles]
  .map((file) =>
    printer.printFile(
      ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS),
    ),
  )
  .join("\n");
for (const banned of ["innerHTML", "outerHTML", "insertAdjacentHTML"]) {
  if (rendererCode.includes(banned)) {
    throw new Error(`renderer uses ${banned} — model text could become live markup`);
  }
}

// --- 2. HTML shell -------------------------------------------------------
const htmlModuleSource = fs.readFileSync("src/view/webviewHtml.ts", "utf8");
const compiled = ts.transpileModule(htmlModuleSource, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
}).outputText;
const vm = require("node:vm");
const context = { exports: {}, module: { exports: {} } };
context.exports = context.module.exports;
vm.runInNewContext(compiled, context, { filename: "webviewHtml.js" });

const scriptUri = "https://test.vscode-resource/dist/webview.js";
const html = context.exports.webviewHtml(
  "test-nonce",
  "C:\\workspace",
  "ask",
  scriptUri,
);
if (!html.includes(`<script nonce="test-nonce" src="${scriptUri}"></script>`)) {
  throw new Error("HTML shell does not reference the built renderer bundle");
}
const inlineScripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)]
  .filter(([, body]) => body.trim() !== "");
if (inlineScripts.length > 0) {
  // The v0.5.2 incident: JavaScript inside the template string is forbidden.
  throw new Error("HTML shell contains inline script code");
}
if (!html.includes('data-writes-policy="ask"')) {
  throw new Error("HTML shell does not carry the writes policy data attribute");
}
if (!html.includes('data-ai-interaction="true"') ||
    !html.includes("Assistant messages are AI-generated")) {
  throw new Error("HTML shell does not disclose the AI interaction");
}
// The log column and its jump-to-bottom button are what let a reader scroll
// away from a running generation (see the scroll anchoring check below).
if (!html.includes('id="logWrap"') || !html.includes('id="toBottom"')) {
  throw new Error("HTML shell is missing the scrollable log column or its jump button");
}
// The file and image icons moved from the right of the composer into the
// "+" menu on its left.
if (!html.includes('id="plusBtn"') || !html.includes('role="menu"') ||
    html.indexOf('id="plusBtn"') > html.indexOf('id="composerInfo"') ||
    html.indexOf('id="attachBtn"') > html.indexOf('id="composerInfo"')) {
  throw new Error("the + menu is missing or not on the left of the composer");
}
if (!html.includes('id="dropHint"') || !html.includes("Drop images to attach")) {
  throw new Error("HTML shell is missing the image drop target");
}
// Remote control sits in the same menu, below a separator: it is the one item
// that is not about the message, and a reader must find it where they look for
// a switch of this chat rather than in a settings file.
if (!html.includes('id="remoteBtn"') || !html.includes('id="remoteHint"') ||
    !html.includes("menu-sep")) {
  throw new Error("the + menu is missing the remote control item, its hint or its separator");
}
if (html.indexOf('id="remoteBtn"') < html.indexOf('id="pasteBtn"')) {
  throw new Error("the remote control item is not below the items that add something");
}
// The second line of that item is the promise the whole feature rests on, and
// it has to be readable before anything is switched on: what may come back is
// text, and nothing runs on either machine by itself.
if (!/id="remoteHint"[^>]*>[^<]*nothing runs there/u.test(html)) {
  throw new Error("the remote control item does not say that nothing runs on the other device");
}
// The mailbox is a second decision with an item of its own: watching a chat and
// being answered by it are not the same thing to agree to. It starts disabled,
// because with no copy running there is no hub to refuse the text, and its hint
// says so instead of pretending the switch works.
if (!html.includes('id="viewerTextBtn"') || !html.includes('id="viewerTextHint"')) {
  throw new Error("the + menu is missing the viewer text item or its hint");
}
if (!/<button id="viewerTextBtn"[^>]*\sdisabled>/u.test(html)) {
  throw new Error("the viewer text item is enabled before there is a copy to leave text for");
}
if (html.indexOf('id="viewerTextBtn"') < html.indexOf('id="remoteBtn"')) {
  throw new Error("the viewer text item is not below the remote control item");
}
if (!/id="viewerTextHint"[^>]*>[^<]*Mirror this chat first/u.test(html)) {
  throw new Error("the viewer text item does not say it needs the copy switched on first");
}
// The SSH control is the only way to relax the blocked transport from inside
// VS Code, so a shell without it would leave the host-side seam unreachable.
if (!/<div id="remoteBanner"[^>]*\shidden>/u.test(html)) {
  throw new Error("HTML shell must carry the remote banner, hidden until remote mode says otherwise");
}
if (!html.includes('id="sshMode"')) {
  throw new Error("HTML shell is missing the chat-scoped SSH policy control");
}
// The plan control: a top-bar button to the LEFT of Transcript, hidden until
// the model files one, and the dropdown it opens. The position is the point —
// the reader looks for the plan where the other task controls are.
if (!/<button class="topbtn" id="planBtn"[^>]*\shidden>/u.test(html)) {
  throw new Error("the top bar is missing the hidden Plan button");
}
if (html.indexOf('id="planBtn"') > html.indexOf('id="transcriptBtn"')) {
  throw new Error("the Plan button is not to the left of the Transcript button");
}
if (!/<div id="planPanel"[^>]*\shidden>/u.test(html)) {
  throw new Error("the HTML shell is missing the hidden plan dropdown");
}
// The starting page: what the reader sees before there is anything to see,
// with the two ways forward (a chat that exists, or the first message) and the
// recent chats that make the first one a choice and not a guess. The log ships
// hidden because this page owns that space until the host says the chat on
// screen holds something — the opposite default would show an empty log and a
// chat nobody decided to start.
if (!/<div id="welcome">/.test(html)) {
  throw new Error("the HTML shell is missing the starting page");
}
for (const id of ["welcomeNewBtn", "welcomeOpenBtn", "welcomeChats"]) {
  if (!html.includes(`id="${id}"`)) {
    throw new Error(`the starting page is missing ${id}`);
  }
}
if (!html.includes('<div id="logWrap" hidden>')) {
  throw new Error("the log is visible before the host says the chat holds anything");
}
if (html.indexOf('id="welcome"') > html.indexOf('id="chatPanel"')) {
  throw new Error("the starting page is not the pane that precedes the chat list");
}

// --- 3. Built bundle behavior --------------------------------------------
const bundlePath = path.join("dist", "webview.js");
if (!fs.existsSync(bundlePath)) {
  throw new Error(
    "dist/webview.js not found — esbuild must bundle src/webview/main.ts before this check",
  );
}
const bundle = fs.readFileSync(bundlePath, "utf8");
new Function(bundle); // parse check

// Detach a node from wherever it is, as the DOM does before inserting it
// elsewhere. The shared Markdown renderer relies on it: it removes the blocks
// that changed and appends their replacements, and a double that kept removed
// nodes in the array would show an answer twice.
function detach(node) {
  if (!node || typeof node !== "object" || !node.parentNode) return;
  const siblings = node.parentNode.children;
  const index = siblings.indexOf(node);
  if (index >= 0) siblings.splice(index, 1);
  node.parentNode = null;
}

function textNode(text) {
  return {
    textContent: String(text),
    parentNode: null,
    remove() { detach(this); },
  };
}

function element() {
  const listeners = new Map();
  let ownText = "";
  return {
    value: "",
    disabled: false,
    children: [],
    parentNode: null,
    dataset: {},
    classList: {
      add() {},
      remove() {},
      contains(name) { return name === "assistant"; },
    },
    setAttribute() {},
    // Text nodes and elements alike, as the renderer reads them.
    get childNodes() { return this.children; },
    addEventListener(type, listener) { listeners.set(type, listener); },
    appendChild(child) {
      detach(child);
      if (child && typeof child === "object") child.parentNode = this;
      this.children.push(child);
      return child;
    },
    append(...children) { for (const child of children) this.appendChild(child); },
    replaceChildren(...children) {
      for (const child of [...this.children]) detach(child);
      this.children = [];
      this.append(...children);
    },
    remove() { detach(this); },
    focus() {},
    click() {},
    // textContent behaves as the browser's does, in the two ways that matter
    // here: reading a node includes its descendants' text, and assigning to it
    // replaces the subtree. A double that stored a plain string could not see
    // a renderer wiping the children it had just appended.
    get textContent() {
      return this.children.reduce(
        (text, child) => text + (typeof child === "string" ? child : (child.textContent ?? "")),
        ownText,
      );
    },
    set textContent(value) {
      ownText = value;
      this.children = [];
    },
    listeners,
  };
}

const elements = new Map();
for (const id of [
  "log", "logWrap", "toBottom", "statusArea", "statusText", "composerInfo",
  "input", "send", "stop", "attachBtn", "fileBtn", "profileMode", "permissionMode", "fileInput", "thumbs", "dropHint", "chatPanel",
  "plusBtn", "composerMenu", "mentionBtn", "pasteBtn", "remoteBtn", "fileHint", "mentionHint", "attachHint", "pasteHint", "remoteHint",
  "sshMode", "remoteBanner",
  "chatsBtn", "newChatBtn", "transcriptBtn",
  "planBtn", "planPanel",
  "welcome", "welcomeChats", "welcomeNewBtn", "welcomeOpenBtn",
  "artifacts", "artifactsSummary", "artifactList",
]) {
  elements.set(id, element());
}
// The real chatPanel starts with the `hidden` attribute; mirror that state.
elements.get("chatPanel").hidden = true;
// As does the log: the starting page is what an empty chat shows.
elements.get("logWrap").hidden = true;
elements.get("dropHint").hidden = true;
elements.get("composerMenu").hidden = true;
elements.get("remoteBanner").hidden = true;
elements.get("artifacts").hidden = true;
elements.get("planBtn").hidden = true;
elements.get("planPanel").hidden = true;
const windowListeners = new Map();
const posted = [];
const documentStub = {
  body: { dataset: { writesPolicy: "ask" } },
  getElementById(id) { return elements.get(id) ?? element(); },
  createElement() { return element(); },
  // The shared renderer draws its copy icon as SVG and its text as text nodes.
  createElementNS() { return element(); },
  createTextNode(text) { return textNode(text); },
};
const windowStub = {
  addEventListener(type, listener) { windowListeners.set(type, listener); },
  // The code-block copy button restores its label after a delay; nothing here
  // waits for it.
  setTimeout() { return 0; },
};
const acquireVsCodeApi = () => ({ postMessage(message) { posted.push(message); } });
new Function("acquireVsCodeApi", "document", "window", bundle)(
  acquireVsCodeApi,
  documentStub,
  windowStub,
);
if (!posted.some((message) => message.type === "webview_ready")) {
  throw new Error("webview bootstrap did not post webview_ready");
}

// --- The starting page -------------------------------------------------
// Opening the view shows a starting page, not a chat: the log stays hidden and
// the recent chats are asked for, so the reader chooses instead of finding an
// empty conversation they never asked for.
if (elements.get("welcome").hidden !== false || elements.get("logWrap").hidden !== true) {
  throw new Error("bootstrap did not present the starting page over the log");
}
if (!posted.some((message) => message.type === "list_chats")) {
  throw new Error("the starting page did not ask for the recent chats");
}
windowListeners.get("message")?.({ data: { type: "chat_state", untouched: true } });
windowListeners.get("message")?.({
  data: {
    type: "chat_list",
    chats: [
      { id: "a-ws.jsonl", title: "older chat", lastModified: "2026-07-12T10:00:00Z", active: false },
      { id: "b-ws.jsonl", title: "newest chat", lastModified: "2026-07-12T11:00:00Z", active: false },
    ],
  },
});
if (elements.get("welcomeChats").children.length !== 2) {
  throw new Error("the starting page did not list the recent chats");
}
if (elements.get("chatPanel").children.length !== 0) {
  throw new Error("the starting page's list leaked into the chat panel");
}
elements.get("welcomeChats").children[0].listeners.get("click")?.();
if (!posted.some((message) => message.type === "open_chat" && message.id === "a-ws.jsonl")) {
  throw new Error("a recent chat on the starting page did not request open_chat");
}
// A chat that holds something is the conversation, not the starting page.
windowListeners.get("message")?.({ data: { type: "chat_state", untouched: false } });
if (elements.get("welcome").hidden !== true || elements.get("logWrap").hidden !== false) {
  throw new Error("chat_state did not swap the starting page for the conversation");
}
// And the page can never survive real output, whatever order the host's
// messages arrive in: the first thing the chat produces ends it.
windowListeners.get("message")?.({ data: { type: "chat_state", untouched: true } });
windowListeners.get("message")?.({ data: { type: "turn_started" } });
if (elements.get("welcome").hidden !== true) {
  throw new Error("output left the starting page sitting on the conversation");
}
// Release the turn this test started: the checks below expect an idle composer.
windowListeners.get("message")?.({ data: { type: "turn_done" } });
// "Start a new chat" asks the host for nothing: the chat on screen already is
// a new one, and it stays off disk until its first message.
windowListeners.get("message")?.({ data: { type: "chat_state", untouched: true } });
const requestsBeforeNew = posted.length;
elements.get("welcomeNewBtn").listeners.get("click")?.();
if (posted.length !== requestsBeforeNew) {
  throw new Error("the starting page's new-chat button posted a request of its own");
}
if (elements.get("welcome").hidden !== true || elements.get("logWrap").hidden !== false) {
  throw new Error("the starting page's new-chat button did not clear the way to the composer");
}
// "Open another chat…" is the full list, the same panel the ☰ button opens:
// the list shows and the starting page makes room for it.
elements.get("welcomeOpenBtn").listeners.get("click")?.();
if (elements.get("chatPanel").hidden !== false || elements.get("welcome").hidden !== true) {
  throw new Error("the starting page's open-chat button did not open the chat list");
}
windowListeners.get("message")?.({
  data: {
    type: "status",
    ok: true,
    model: "test-model",
    contextSize: 16_384,
    supportsImages: false,
  },
});
if (elements.get("attachBtn").disabled !== true) {
  throw new Error("text-only model left image attachment enabled");
}
// The "+" menu says why the image item is unavailable instead of hiding it.
if (!elements.get("attachHint").textContent.includes("--mmproj") ||
    elements.get("pasteBtn").disabled !== true) {
  throw new Error("text-only model: the image items do not state why they are disabled");
}
windowListeners.get("message")?.({
  data: {
    type: "status",
    ok: true,
    model: "test-vision-model",
    contextSize: 65_536,
    supportsImages: true,
  },
});
if (elements.get("attachBtn").disabled !== false) {
  throw new Error("vision model did not enable image attachment");
}
const imageTransfer = {
  types: ["Files"],
  items: [{ kind: "file" }],
  files: [{ type: "image/png", name: "dropped.png" }],
  dropEffect: "none",
};
let dragPrevented = false;
windowListeners.get("dragenter")?.({
  dataTransfer: imageTransfer,
  preventDefault() { dragPrevented = true; },
});
if (!dragPrevented || elements.get("dropHint").hidden !== false) {
  throw new Error("an image drag did not activate the VS Code drop target");
}
windowListeners.get("dragover")?.({
  dataTransfer: imageTransfer,
  preventDefault() {},
});
if (imageTransfer.dropEffect !== "copy") {
  throw new Error("an accepted image drag did not advertise copy semantics");
}
let dropPrevented = false;
windowListeners.get("drop")?.({
  dataTransfer: imageTransfer,
  preventDefault() { dropPrevented = true; },
});
if (!dropPrevented || elements.get("dropHint").hidden !== true) {
  throw new Error("an image drop was not consumed and cleared");
}
// The selector has the four modes of every host, and each is a request.
for (const mode of ["profile", "ask", "allow", "deny"]) {
  if (!html.includes(`<option value="${mode}">`)) {
    throw new Error(`the permission selector has no ${mode} mode`);
  }
}
elements.get("permissionMode").value = "deny";
elements.get("permissionMode").listeners.get("change")?.();
if (!posted.some((message) => message.type === "set_permission_mode" && message.mode === "deny")) {
  throw new Error("permission selector did not request a chat-scoped mode change");
}
elements.get("sshMode").value = "allow";
elements.get("sshMode").listeners.get("change")?.();
if (!posted.some((message) => message.type === "set_ssh_policy" && message.mode === "allow")) {
  throw new Error("ssh selector did not request a chat-scoped policy change");
}
windowListeners.get("message")?.({
  data: { type: "ssh_state", mode: "allow", sshPolicy: "allow" },
});
if (elements.get("sshMode").value !== "allow" ||
    !elements.get("composerInfo").textContent.includes("ssh allowed")) {
  throw new Error("ssh_state did not surface the admitted transport in the composer");
}
windowListeners.get("message")?.({
  data: { type: "ssh_state", mode: "profile", sshPolicy: "blocked" },
});
if (elements.get("sshMode").value !== "profile" ||
    elements.get("composerInfo").textContent.includes("ssh allowed")) {
  throw new Error("a blocked ssh_state left the admitted-transport claim on screen");
}
// Remote mode: the banner and the composer line both name the remote host, so
// nobody mistakes the other machine's files and terminal for this one's.
if (elements.get("remoteBanner").hidden !== true) {
  throw new Error("the remote banner is visible in local mode");
}
windowListeners.get("message")?.({
  data: {
    type: "remote_state",
    label: "workstation.example:4317",
    state: "connected",
    text: "remote: workstation.example:4317 — files and terminal are on that machine",
  },
});
if (elements.get("remoteBanner").hidden !== false ||
    !elements.get("remoteBanner").textContent.includes("files and terminal are on that machine") ||
    !elements.get("composerInfo").textContent.startsWith("remote: workstation.example:4317")) {
  throw new Error("remote_state did not show the remote host in the banner and the composer");
}
windowListeners.get("message")?.({
  data: { type: "draft_returned", text: "refused", draftText: "my unsent words", images: [] },
});
if (elements.get("input").value !== "my unsent words") {
  throw new Error("draft_returned did not put the refused message back in the composer");
}
elements.get("input").value = "";
windowListeners.get("message")?.({
  data: {
    type: "profile_state",
    active: "remote-lite",
    profiles: [
      { name: "long64k", model: "gemma-4-26b", location: "local" },
      { name: "remote-lite", model: "qwen3.8-max", location: "remote" },
    ],
  },
});
if (elements.get("profileMode").children.length !== 2 ||
    elements.get("profileMode").value !== "remote-lite" ||
    elements.get("profileMode").children[0].textContent !== "long64k") {
  throw new Error("profile selector did not render the available profiles");
}
elements.get("profileMode").value = "long64k";
elements.get("profileMode").listeners.get("change")?.();
if (!posted.some((message) => message.type === "select_profile" && message.name === "long64k") ||
    elements.get("profileMode").disabled !== true) {
  throw new Error("profile selector did not request and lock during a model switch");
}
windowListeners.get("message")?.({
  data: {
    type: "profile_state",
    active: "long64k",
    profiles: [
      { name: "long64k", model: "gemma-4-26b", location: "local" },
      { name: "remote-lite", model: "qwen3.8-max", location: "remote" },
    ],
  },
});
if (elements.get("profileMode").disabled !== false) {
  throw new Error("profile selector did not unlock after the host confirmed the switch");
}
// Host-initiated turns bypass the composer: the
// host announces them with turn_started, and that alone must arm Stop —
// chat_reset by itself must not.
windowListeners.get("message")?.({ data: { type: "chat_reset" } });
if (elements.get("stop").hidden !== true) {
  throw new Error("chat_reset alone armed the Stop button");
}
windowListeners.get("message")?.({ data: { type: "turn_started" } });
// Send no longer DISAPPEARS during a turn: with the queue the two buttons are
// needed together, Stop to halt the running one and Send to queue the next.
if (elements.get("stop").hidden !== false || elements.get("send").hidden !== false) {
  throw new Error("turn_started did not arm Stop while keeping Send available");
}
// The point of the feature: during a turn it must be possible to WRITE. If the
// composer goes back to disabled, the queue is unreachable and the only way to
// use it would be a workaround that hides Stop — which is exactly the defect
// this check was written for.
if (elements.get("input").disabled !== false || elements.get("send").disabled !== false) {
  throw new Error("composer is locked during a turn: queued messages are unreachable");
}
imageTransfer.dropEffect = "copy";
let busyDragPrevented = false;
windowListeners.get("dragenter")?.({
  dataTransfer: imageTransfer,
  preventDefault() { busyDragPrevented = true; },
});
windowListeners.get("dragover")?.({
  dataTransfer: imageTransfer,
  preventDefault() { busyDragPrevented = true; },
});
if (!busyDragPrevented || imageTransfer.dropEffect !== "none" ||
    elements.get("dropHint").hidden !== true) {
  throw new Error("a running turn did not reject and consume an image drag");
}
// Decisions that would change the turn in flight stay locked: attachments,
// workspace files, the permission mode and the profile all feed the running
// generation, so changing one mid-turn would alter what is already in flight.
for (const id of ["attachBtn", "fileBtn", "permissionMode", "sshMode"]) {
  if (elements.get(id).disabled !== true) {
    throw new Error(`${id} is not locked during a turn`);
  }
}
// The mirror is the deliberate exception, and the exception is the point: a
// switch of where the events are copied changes nothing about the turn in
// flight, and mid-turn is exactly when someone away from the keyboard wants it.
if (elements.get("remoteBtn").disabled !== false) {
  throw new Error("the remote control item waited for the turn: copying a chat changes nothing in flight");
}
// Chat navigation is deliberately NOT locked: switching the rendered chat does
// not stop the active session, which keeps running in the host. Asserted
// rather than merely omitted, so a future change back to locking has to argue
// with this line instead of silently taking the queue's escape hatch away.
for (const id of ["newChatBtn", "chatsBtn"]) {
  if (elements.get(id).disabled !== false) {
    throw new Error(`${id} is locked during a turn: chat navigation must stay available`);
  }
}
windowListeners.get("message")?.({ data: { type: "turn_done" } });
if (elements.get("stop").hidden !== true || elements.get("send").hidden !== false) {
  throw new Error("turn_done did not release a host-initiated turn");
}
// The "+" button opens the menu; choosing an item closes it and runs the
// composer's existing action.
elements.get("plusBtn").listeners.get("click")?.();
if (elements.get("composerMenu").hidden !== false) {
  throw new Error("the + button did not open the composer menu");
}
elements.get("fileBtn").listeners.get("click")?.();
if (!posted.some((message) => message.type === "pick_workspace_files")) {
  throw new Error("workspace file button did not request the native picker");
}
if (elements.get("composerMenu").hidden !== true) {
  throw new Error("choosing a menu item left the composer menu open");
}
elements.get("plusBtn").listeners.get("click")?.();
elements.get("composerMenu").listeners.get("keydown")?.({
  key: "Escape", preventDefault() {}, stopPropagation() {},
});
if (elements.get("composerMenu").hidden !== true) {
  throw new Error("Escape did not close the composer menu");
}
elements.get("mentionBtn").listeners.get("click")?.();
if (!posted.some((message) => message.type === "pick_mention")) {
  throw new Error("the mention item did not request the project file picker");
}
// Remote control: the item asks, the host decides and reports, and the report is
// what puts the badge in the top bar. The badge has to survive a status refresh,
// which rebuilds that row from nothing, and it has to go when the copy stops.
elements.get("plusBtn").listeners.get("click")?.();
elements.get("remoteBtn").listeners.get("click")?.();
if (!posted.some((message) => message.type === "mirror_toggle")) {
  throw new Error("the remote control item did not ask the host to switch the mirror");
}
if (elements.get("composerMenu").hidden !== true) {
  throw new Error("choosing remote control left the menu open");
}
// The chat box's /mirror comes back from the host as an action, and is the
// same single request as the menu item.
{
  const before = posted.filter((message) => message.type === "mirror_toggle").length;
  windowListeners.get("message")?.({ data: { type: "command_action", action: "mirror_toggle" } });
  if (posted.filter((message) => message.type === "mirror_toggle").length !== before + 1) {
    throw new Error("/mirror in the chat box did not ask the host to switch the mirror");
  }
}
const statusTexts = () =>
  elements.get("statusArea").children.map((node) => node.textContent).join(" | ");
windowListeners.get("message")?.({
  data: {
    type: "mirror_state", enabled: true, hubUrl: "http://pi.local:8080",
    host: "laptop", redact: true, chats: 2,
  },
});
if (!statusTexts().includes("pi.local:8080")) {
  throw new Error("the mirror badge did not appear while the copy is leaving");
}
windowListeners.get("message")?.({ data: { type: "status", ok: true, model: "test-model" } });
if (!statusTexts().includes("pi.local:8080")) {
  throw new Error("a status refresh hid the mirror badge: the copy is still leaving");
}
windowListeners.get("message")?.({
  data: { type: "mirror_state", enabled: false, hubUrl: "http://pi.local:8080", host: "laptop", redact: true, chats: 2 },
});
if (statusTexts().includes("pi.local:8080")) {
  throw new Error("the mirror badge stayed after the copy stopped");
}
windowListeners.get("message")?.({
  data: { type: "files_selected", paths: ["src/main.ts", "docs/my note.md"] },
});
if (!elements.get("input").value.includes("@src/main.ts") ||
    !elements.get("input").value.includes("@{docs/my note.md}")) {
  throw new Error("selected workspace files were not inserted as bounded @ mentions");
}
elements.get("input").value = "hello";
elements.get("send").listeners.get("click")?.();
if (!posted.some((message) => message.type === "user_message" && message.text === "hello")) {
  throw new Error("send click did not post the user message");
}

// Stop: while the turn is in flight the Stop button is visible and a click
// posts exactly one cancel_turn request (the button disarms itself).
if (elements.get("stop").hidden !== false) {
  throw new Error("Stop button is not shown while a turn is in flight");
}
// Send stays visible during a turn: it is what makes queueing possible.
if (elements.get("send").hidden !== false) {
  throw new Error("Send button should be visible during a turn for queuing");
}
elements.get("stop").listeners.get("click")?.();
elements.get("stop").listeners.get("click")?.();
if (posted.filter((message) => message.type === "cancel_turn").length !== 1) {
  throw new Error("Stop click did not post exactly one cancel_turn");
}

// Chat history: opening the panel requests the list, a row opens its chat,
// its bin deletes it, and the ＋ button asks the host for a fresh chat.
// The send above left the composer busy; the host's turn_done releases it.
windowListeners.get("message")?.({ data: { type: "turn_done" } });
if (elements.get("stop").hidden !== true || elements.get("send").hidden !== false) {
  throw new Error("turn_done did not swap Stop back to Send");
}
// The bootstrap already asked for the list once, so this counts from here.
const requestsBeforePanel = posted.length;
elements.get("chatsBtn").listeners.get("click")?.();
if (!posted.slice(requestsBeforePanel).some((message) => message.type === "list_chats")) {
  throw new Error("opening the chat panel did not request the chat list");
}
windowListeners.get("message")?.({
  data: {
    type: "chat_list",
    chats: [
      { id: "a-ws.jsonl", title: "older chat", lastModified: "2026-07-12T10:00:00Z", active: false },
      { id: "b-ws.jsonl", title: "current chat", lastModified: "2026-07-12T11:00:00Z", active: true },
    ],
  },
});
const rows = elements.get("chatPanel").children;
if (rows.length !== 2) throw new Error("chat list did not render one row per chat");
rows[0].listeners.get("click")?.();
if (!posted.some((message) => message.type === "open_chat" && message.id === "a-ws.jsonl")) {
  throw new Error("clicking a chat row did not request open_chat");
}
rows[0].children[1].listeners.get("click")?.({ stopPropagation() {} });
if (!posted.some((message) => message.type === "delete_chat" && message.id === "a-ws.jsonl")) {
  throw new Error("the row's delete button did not request delete_chat");
}
elements.get("newChatBtn").listeners.get("click")?.();
if (!posted.some((message) => message.type === "new_chat")) {
  throw new Error("the new-chat button did not request new_chat");
}
windowListeners.get("message")?.({
  data: { type: "chat_mode", readOnly: true, reason: "legacy audit" },
});
if (elements.get("input").disabled !== true) {
  throw new Error("read-only historical chat did not lock the composer");
}
if (elements.get("plusBtn").disabled !== true) {
  throw new Error("read-only historical chat left the + menu available");
}
windowListeners.get("message")?.({ data: { type: "chat_reset" } });
if (elements.get("input").disabled) {
  throw new Error("chat_reset left the composer disabled");
}
windowListeners.get("message")?.({
  data: { type: "background_activity", running: 1, unread: 1, attention: 0 },
});
if (!elements.get("chatsBtn").textContent.includes("1")) {
  throw new Error("background chat activity is not visible on the history button");
}

// The handoff was REMOVED from model switching: it was born to carry work past
// the wall of a full context and was being reused for model switching, where
// there is no wall. Switching now carries the conversation, and no button is
// left that opens a new chat on your behalf.
if (elements.has("handoffBtn")) {
  throw new Error("the handoff control is back: the switch must carry the conversation instead");
}

// Markdown code blocks: fenced code streams into a copyable code box (open
// fences render as code mid-stream) and the copy button asks the HOST to
// write the clipboard; the final assistant_text event replaces the streamed
// rendering authoritatively.
const logEl = elements.get("log");
windowListeners.get("message")?.({
  data: {
    type: "event",
    event: {
      type: "plan_updated",
      revision: 3,
      explanation: "Two steps: read, then verify.",
      items: [
        { id: "inspect", title: "Inspect", status: "done" },
        { id: "verify", title: "Verify", status: "in_progress" },
      ],
    },
  },
});
const planBtnEl = elements.get("planBtn");
const planPanelEl = elements.get("planPanel");
// No turn is running here, so this is what a reopened chat looks like: the
// plan is there, on the button, and the dropdown stays shut — the renderer does
// not move the reader's view on its own.
if (planBtnEl.hidden !== false || planBtnEl.textContent !== "Plan 1/2") {
  throw new Error("a plan event did not arm the Plan button with its progress");
}
if (planPanelEl.hidden !== true) {
  throw new Error("a replayed plan opened its dropdown over the transcript");
}
if (logEl.children.some((child) => child && child.className === "plan")) {
  throw new Error("the plan is drawn in the log again: it belongs to the dropdown");
}
planBtnEl.listeners.get("click")?.();
if (planPanelEl.hidden !== false) {
  throw new Error("the Plan button did not open its dropdown");
}
// [head, explanation, progress, list] — the order the panel is built in.
const [planHead, planWhy, planBar, planList] = planPanelEl.children;
if (!String(planHead?.textContent).includes("1/2 done") || !String(planHead?.textContent).includes("revision 3")) {
  throw new Error("the plan dropdown does not state the plan's progress and revision");
}
if (planWhy?.className !== "planwhy" || !planWhy.textContent.includes("read, then verify")) {
  throw new Error("the plan dropdown dropped the revision's explanation");
}
if (planBar?.value !== 1 || planBar?.max !== 2) {
  throw new Error("plan event did not render its progress bar");
}
if (planList?.className !== "planitems" || planList.children.length !== 2 ||
    planList.children[1]?.textContent !== "● Verify") {
  throw new Error("plan event did not render the in-progress item");
}
// A revision while the dropdown is open updates what the reader is looking at.
windowListeners.get("message")?.({
  data: {
    type: "event",
    event: {
      type: "plan_updated",
      revision: 4,
      items: [
        { id: "inspect", title: "Inspect", status: "done" },
        { id: "verify", title: "Verify", status: "done" },
      ],
    },
  },
});
if (planBtnEl.textContent !== "Plan 2/2" || !planPanelEl.textContent.includes("2/2 done")) {
  throw new Error("a plan revision left the button or the open dropdown behind");
}
// The button closes what it opened, Escape closes it, a click outside closes
// it, and a click inside keeps it.
planBtnEl.listeners.get("click")?.();
if (planPanelEl.hidden !== true) {
  throw new Error("the Plan button did not close its dropdown");
}
planBtnEl.listeners.get("click")?.();
windowListeners.get("click")?.({ target: planPanelEl });
if (planPanelEl.hidden !== false) {
  throw new Error("a click inside the plan dropdown closed it");
}
windowListeners.get("keydown")?.({ key: "Escape" });
if (planPanelEl.hidden !== true) {
  throw new Error("Escape left the plan dropdown open");
}
planBtnEl.listeners.get("click")?.();
windowListeners.get("click")?.({ target: logEl });
if (planPanelEl.hidden !== true) {
  throw new Error("a click outside the plan dropdown left it open");
}
// An empty snapshot retires the plan: the control goes with it.
windowListeners.get("message")?.({
  data: { type: "event", event: { type: "plan_updated", revision: 5, items: [] } },
});
if (planBtnEl.hidden !== true || planPanelEl.children.length !== 0) {
  throw new Error("an empty plan left the Plan button or its content on screen");
}
windowListeners.get("message")?.({ data: { type: "reasoning_delta", text: "penso" } });
const thought = logEl.children.find((child) => child.className === "thought");
if (!thought?.textContent.includes("penso")) {
  throw new Error("reasoning_delta did not render through TranscriptRenderer");
}
windowListeners.get("message")?.({ data: { type: "delta", text: "Ecco:\n``" } });
windowListeners.get("message")?.({ data: { type: "delta", text: "`java\nint x = 1;\n" } });
const msg = logEl.children.at(-1);
if (!msg) throw new Error("streamed delta did not create an assistant message");
// `code-block streaming` while the fence is open, `code-block` once it closes.
const findCodeBlock = () =>
  msg.children.find(
    (child) => child && String(child.className ?? "").split(" ").includes("code-block"),
  );
if (!findCodeBlock()) {
  throw new Error("an open fence did not render as a code block mid-stream");
}
windowListeners.get("message")?.({ data: { type: "delta", text: "int y = 2;\n```\nfine." } });
const block = findCodeBlock();
if (!block) throw new Error("closed fence did not render as a code block");
const [head, pre] = block.children;
const codeEl = pre.children[0];
if (codeEl.textContent !== "int x = 1;\nint y = 2;") {
  throw new Error("code box does not carry the verbatim fenced content");
}
if (head.children[0].textContent !== "java") {
  throw new Error("code box header does not show the fence language");
}
const copyBtn = head.children[1];
copyBtn.listeners.get("click")?.();
const copied = posted.find((message) => message.type === "copy_code");
if (copied?.text !== "int x = 1;\nint y = 2;") {
  throw new Error("copy button did not post the exact code to the host");
}
windowListeners.get("message")?.({
  data: { type: "event", event: { type: "assistant_text", text: "campo `dsOggettoContratto`." } },
});
const inline = msg.children[0]?.children?.find?.(
  (child) => child && child.className === "inline-code",
);
if (msg.children.length !== 1 || !inline || inline.textContent !== "dsOggettoContratto") {
  throw new Error("assistant_text did not replace the streamed markdown rendering");
}
// Live background-process output: while await_process_output blocks, the
// ticker decorates the RUNNING tool chip, and the call's outcome wipes the
// transient suffix instead of leaving a stale tail on screen.
const watchCall = {
  callId: "call-watch",
  name: "await_process_output",
  arguments: { id: "proc-1", until: "PASS" },
};
windowListeners.get("message")?.({
  data: { type: "event", event: { type: "tool_call_proposed", request: watchCall } },
});
const watchChip = logEl.children.at(-1);
const chipBase = watchChip.children[0]?.textContent;
windowListeners.get("message")?.({
  data: { type: "process_output", id: "proc-1", stream: "stdout", text: "12 passed" },
});
if (!watchChip.textContent.includes("proc-1 stdout: 12 passed")) {
  throw new Error("live process output did not reach the running tool chip");
}
windowListeners.get("message")?.({
  data: {
    type: "event",
    event: {
      type: "tool_call_finished",
      callId: watchCall.callId,
      outcome: { status: "succeeded", observations: [], changedPaths: [], verification: { status: "success", details: "matched" } },
    },
  },
});
if (watchChip.textContent.includes("12 passed")) {
  throw new Error("the transient process tail survived the tool outcome");
}
if (!watchChip.textContent.startsWith(chipBase)) {
  throw new Error("the tool chip lost its own label to the process ticker");
}
if (!watchChip.textContent.includes("✓ matched")) {
  throw new Error("the tool chip did not report the verified outcome");
}
// The host verification rows are still recorded, but on a panel that stays
// detached: no chip may carry the audit block into the transcript.
function noAuditPanel(chip, where) {
  if (chip.children.some((child) => child && child.className === "audit") ||
      chip.textContent.includes("Host verification")) {
    throw new Error(`the host verification panel was rendered under the ${where}`);
  }
}
noAuditPanel(watchChip, "tool chip");

// A command shows what was run and what came back, labelled. The block is
// appended under the chip, so this also guards the rule that made it possible:
// the chip's own status lines must not wipe the children beneath them.
const commandCall = {
  callId: "call-cmd",
  name: "run_command",
  arguments: { command: "npm test -- --run" },
};
windowListeners.get("message")?.({
  data: { type: "event", event: { type: "tool_call_proposed", request: commandCall } },
});
const commandChip = logEl.children.at(-1);
if (!commandChip.textContent.includes("npm test -- --run")) {
  throw new Error("the command chip did not show the command it is about to run");
}
windowListeners.get("message")?.({
  data: {
    type: "event",
    event: {
      type: "tool_call_finished",
      callId: commandCall.callId,
      outcome: {
        status: "succeeded",
        observations: [{ source: "stdout", message: "12 files, 434 tests passed" }],
        changedPaths: [],
        verification: { status: "success", details: "exit 0" },
      },
    },
  },
});
if (!commandChip.textContent.includes("12 files, 434 tests passed")) {
  throw new Error("the command output never reached the OUT row");
}
if (!commandChip.textContent.includes("npm test -- --run")) {
  throw new Error("the outcome lines wiped the command's IN row");
}

// Reading uses the same compact disclosure: the path and returned file text
// remain auditable without expanding every read in a long transcript.
const readCall = {
  callId: "call-read",
  name: "read_file",
  arguments: { path: "src/config.ts" },
};
windowListeners.get("message")?.({
  data: { type: "event", event: { type: "tool_call_proposed", request: readCall } },
});
const readChip = logEl.children.at(-1);
const readDetails = readChip.children.find((child) => child.className === "command-details");
if (readDetails?.open !== false) {
  throw new Error("the Reading disclosure is missing or expanded by default");
}
if (!readChip.textContent.includes("src/config.ts")) {
  throw new Error("the Reading disclosure did not preserve its input path");
}
windowListeners.get("message")?.({
  data: {
    type: "event",
    event: {
      type: "tool_call_finished",
      callId: readCall.callId,
      outcome: {
        status: "succeeded",
        observations: [{ source: "stdout", message: "export const mode = 'safe';" }],
        changedPaths: [],
        verification: { status: "success", details: "file hash verified" },
      },
    },
  },
});
if (!readChip.textContent.includes("export const mode = 'safe';")) {
  throw new Error("the Reading output never reached the compact OUT row");
}

// Human decision cards are separate renderer modules, but their correlation
// contract stays end-to-end: the card must attach to the proposed call and
// post exactly the host decision selected by the reader.
const approvalCall = {
  callId: "call-approval",
  name: "run_command",
  arguments: { command: "npm publish" },
};
windowListeners.get("message")?.({
  data: { type: "event", event: { type: "tool_call_proposed", request: approvalCall } },
});
const approvalChip = logEl.children.at(-1);
windowListeners.get("message")?.({
  data: {
    type: "event",
    event: {
      type: "tool_call_policy",
      callId: approvalCall.callId,
      decision: { ruling: "needs_confirmation", reason: "terminal policy is ask" },
    },
  },
});
windowListeners.get("message")?.({
  data: {
    type: "approval_requested",
    approvalId: approvalCall.callId,
    tool: approvalCall.name,
    detail: "Command: npm publish",
  },
});
const approvalCard = approvalChip.children.find((child) => child.className === "review");
const allowOnce = approvalCard?.children[2]?.children[1];
allowOnce?.listeners.get("click")?.();
if (!posted.some((message) =>
  message.type === "approval_decision" &&
  message.approvalId === approvalCall.callId &&
  message.decision === "allow_once"
)) {
  throw new Error("approval card did not post its correlated allow-once decision");
}
windowListeners.get("message")?.({
  data: {
    type: "approval_resolved",
    approvalId: approvalCall.callId,
    decision: "allow_once",
  },
});
noAuditPanel(approvalChip, "approval chip");

const reviewCall = {
  callId: "call-review",
  name: "edit_file",
  arguments: { path: "src/a.ts", old_string: "a", new_string: "b" },
};
windowListeners.get("message")?.({
  data: { type: "event", event: { type: "tool_call_proposed", request: reviewCall } },
});
const reviewChip = logEl.children.at(-1);
windowListeners.get("message")?.({
  data: {
    type: "event",
    event: {
      type: "tool_call_policy",
      callId: reviewCall.callId,
      decision: {
        ruling: "allowed",
        reason: "verified file mutation requires post-write review",
      },
    },
  },
});
windowListeners.get("message")?.({
  data: {
    type: "review_requested",
    reviewId: reviewCall.callId,
    files: [{ path: "src/a.ts", beforeBytes: 10, afterBytes: 12, canViewDiff: true }],
    transactional: true,
    verification: { status: "success", details: "after-state hash matches" },
  },
});
noAuditPanel(reviewChip, "edit review chip");
// The validatable transcript stays one click away from the top bar, which is
// now the only entry point to it.
elements.get("transcriptBtn").listeners.get("click")?.();
if (!posted.some((message) => message.type === "open_verifiable_transcript")) {
  throw new Error("the top bar did not open the validatable transcript");
}
const reviewCard = reviewChip.children.find((child) => child.className === "review");
const viewDiff = reviewCard?.children[1]?.children[1];
viewDiff?.listeners.get("click")?.();
const accept = reviewCard?.children.at(-1)?.children[1];
accept?.listeners.get("click")?.();
if (!posted.some((message) =>
  message.type === "view_diff" &&
  message.reviewId === reviewCall.callId &&
  message.path === "src/a.ts"
)) {
  throw new Error("review card did not post its correlated diff request");
}
if (!posted.some((message) =>
  message.type === "review_decision" &&
  message.reviewId === reviewCall.callId &&
  message.decision === "accept"
)) {
  throw new Error("review card did not post its correlated accept decision");
}
windowListeners.get("message")?.({
  data: { type: "review_resolved", reviewId: reviewCall.callId, decision: "accept" },
});
windowListeners.get("message")?.({
  data: {
    type: "event",
    event: {
      type: "tool_call_finished",
      callId: reviewCall.callId,
      outcome: {
        status: "succeeded",
        observations: [],
        changedPaths: [{ path: "src/a.ts", operation: "update", expectedKind: "file" }],
        verification: { status: "success", details: "after-state hash matches" },
      },
    },
  },
});
noAuditPanel(reviewChip, "accepted review chip");

const undoCall = {
  callId: "call-undo",
  name: "edit_file",
  arguments: { path: "src/b.ts", old_string: "a", new_string: "b" },
};
windowListeners.get("message")?.({
  data: { type: "event", event: { type: "tool_call_proposed", request: undoCall } },
});
const undoChip = logEl.children.at(-1);
windowListeners.get("message")?.({
  data: {
    type: "review_requested",
    reviewId: undoCall.callId,
    files: [{ path: "src/b.ts", beforeBytes: 20, afterBytes: 24 }],
    transactional: true,
    verification: { status: "success", details: "after-state hash matches" },
  },
});
windowListeners.get("message")?.({
  data: { type: "review_resolved", reviewId: undoCall.callId, decision: "undo" },
});
windowListeners.get("message")?.({
  data: {
    type: "event",
    event: {
      type: "tool_call_finished",
      callId: undoCall.callId,
      outcome: {
        status: "cancelled",
        observations: [],
        changedPaths: [],
        error: { code: "USER_UNDONE", message: "previous state restored" },
      },
    },
  },
});
noAuditPanel(undoChip, "undone review chip");

// Remote mode: a change already written on the host gets a card on its chip,
// with the diff and, for the newest change, Undo; "applied" replaces Accept.
const remoteCall = {
  callId: "call-remote-write",
  name: "write_file",
  arguments: { path: "notes.txt", content: "after\n" },
};
windowListeners.get("message")?.({
  data: { type: "event", event: { type: "tool_call_proposed", request: remoteCall } },
});
const remoteChip = logEl.children.at(-1);
const remoteChanges = (changes) => windowListeners.get("message")?.({
  data: { type: "remote_changes", label: "workstation.example", changes, undo: { allowed: true } },
});
remoteChanges([{
  id: "0f8fad5b-d9cb-469f-a165-70867728950e",
  callId: remoteCall.callId,
  tool: "write_file",
  files: [{ path: "notes.txt", change: "modified", beforeBytes: 7, afterBytes: 6 }],
  diff: true,
  undo: "next",
}]);
const remoteCard = remoteChip.children.find((child) => child.className === "review remote-change");
if (!remoteCard || !String(remoteCard.children[0]?.textContent).startsWith("Applied on workstation.example")) {
  throw new Error("remote change card is missing or does not say the change is applied");
}
if (remoteCard.children.some((child) => child.className === "review-actions" &&
    child.children.some((button) => button.textContent === "Accept"))) {
  throw new Error("remote change card offers Accept for a change already written");
}
remoteCard.children[1]?.children[1]?.listeners.get("click")?.();
remoteCard.children.at(-1)?.children[0]?.listeners.get("click")?.();
if (!posted.some((message) => message.type === "remote_change_diff" && message.path === "notes.txt") ||
    !posted.some((message) => message.type === "remote_change_undo" &&
      message.id === "0f8fad5b-d9cb-469f-a165-70867728950e")) {
  throw new Error("remote change card did not post its diff and undo requests");
}
remoteChanges([]);
if (remoteChip.children.some((child) => child.className === "review remote-change")) {
  throw new Error("an empty change list did not remove the remote change card");
}

// Scroll anchoring: streaming output must never fight the reader. An upward
// wheel gesture detaches the transcript from the tail — the scroll event it
// produces can arrive after the next delta — and only a return to the bottom
// (or the jump button) makes it follow new output again.
const toBottom = elements.get("toBottom");
logEl.clientHeight = 100;
logEl.scrollHeight = 1_000;
logEl.scrollTop = 900;
logEl.listeners.get("wheel")?.({ deltaY: -120 });
if (toBottom.hidden !== false) {
  throw new Error("scrolling up did not reveal the jump-to-bottom button");
}
logEl.scrollTop = 300;
windowListeners.get("message")?.({ data: { type: "delta", text: "still generating" } });
if (logEl.scrollTop !== 300) {
  throw new Error("a delta dragged the scrolled-up transcript back to the bottom");
}
logEl.scrollTop = 900; // back at the bottom: 1000 - 900 - 100 is within slack
logEl.listeners.get("scroll")?.();
if (toBottom.hidden !== true) {
  throw new Error("returning to the bottom left the jump-to-bottom button visible");
}
windowListeners.get("message")?.({ data: { type: "delta", text: " and more" } });
if (logEl.scrollTop !== 1_000) {
  throw new Error("a re-attached transcript stopped following new output");
}

// Artifacts: the section appears with the first artifact_publish outcome of
// the chat, lists the latest version, asks the extension (never a URL or a
// file) on click, and empties with the chat.
if (!/<details id="artifacts" hidden>/u.test(html) || !html.includes('id="artifactList"')) {
  throw new Error("HTML shell is missing the hidden Artifacts section");
}
const artifactLine = (version, id) =>
  `artifact_published ${JSON.stringify({
    id, name: "bench", title: "Bench GPU", kind: "html", version,
    file: `2026-11-20/bench-gpu-${id}.html`, publishedAt: `2026-11-20T10:0${version}:00.000Z`, sizeBytes: 10,
  })}`;
const publishEvents = (callId, version, id, tool = "artifact_publish") => [
  { type: "tool_call_proposed", seq: 1, timestamp: "t", request: { callId, name: tool, arguments: {} } },
  { type: "tool_call_finished", seq: 2, timestamp: "t", callId, outcome: {
    status: "succeeded", changedPaths: [], verification: { status: "success", details: "ok" },
    observations: [{ timestamp: "t", source: "system", message: artifactLine(version, id) }],
  } },
];
for (const event of [
  ...publishEvents("a1", 1, "aaaaaaaaaaaa", "run_command"),
]) windowListeners.get("message")?.({ data: { type: "event", event } });
if (elements.get("artifacts").hidden !== true) {
  throw new Error("another tool's output opened the Artifacts section");
}
for (const event of [
  ...publishEvents("a2", 1, "bbbbbbbbbbbb"),
  ...publishEvents("a3", 2, "cccccccccccc"),
]) windowListeners.get("message")?.({ data: { type: "event", event } });
const artifactsSection = elements.get("artifacts");
const artifactRows = elements.get("artifactList").children;
if (artifactsSection.hidden !== false || artifactRows.length !== 1 ||
    !elements.get("artifactsSummary").textContent.includes("1") ||
    !artifactRows[0].textContent.includes("Bench GPU") || !artifactRows[0].textContent.includes("v2 · html")) {
  throw new Error("the Artifacts section does not list the latest version of the published artifact");
}
posted.length = 0;
artifactRows[0].children[0].listeners.get("click")?.();
artifactRows[0].children[2].listeners.get("click")?.();
if (posted.length !== 2 || posted[0].type !== "artifact_action" || posted[0].action !== "preview" ||
    posted[0].artifact.id !== "cccccccccccc" || posted[1].action !== "save") {
  throw new Error("an artifact row does not ask the extension for preview and save");
}
// A plan filed while a turn is running opens the dropdown by itself: that is
// the moment the reader is told a plan exists at all. The same event arriving
// into an idle chat (above) deliberately does not.
windowListeners.get("message")?.({ data: { type: "turn_started" } });
windowListeners.get("message")?.({
  data: {
    type: "event",
    event: {
      type: "plan_updated",
      revision: 6,
      items: [{ id: "keep", title: "Keep the plan in sight", status: "in_progress" }],
    },
  },
});
if (planBtnEl.hidden !== false || planPanelEl.hidden !== false) {
  throw new Error("a plan filed during a turn did not open its dropdown");
}
windowListeners.get("message")?.({ data: { type: "chat_reset" } });
if (artifactsSection.hidden !== true || elements.get("artifactList").children.length !== 0) {
  throw new Error("chat_reset kept the previous chat's artifacts");
}
if (planBtnEl.hidden !== true || planPanelEl.hidden !== true || planPanelEl.children.length !== 0) {
  throw new Error("chat_reset kept the previous chat's plan");
}

console.log("webview source, shell and bundle behavior: OK");
