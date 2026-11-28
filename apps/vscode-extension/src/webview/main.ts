/**
 * Webview renderer script. Compiled by esbuild into its own browser bundle
 * (dist/webview.js) and loaded by the chat HTML with a nonce'd <script src>.
 *
 * Moved out of the HTML template string after the v0.5.2 incident (a
 * single-escaped newline broke the generated script and the whole UI went
 * inert): as a real module TypeScript type-checks this code and the
 * template-escaping bug class no longer exists. scripts/check-webview.cjs
 * still executes the built bundle against a simulated DOM as a smoke test.
 *
 * The renderer is pure: it draws user text, streamed deltas and transcript
 * events, and never infers success — a tool chip turns green only when a
 * `tool_call_finished` event with status "succeeded" arrives.
 *
 * This file owns the shell, composer, attachments and host message loop. The
 * transcript state and its visual projection live in transcriptRenderer.ts;
 * the plan dropdown on the top bar lives in planPanel.ts.
 */

import {
  attachImage,
  attachmentCount,
  clearAttachments,
  replaceAttachments,
  takeAttachments,
} from "./attachments.js";
import {
  chatPanel,
  chatsBtn,
  composerInfo,
  dropHint,
  el,
  fileInput,
  fmt,
  followTail,
  input,
  log,
  logWrap,
  newChatBtn,
  pill,
  profileMode,
  permissionMode,
  pinToTail,
  plusBtn,
  remoteBanner,
  send,
  sshMode,
  statusArea,
  stopBtn,
  transcriptBtn,
  vscode,
  welcome,
  welcomeChats,
  welcomeNewBtn,
  welcomeOpenBtn,
} from "./dom.js";
import { TranscriptRenderer } from "./transcriptRenderer.js";
import { observeArtifactEvent, resetArtifacts } from "./artifacts.js";
import {
  closePlanPanel,
  observePlanEvent,
  resetPlanPanel,
  wirePlanPanel,
} from "./planPanel.js";
import {
  applyComposerMenuState,
  closeComposerMenu,
  wireComposerMenu,
} from "./composerMenu.js";
import { composerMenuState } from "./composerMenuModel.js";
import { type ChatPermissionMode, isChatPermissionMode } from "../chat/permissions.js";
import { closeSlashMenu, setSlashCommands, slashMenuKey, updateSlashMenu } from "./slashMenu.js";

/** Host and transcript payloads are validated host-side; render loosely. */
type AnyRecord = Record<string, any>;

// Interpolated by the host into the HTML shell; read back as data attribute.
const writesPolicy = document.body.dataset.writesPolicy || "ask";
// Where the host starts a chat (see initialPermissionMode); its
// permission_state corrects this as soon as the session exists.
let activePermissionMode: ChatPermissionMode = writesPolicy === "allow" ? "allow" : "ask";
let activeEffective = { files: writesPolicy, terminal: writesPolicy };
// SSH stays blocked until the host says otherwise: the profile policy or an
// explicit chat-scoped override are the only two ways it becomes "allow".
let activeSshPolicy: "allow" | "blocked" = "blocked";
let activeModel = "";
let activeProfile = "";
// Set only in remote mode: the host whose files and terminal the chat uses.
let remoteLabel = "";
let uiBusy = false;
let profileSwitching = false;
let chatReadOnly = false;
// Safe until the host confirms `multimodal` from llama-server /models.
let supportsImages = false;
// The mirror, as the host last reported it. The badge is only shown while the
// copy is actually leaving, because a switch that is off must not ask to be
// read: what is not happening should not occupy the top bar.
let mirroring = false;
let mirrorHub = "";
let mirrorHostLabel = "";
let mirrorRedacts = false;
/** Whether this machine is offering its mailbox, and what is waiting in it. */
let mirrorTakesText = true;
let mirrorWaiting = 0;
let queuedMessageCount = 0;
let imageDragDepth = 0;

const transcriptRenderer = new TranscriptRenderer();
wirePlanPanel();

/** The facts the "+" menu's rules are computed from, in one place. */
function menuInputs(): {
  turnRunning: boolean;
  blocked: boolean;
  supportsImages: boolean;
  mirroring: boolean;
  hubLabel: string;
  acceptsInput: boolean;
} {
  return {
    turnRunning: uiBusy,
    // A pending model switch or a read-only chat: the session is being rebuilt
    // or must not be written, so even the mirror has nothing to work on.
    blocked: profileSwitching || chatReadOnly,
    supportsImages,
    mirroring,
    hubLabel: mirroring ? mirrorHub : "",
    acceptsInput: mirrorTakesText,
  };
}

function refreshControls(): void {
  const locked = uiBusy || profileSwitching || chatReadOnly;
  if (locked || !supportsImages) resetImageDrop();
  // The composer stays alive DURING a turn, because writing the next message
  // while the model works is the whole point of the queue. Everything else —
  // attachments, files, permissions, profile — stays locked: those are
  // decisions that would change the turn already in flight.
  const composerLocked = profileSwitching || chatReadOnly;
  input.disabled = composerLocked;
  send.disabled = composerLocked;
  // The "+" menu stays reachable while a turn runs: its items say why they
  // wait. A read-only chat or a pending switch closes it altogether.
  plusBtn.disabled = composerLocked;
  if (composerLocked) closeComposerMenu(false);
  applyComposerMenuState(composerMenuState(menuInputs()));
  permissionMode.disabled = locked;
  sshMode.disabled = locked;
  profileMode.disabled = locked || profileMode.children.length < 2;
  // Send used to DISAPPEAR in favour of Stop during a turn. With the queue
  // the two are needed together: Stop halts the running turn, Send queues the
  // next message. Both stay visible, and the counter on the Send button says
  // how many are waiting.
  send.hidden = false;
  stopBtn.hidden = !uiBusy;
  if (uiBusy) stopBtn.disabled = false;
  // Chat navigation remains available during generation: switching the
  // renderer does not stop the active session, which continues in the host.
  newChatBtn.disabled = profileSwitching;
  chatsBtn.disabled = false;
  if (!locked) input.focus();
}

function setBusy(busy: boolean): void {
  uiBusy = busy;
  refreshControls();
}

/** Update the send button to show queued message count. */
function updateSendButton(): void {
  if (queuedMessageCount > 0) {
    send.title = `${queuedMessageCount} message(s) queued`;
    send.textContent = `⏱ ${queuedMessageCount}`;
  } else {
    send.title = "Send (Enter)";
    send.textContent = "↑";
  }
}

// --- The main pane -----------------------------------------------------
// Exactly one of three things owns the space between the top bar and the
// composer: the starting page, the list of chats, or the conversation. They
// are mutually exclusive by construction, so no two of them can fight over the
// space and none can leave the log hidden behind a list nobody left open.
//
// The starting page is not a chat. It is what an empty chat looks like: the
// host writes nothing to disk until the first message, so opening the editor,
// looking around and closing it again leaves no chat behind.
type MainPane = "welcome" | "chats" | "log";
let mainPane: MainPane = "welcome";

function setMainPane(next: MainPane): void {
  mainPane = next;
  welcome.hidden = next !== "welcome";
  chatPanel.hidden = next !== "chats";
  // The whole log column goes, jump button included: the other panes take its
  // place in the flex layout.
  logWrap.hidden = next !== "log";
}

/** Anything the chat on screen produces ends the starting page. It must never
    stay on top of the output it belongs to, whatever order of host messages
    got us here — so this is checked on every message, not only on `chat_state`. */
const CHAT_CONTENT_MESSAGES = new Set([
  "event",
  "delta",
  "reasoning_delta",
  "turn_started",
  "review_requested",
  "approval_requested",
  "command_output",
  "context",
  "session_cost",
  "mcp_progress",
  "process_output",
  "remote_changes",
]);

function showChatContent(): void {
  if (mainPane === "welcome") setMainPane("log");
}

// --- Chat history panel ------------------------------------------------
// The panel swaps in where the log lives; it is presentation only. Every
// consequence (open, delete, new) is a typed request the host validates.
function chatNote(text: string): HTMLElement {
  const note = document.createElement("div");
  note.className = "chatempty";
  note.textContent = text;
  return note;
}

function closeChatPanel(): void {
  setMainPane("log");
}

function openChatPanel(): void {
  // The plan dropdown floats over the log; it would sit on top of the list.
  closePlanPanel();
  setMainPane("chats");
  chatPanel.replaceChildren(chatNote("loading chats…"));
  vscode.postMessage({ type: "list_chats" });
}

/** One chat as the reader picks it: title, what it is doing, when, and delete. */
function chatRow(chat: AnyRecord): HTMLElement {
  const row = document.createElement("div");
  row.className = `chatrow${chat.active ? " current" : ""}`;
  const titles = document.createElement("div");
  titles.className = "titles";
  const title = document.createElement("div");
  title.className = "title";
  title.textContent = chat.title;
  const when = document.createElement("div");
  when.className = "when";
  const state = [
    chat.active ? "current" : "",
    chat.attention ? "approval needed" : "",
    chat.busy
      ? `running${chat.queuedMessageCount ? ` · ${chat.queuedMessageCount} queued` : ""}`
      : "",
    chat.unread && !chat.active ? "updated" : "",
  ].filter(Boolean);
  when.textContent = `${state.length ? `${state.join(" · ")} · ` : ""}${
    new Date(chat.lastModified).toLocaleString()
  }`;
  if (chat.busy) row.classList.add("running");
  if (chat.attention) row.classList.add("attention");
  titles.appendChild(title);
  titles.appendChild(when);
  const del = document.createElement("button");
  del.className = "del";
  del.title = chat.archive ? "Archive chat (keep audit journal)" : "Delete chat";
  del.hidden = chat.canDelete === false;
  del.textContent = "🗑";
  row.appendChild(titles);
  row.appendChild(del);
  row.addEventListener("click", () => {
    if (mainPane === "chats") closeChatPanel();
    if (!chat.active) vscode.postMessage({ type: "open_chat", id: chat.id });
  });
  del.addEventListener("click", (e) => {
    if (e?.stopPropagation) e.stopPropagation();
    vscode.postMessage({ type: "delete_chat", id: chat.id });
  });
  return row;
}

function renderChatList(chats: AnyRecord[]): void {
  chatPanel.replaceChildren();
  if (!chats.length) {
    chatPanel.appendChild(chatNote(
      "No saved chats for this workspace yet — a chat is saved after its first message."));
    return;
  }
  for (const chat of chats) chatPanel.appendChild(chatRow(chat));
}

/** How many recent chats the starting page shows before "Open another chat…". */
const WELCOME_CHAT_LIMIT = 6;

function renderWelcomeChats(chats: AnyRecord[]): void {
  welcomeChats.replaceChildren();
  if (!chats.length) {
    welcomeChats.appendChild(chatNote(
      "No saved chats for this workspace yet — the first message starts one."));
    return;
  }
  for (const chat of chats.slice(0, WELCOME_CHAT_LIMIT)) {
    welcomeChats.appendChild(chatRow(chat));
  }
}

chatsBtn.addEventListener("click", () => {
  if (mainPane === "chats") closeChatPanel();
  else openChatPanel();
});
newChatBtn.addEventListener("click", () => {
  if (profileSwitching) return;
  vscode.postMessage({ type: "new_chat" });
});
// The starting page's two ways forward. "Start a new chat" sends no request:
// the chat on screen already IS a new one — this page is what an empty chat
// looks like — so the button only gets out of the way and puts the cursor in
// the box. The chat itself is created on disk by the first message.
welcomeNewBtn.addEventListener("click", () => {
  if (profileSwitching) return;
  setMainPane("log");
  input.focus();
});
welcomeOpenBtn.addEventListener("click", () => openChatPanel());
transcriptBtn.addEventListener("click", () => {
  vscode.postMessage({ type: "open_verifiable_transcript" });
});
// Clear every visual and streaming buffer before the host replays another
// chat's events (or presents an empty one). State lives in the transcript;
// the renderer only has to forget what it drew.
function resetChat(): void {
  transcriptRenderer.reset();
  resetArtifacts();
  resetPlanPanel();
  chatReadOnly = false;
  resetImageDrop();
  input.placeholder = supportsImages
    ? "Ask anything — '@' adds a file, paste or drop an image"
    : "Ask anything — '@' adds a file (text-only)";
  clearAttachments();
  queuedMessageCount = 0;
  updateSendButton();
  // A reset never leaves the list open over what it just cleared. Whether the
  // emptied chat now shows the starting page is the host's next message to
  // say (`chat_state`), because only the host knows if this chat holds events.
  if (mainPane === "chats") setMainPane("log");
  pinToTail();
  setBusy(false);
}

/** One readiness rule shared by picker, paste and drag-and-drop. */
function imageAttachmentAllowed(): boolean {
  return supportsImages && !uiBusy && !profileSwitching && !chatReadOnly;
}

/** Browser and Electron expose external file drags through either collection. */
function hasDraggedFiles(transfer: DataTransfer | null): boolean {
  if (!transfer) return false;
  return Array.from(transfer.types).includes("Files") ||
    Array.from(transfer.items).some((item) => item.kind === "file");
}

function resetImageDrop(): void {
  imageDragDepth = 0;
  dropHint.hidden = true;
}

/** Attaching is refused while a turn runs or on a text-only server. */
async function ingestFile(file: File | null): Promise<void> {
  if (!imageAttachmentAllowed()) return;
  await attachImage(file);
}

input.addEventListener("paste", (e) => {
  const items = e.clipboardData ? e.clipboardData.items : null;
  if (!items) return;
  let handled = false;
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (item.kind === "file" && item.type.indexOf("image/") === 0) {
      const file = item.getAsFile();
      if (file) { handled = true; void ingestFile(file); }
    }
  }
  // Only swallow the paste when we actually took an image out of it, so
  // pasting ordinary text keeps working unchanged.
  if (handled) e.preventDefault();
});

// Listen on the whole webview so images dropped over either the transcript or
// composer behave identically in VS Code for the Web and desktop Electron.
// Every file drop is cancelled to prevent the webview navigating to the file;
// the visual target is shown only when the current model can accept images.
window.addEventListener("dragenter", (event) => {
  if (!hasDraggedFiles(event.dataTransfer)) return;
  event.preventDefault();
  if (!imageAttachmentAllowed()) return;
  imageDragDepth += 1;
  dropHint.hidden = false;
});
window.addEventListener("dragover", (event) => {
  if (!hasDraggedFiles(event.dataTransfer)) return;
  event.preventDefault();
  if (event.dataTransfer) {
    event.dataTransfer.dropEffect = imageAttachmentAllowed() ? "copy" : "none";
  }
});
window.addEventListener("dragleave", () => {
  if (imageDragDepth === 0) return;
  imageDragDepth -= 1;
  if (imageDragDepth === 0) dropHint.hidden = true;
});
window.addEventListener("dragend", resetImageDrop);
window.addEventListener("drop", (event) => {
  const transfer = event.dataTransfer;
  if (!hasDraggedFiles(transfer)) return;
  event.preventDefault();
  const accept = imageAttachmentAllowed();
  resetImageDrop();
  if (!accept || !transfer) return;
  for (const file of Array.from(transfer.files)) void ingestFile(file);
});

/**
 * Paste an image from the clipboard without the keyboard. VS Code webviews
 * usually refuse `navigator.clipboard.read()`; then the item says so and
 * points at Ctrl+V in the message box, the paste path that always works.
 */
async function pasteScreenshot(): Promise<void> {
  if (!imageAttachmentAllowed()) return;
  let pasted = 0;
  try {
    const clipboard = navigator.clipboard as Clipboard | undefined;
    if (clipboard?.read) {
      for (const item of await clipboard.read()) {
        const type = item.types.find((candidate) => candidate.startsWith("image/"));
        if (type === undefined) continue;
        const blob = await item.getType(type);
        await ingestFile(new File([blob], "clipboard", { type }));
        pasted += 1;
      }
    }
  } catch {
    // Permission refused by the webview: fall through to the hint.
  }
  input.focus();
  if (pasted === 0) {
    composerInfo.textContent =
      "No image read from the clipboard here — press Ctrl+V (Cmd+V on macOS) in the message box";
  }
}

wireComposerMenu({
  attachFiles: () => {
    if (!uiBusy) vscode.postMessage({ type: "pick_workspace_files" });
  },
  mention: () => {
    if (!uiBusy) vscode.postMessage({ type: "pick_mention" });
  },
  uploadImage: () => {
    if (imageAttachmentAllowed()) fileInput.click();
  },
  pasteScreenshot: () => {
    void pasteScreenshot();
  },
  // One request, and nothing else: the host asks for the hub and the token
  // file, says what would leave, and reports back. A path and a token never
  // pass through the webview, where whatever is typed would be recorded.
  remoteControl: () => {
    vscode.postMessage({ type: "mirror_toggle" });
  },
  // The mailbox is the host's state, not this page's: it asks for the other way
  // round and waits for `mirror_state` to say what it decided. The item is a
  // request and never a checkbox, so a click cannot leave the two out of step.
  viewerText: () => {
    vscode.postMessage({ type: "mirror_input_toggle", accept: !mirrorTakesText });
  },
});
permissionMode.addEventListener("change", () => {
  const mode = permissionMode.value;
  if (uiBusy || !isChatPermissionMode(mode)) return;
  vscode.postMessage({ type: "set_permission_mode", mode });
});
sshMode.addEventListener("change", () => {
  const mode = sshMode.value;
  if (uiBusy) return;
  if (mode !== "allow" && mode !== "deny" && mode !== "profile") return;
  vscode.postMessage({ type: "set_ssh_policy", mode });
});
profileMode.addEventListener("change", () => {
  const name = profileMode.value;
  if (uiBusy || profileSwitching || !name || name === activeProfile) return;
  profileSwitching = true;
  refreshControls();
  vscode.postMessage({ type: "select_profile", name });
});
fileInput.addEventListener("change", () => {
  const files = fileInput.files;
  if (files) for (let i = 0; i < files.length; i++) void ingestFile(files[i]!);
  fileInput.value = "";
});

// Transfer user text (and any attached images) to the host once and lock the
// composer until turn_done. An image-only message with no prose is allowed.
function submit(): void {
  const text = input.value.trim();
  if ((!text && attachmentCount() === 0) || input.disabled) return;
  const images = takeAttachments();
  input.value = "";
  closeSlashMenu();
  // Do NOT touch the busy state here. The previous version called
  // setBusy(false) to work around the input being disabled, and in doing so
  // HID THE STOP BUTTON: queueing a message lost the ability to halt the
  // running turn. The webview gate caught it. The input is now already live
  // and no workaround is needed.
  const queued = uiBusy;
  // First message: Stop is armed immediately, as before. Queued message: do
  // NOT touch the state, because the running turn is still alive and Stop
  // must stay pointed at it. The previous version called setBusy(false) to
  // work around the disabled input, and so hid Stop: whoever queued a message
  // lost the way to halt the turn.
  if (!queued) setBusy(true);
  // Sending is the reader asking to see the answer: whatever pane is up — the
  // starting page, or a list they were still looking at — the conversation
  // takes the space now, and not when the host gets around to echoing back.
  if (mainPane !== "log") setMainPane("log");
  // Sending is a request to watch the answer: follow the tail again.
  pinToTail();
  vscode.postMessage({ type: "user_message", text, images });
  if (queued) {
    queuedMessageCount++;
    updateSendButton();
  }
}
send.addEventListener("click", submit);
input.addEventListener("keydown", (e) => {
  if (slashMenuKey(e)) return;
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submit(); }
});
input.addEventListener("input", () => updateSlashMenu());
input.addEventListener("blur", () => closeSlashMenu());
// Stop asks the host to cancel; the composer unlocks only on turn_done,
// so an already-running tool still reports its verified outcome first.
stopBtn.addEventListener("click", () => {
  if (stopBtn.disabled) return;
  stopBtn.disabled = true;
  vscode.postMessage({ type: "cancel_turn" });
  // Clear queued messages on explicit stop.
  queuedMessageCount = 0;
  updateSendButton();
});

/**
 * The answer to a slash command: a card in the log, outside the transcript. It
 * is not part of the conversation and the model never sees it.
 */
function renderCommandOutput(title: string, text: string, ok: boolean): void {
  const box = document.createElement("div");
  box.className = `command-output${ok ? "" : " err"}`;
  const head = document.createElement("div");
  head.className = "co-title";
  head.textContent = title;
  const body = document.createElement("pre");
  body.textContent = text;
  box.append(head, body);
  log.appendChild(box);
  followTail();
}

/** /new and /profile: the same requests the ＋ button and the profile selector make. */
function runCommandAction(m: AnyRecord): void {
  if (m.action === "mirror_toggle") {
    vscode.postMessage({ type: "mirror_toggle" });
    return;
  }
  if (m.action === "new_chat") {
    if (profileSwitching) return;
    vscode.postMessage({ type: "new_chat" });
    return;
  }
  if (m.action !== "select_profile") return;
  const names = Array.from(profileMode.options).map((option) => option.value).filter(Boolean);
  const name = typeof m.name === "string" ? m.name : "";
  if (!name) {
    renderCommandOutput(
      "Profiles",
      [...names.map((n) => `${n === activeProfile ? "*" : " "} ${n}`), "", "/profile <name> switches, keeping the conversation."].join("\n"),
      true,
    );
    return;
  }
  if (!names.includes(name)) {
    renderCommandOutput("Profiles", `No profile named "${name}". Profiles: ${names.join(", ")}`, false);
    return;
  }
  if (name === activeProfile) {
    renderCommandOutput("Profiles", `"${name}" is already the active profile.`, true);
    return;
  }
  if (uiBusy || profileSwitching) {
    renderCommandOutput("Profiles", "The profile can change when the current turn ends.", false);
    return;
  }
  profileMode.value = name;
  profileSwitching = true;
  refreshControls();
  vscode.postMessage({ type: "select_profile", name });
}

const PERMISSION_TITLES: Record<ChatPermissionMode, string> = {
  profile: "Permissions for this chat: what the profile says",
  ask: "Ask before commands and review verified edits; configured denies still win",
  allow: "Commands and verified edits are approved for this chat; configured denies still win",
  deny: "No file writes, terminal, MCP or delegation in this chat; reading still works",
};

function updateComposerInfo(): void {
  // The mode by its name, and for Profile what the profile says: "profile"
  // alone would not tell a chat that asks from one that does not.
  const permission =
    activePermissionMode === "allow"
      ? "allow: approve for me"
      : activePermissionMode === "profile"
        ? `profile: writes ${activeEffective.files}, terminal ${activeEffective.terminal}`
        : activePermissionMode;
  const identity = [activeProfile, activeModel].filter(Boolean).join(" · ");
  // An admitted SSH transport is the one relaxation a reader must never have
  // to guess at, so it is stated in the composer line whenever it is on.
  const ssh = activeSshPolicy === "allow" ? " — ssh allowed" : "";
  const remote = remoteLabel ? `remote: ${remoteLabel} · ` : "";
  composerInfo.textContent = `${remote}${identity || "LocalHarness"} — ${permission}${ssh}`;
}

/**
 * Adopt the host's image verdict. Applied before the connection branch: a
 * remote endpoint whose probe failed still knows whether the profile declared
 * vision, and withdrawing the composer's paste over an unrelated connection
 * error would be a lie about the model, not about the link.
 */
function applyImageCapability(m: AnyRecord): void {
  if (typeof m.supportsImages !== "boolean") return;
  supportsImages = m.supportsImages;
  if (!imageAttachmentAllowed()) resetImageDrop();
  applyComposerMenuState(composerMenuState(menuInputs()));
  input.placeholder = supportsImages
    ? "Ask anything — '@' adds a file, paste or drop an image"
    : "Ask anything — '@' adds a file (text-only)";
}

/**
 * Whether the active chat reaches the disk, as the host last reported it.
 * Shown as one more pill in the topbar; absent while recording was never
 * configured and the chat is written, as before recording could be turned off.
 */
let recordingState: { text: string; title: string; warn: boolean } | undefined;

let recordingPill: HTMLElement | undefined;

function appendRecordingPill(): void {
  recordingPill?.remove();
  recordingPill = undefined;
  if (!recordingState) return;
  recordingPill = pill(recordingState.text, recordingState.warn ? "err" : undefined);
  recordingPill.title = recordingState.title;
  statusArea.appendChild(recordingPill);
}

/**
 * The mirror's badge: one pill naming the hub the copy is going to, for as long
 * as it is going. It sits with the other status pills and is re-appended every
 * time the status handler rebuilds that row, so a refresh of the model line can
 * never hide the fact that this chat is leaving the machine. Off, there is no
 * pill: a switch that is not on does not ask to be read.
 */
let mirrorPill: HTMLElement | undefined;

function mirrorBadgeTitle(): string {
  const where = mirrorHostLabel
    ? `${mirrorHub} as "${mirrorHostLabel}"`
    : mirrorHub;
  const scope = mirrorRedacts
    ? "Credentials are masked before sending."
    : "Credentials are NOT masked: the copy holds the transcript as recorded.";
  const mailbox = !mirrorTakesText
    ? "This machine is not taking text right now: the hub refuses it (+ → Text from the viewer opens the mailbox)."
    : mirrorWaiting > 0
      ? `${mirrorWaiting} message(s) from a viewer are waiting.`
      : "A viewer can leave text: it arrives in the message box as a draft and is sent only if you press Send.";
  return [
    `Copying this chat to ${where}.`,
    "The model, the tools and the approvals run here; nothing that device sends runs anything.",
    mailbox,
    scope,
    "The hub keeps the copy with its own storage settings, for as long as its retention lasts.",
    "\"+\" → Mirror this chat stops copying.",
  ].join(" ");
}

function appendMirrorPill(): void {
  mirrorPill?.remove();
  mirrorPill = undefined;
  if (!mirroring || mirrorHub === "") return;
  // The waiting count rides on the badge rather than on a toast: a message that
  // scrolled past while nobody was looking has to still be there when they look up.
  mirrorPill = pill(
    mirrorWaiting > 0 ? `→ ${mirrorHub} · ${mirrorWaiting} waiting` : `→ ${mirrorHub}`,
    "mirror",
  );
  mirrorPill.title = mirrorBadgeTitle();
  statusArea.appendChild(mirrorPill);
}

/** The host's report on the mirror: on or off, where it goes, and the mailbox. */
function applyMirrorState(m: AnyRecord): void {
  mirroring = m.enabled === true;
  mirrorHub = typeof m.hubUrl === "string" ? m.hubUrl : "";
  mirrorHostLabel = typeof m.host === "string" ? m.host : "";
  mirrorRedacts = m.redact === true;
  mirrorTakesText = m.acceptsInput === true;
  const waiting = Number(m.waiting);
  mirrorWaiting = Number.isSafeInteger(waiting) && waiting > 0 ? waiting : 0;
  appendMirrorPill();
  // The menu items are the way back out of both switches, so their second lines
  // have to say what is on and where, not keep offering to switch something on.
  applyComposerMenuState(composerMenuState(menuInputs()));
}

/**
 * Text a viewer left, written into the composer and sent nowhere.
 *
 * It goes where a person reads it, and stops there: no send, no queue, no tool.
 * What was already typed stays on top, because a viewer's note must not swallow a
 * message half-written here — the two are joined by a blank line and the owner
 * decides what becomes of either. The words are kept exactly as they arrived: a
 * draft that quietly corrected itself would not be the message anyone read.
 *
 * The ack counts what the host handed over, not what survived the trim: the host
 * takes the oldest that many out of its inbox, and a mismatch would leave a real
 * message behind while discarding a blank one.
 */
function applyViewerText(texts: readonly string[]): void {
  if (texts.length === 0) return;
  const readable = texts.map((text) => text.trim()).filter((text) => text !== "");
  const draft = input.value.trim();
  if (readable.length > 0) {
    input.value = draft === "" ? readable.join("\n\n") : `${draft}\n\n${readable.join("\n\n")}`;
  }
  composerInfo.textContent =
    (readable.length === 1
      ? "A message from the other device is in the box"
      : `${readable.length} messages from the other device are in the box`) +
    " — nothing is sent until you press Send";
  vscode.postMessage({ type: "viewer_text_ack", count: texts.length });
}

function applyRecordingState(m: AnyRecord): void {
  recordingState =
    m.visible === true
      ? {
          text: m.recording === true ? "● recording" : "○ not recorded",
          title: typeof m.text === "string" ? m.text : "",
          warn: m.recording !== true && typeof m.held === "number" && m.held > 0,
        }
      : undefined;
  appendRecordingPill();
}

/** Reflect a server/connection status report in the topbar and composer. */
function renderStatus(m: AnyRecord): void {
  statusArea.replaceChildren();
  // The dot in front of the status (CSS) follows this attribute.
  statusArea.dataset.state = m.ok ? "ok" : "err";
  applyImageCapability(m);
  if (!m.ok) {
    const err = pill(m.text || "connection error", "err");
    if (m.detail) err.title = m.detail;
    statusArea.appendChild(err);
    if (m.inlineApiKey === true) {
      const warning = pill("API key is stored in config", "err");
      warning.title = "Rotate the exposed key, then use model.apiKeyEnv instead of apiKey";
      statusArea.appendChild(warning);
    }
    appendRecordingPill();
    // A copy still leaves even when the endpoint is down, so the badge survives
    // this row being rebuilt as much as it does the healthy one.
    appendMirrorPill();
    return;
  }
  if (m.model) statusArea.appendChild(pill(m.model, "model"));
  if (m.profile && m.profile !== m.model) statusArea.appendChild(pill(m.profile));
  if (m.modelListed === false) {
    const warning = pill("model not listed by endpoint", "err");
    warning.title = m.reportedModel
      ? `Configured ${m.model}; endpoint first reported ${m.reportedModel}`
      : `Configured ${m.model}; endpoint did not list it`;
    statusArea.appendChild(warning);
  }
  if (m.inlineApiKey === true) {
    const warning = pill("API key is stored in config", "err");
    warning.title = "Rotate the exposed key, then use model.apiKeyEnv instead of apiKey";
    statusArea.appendChild(warning);
  }
  if (m.contextSize) {
    const ctx = pill(`${Math.round(m.contextSize / 1000)}K context`);
    ctx.title = `n_ctx ${fmt(m.contextSize)}`;
    statusArea.appendChild(ctx);
  }
  if (m.model) activeModel = m.model;
  if (m.profile) activeProfile = m.profile;
  updateComposerInfo();
  if (m.text && !m.model) statusArea.appendChild(pill(m.text));
  appendRecordingPill();
  appendMirrorPill();
}

window.addEventListener("message", (e) => {
  const m = (e as MessageEvent).data as AnyRecord;
  // The starting page yields to anything real this chat produces, whatever
  // order the host's messages arrive in: it must never sit on top of output.
  if (CHAT_CONTENT_MESSAGES.has(m.type)) showChatContent();
  switch (m.type) {
    case "status":
      renderStatus(m);
      break;
    case "chat_commands":
      setSlashCommands(m.commands);
      break;
    case "command_output":
      renderCommandOutput(String(m.title ?? ""), String(m.text ?? ""), m.ok !== false);
      break;
    case "command_action":
      runCommandAction(m);
      break;
    case "recording_state":
      applyRecordingState(m);
      break;
    case "mirror_state":
      applyMirrorState(m);
      break;
    case "viewer_text": {
      const texts = Array.isArray(m.texts) ? m.texts.filter((text): text is string => typeof text === "string") : [];
      applyViewerText(texts);
      break;
    }
    case "permission_state":
      if (isChatPermissionMode(m.mode)) {
        activePermissionMode = m.mode;
        if (m.effective && typeof m.effective.files === "string" && typeof m.effective.terminal === "string") {
          activeEffective = { files: m.effective.files, terminal: m.effective.terminal };
        }
        permissionMode.value = m.mode;
        // "Allow" is coloured in the composer: it is the mode that runs
        // commands without asking, and it should not look like the default.
        permissionMode.dataset.mode = m.mode;
        permissionMode.disabled = false;
        permissionMode.title = PERMISSION_TITLES[m.mode];
        updateComposerInfo();
      }
      break;
    case "ssh_state":
      if (m.mode === "allow" || m.mode === "deny" || m.mode === "profile") {
        sshMode.value = m.mode;
      }
      activeSshPolicy = m.sshPolicy === "allow" ? "allow" : "blocked";
      sshMode.title = activeSshPolicy === "allow"
        ? "SSH, SCP and SFTP commands are admitted in this chat"
        : "SSH, SCP and SFTP commands are rejected in this chat";
      updateComposerInfo();
      break;
    case "profile_state": {
      const profiles = Array.isArray(m.profiles) ? m.profiles : [];
      profileMode.replaceChildren();
      for (const profile of profiles) {
        if (!profile || typeof profile.name !== "string") continue;
        const option = document.createElement("option");
        option.value = profile.name;
        option.textContent = profile.name;
        option.title = profile.name;
        profileMode.appendChild(option);
      }
      if (typeof m.active === "string") {
        activeProfile = m.active;
        profileMode.value = m.active;
      }
      profileSwitching = false;
      refreshControls();
      profileMode.title = `Current model: ${activeProfile || "unknown"}. Switching preserves the conversation.`;
      updateComposerInfo();
      break;
    }
    case "chat_state":
      // What the chat on screen holds: nothing → the starting page, which
      // offers the recent chats and the first message; something → the
      // conversation. The host posts it last in every navigation, so the page
      // never flashes over a history that is being redrawn.
      if (m.untouched === true) {
        setMainPane("welcome");
        vscode.postMessage({ type: "list_chats" });
      } else {
        setMainPane("log");
      }
      break;
    case "chat_mode":
      chatReadOnly = m.readOnly === true;
      if (chatReadOnly) {
        input.placeholder = m.reason || "Read-only legacy audit";
      }
      refreshControls();
      break;
    case "approval_requested":
      transcriptRenderer.onApprovalRequested(m);
      break;
    case "files_selected": {
      const paths = Array.isArray(m.paths)
        ? m.paths.filter((path: unknown) => typeof path === "string")
        : [];
      const mentions = paths.map((path: string) =>
        /\s/u.test(path) ? `@{${path}}` : `@${path}`
      );
      if (mentions.length) {
        input.value = `${input.value.trimEnd()}${input.value.trim() ? " " : ""}${mentions.join(" ")}`;
        input.focus();
      }
      break;
    }
    case "remote_state":
      // Remote mode: one line under the top bar that does not go away, so the
      // reader always knows the files and terminal are another machine's.
      remoteLabel = typeof m.label === "string" ? m.label : "";
      remoteBanner.textContent = typeof m.text === "string" ? m.text : `remote: ${remoteLabel}`;
      remoteBanner.dataset.state = typeof m.state === "string" ? m.state : "";
      remoteBanner.hidden = remoteLabel === "";
      updateComposerInfo();
      break;
    case "draft_returned":
    case "image_unsupported":
      input.value = typeof m.draftText === "string" ? m.draftText : "";
      replaceAttachments(m.images);
      el("banner", m.text || "This server does not support image input.");
      break;
    case "turn_started":
      // Turns the host started itself bypass the
      // composer's submit; this is their busy announcement, and it is what
      // arms the Stop button for them.
      setBusy(true);
      // If a turn starts while the indicator is lit, a queued message is what
      // is starting: decrement by one. Zeroing it on turn_done was wrong with
      // more than one message waiting, because the first one to finish shut
      // off the count for the others.
      if (queuedMessageCount > 0) {
        queuedMessageCount -= 1;
        updateSendButton();
      }
      break;
    case "generation_started":
      transcriptRenderer.onGenerationStarted(m.contextSize);
      break;
    case "prompt_progress":
      transcriptRenderer.onPromptProgress(m.progress);
      break;
    case "generation_progress":
      transcriptRenderer.onGenerationProgress(m.metrics);
      break;
    case "mcp_progress":
      transcriptRenderer.onToolProgress(m);
      break;
    case "process_output":
      transcriptRenderer.onToolProgress(m);
      break;
    case "review_requested":
      transcriptRenderer.onReviewRequested(m);
      break;
    case "remote_changes":
      transcriptRenderer.onRemoteChanges(m);
      break;
    case "review_resolved":
      if (typeof m.reviewId === "string") {
        transcriptRenderer.onDecisionResolved(m.reviewId, m.decision);
      }
      break;
    case "approval_resolved":
      if (typeof m.approvalId === "string") {
        transcriptRenderer.onApprovalResolved(m.approvalId, m.decision);
      }
      break;
    case "delta":
      transcriptRenderer.onDelta(m.text);
      break;
    case "reasoning_delta":
      transcriptRenderer.onReasoningDelta(m.text);
      break;
    case "context":
      transcriptRenderer.onContext(m.attached, m.skipped);
      break;
    case "event":
      transcriptRenderer.onEvent(m.event);
      observeArtifactEvent(m.event);
      // `uiBusy` is what tells a plan the model is filing now from the same
      // events replayed when a chat is reopened: only the first may move the
      // reader's view by opening the dropdown.
      observePlanEvent(m.event, uiBusy);
      break;
    case "chat_reset":
      resetChat();
      break;
    case "chat_list":
      // The same list answers two different questions: the full one in the
      // panel, the last few on the starting page.
      if (mainPane === "chats") renderChatList(m.chats);
      else if (mainPane === "welcome") renderWelcomeChats(m.chats);
      updateBackgroundIndicator(m.background);
      break;
    case "background_activity":
      updateBackgroundIndicator(m);
      if (mainPane !== "log") vscode.postMessage({ type: "list_chats" });
      break;
    case "queue_state":
      queuedMessageCount = Number.isInteger(m.count) && m.count >= 0 ? m.count : 0;
      updateSendButton();
      break;
    case "turn_done":
      transcriptRenderer.onTurnDone();
      setBusy(false);
      break;
    case "session_cost": {
      transcriptRenderer.onSessionCost(m.text);
      break;
    }
  }
});

function updateBackgroundIndicator(value: AnyRecord | undefined): void {
  const running = Number(value?.running) || 0;
  const unread = Number(value?.unread) || 0;
  const attention = Number(value?.attention) || 0;
  const total = Number(value?.total) || Math.max(running, unread, attention);
  chatsBtn.textContent = total > 0 ? `☰ ${total}` : "☰";
  chatsBtn.title = attention > 0
    ? `${attention} background chat(s) need approval`
    : running > 0
      ? `${running} background chat(s) running`
      : unread > 0
        ? `${unread} background chat(s) updated`
        : "Chat history";
}
// At bootstrap the chat on screen holds nothing, so the starting page is what
// the reader gets: claim the space (the HTML ships it, this keeps the renderer
// agreeing with it whatever the shell says) and ask for the recent chats that
// make the choice real.
setMainPane("welcome");
vscode.postMessage({ type: "list_chats" });
vscode.postMessage({ type: "webview_ready" });
