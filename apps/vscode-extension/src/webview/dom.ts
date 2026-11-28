/**
 * The renderer's handles on the HTML shell, plus the primitives every other
 * webview module draws with. Nothing here interprets transcript meaning: these
 * are presentation atoms only.
 *
 * Every node is built with createElement/textContent. Model text can style
 * itself through the markdown renderer but can never become live markup.
 */

declare function acquireVsCodeApi(): { postMessage(message: unknown): void };

export const vscode = acquireVsCodeApi();

export const log = document.getElementById("log")!;
export const logWrap = document.getElementById("logWrap")!;
export const toBottomBtn = document.getElementById("toBottom") as HTMLButtonElement;
export const statusArea = document.getElementById("statusArea")!;
/** Shown only in remote mode: where the chat runs, and whether the link is up. */
export const remoteBanner = document.getElementById("remoteBanner")!;
export const composerInfo = document.getElementById("composerInfo")!;
export const input = document.getElementById("input") as HTMLTextAreaElement;
export const send = document.getElementById("send") as HTMLButtonElement;
export const stopBtn = document.getElementById("stop") as HTMLButtonElement;
export const attachBtn = document.getElementById("attachBtn") as HTMLButtonElement;
export const fileBtn = document.getElementById("fileBtn") as HTMLButtonElement;
export const plusBtn = document.getElementById("plusBtn") as HTMLButtonElement;
export const composerMenu = document.getElementById("composerMenu")!;
export const mentionBtn = document.getElementById("mentionBtn") as HTMLButtonElement;
export const pasteBtn = document.getElementById("pasteBtn") as HTMLButtonElement;
/** The "Remote control" item: mirror this chat to another device or stop it. */
export const remoteBtn = document.getElementById("remoteBtn") as HTMLButtonElement;
/** The "Text from the viewer" item: open or close the mailbox of these chats. */
export const viewerTextBtn = document.getElementById("viewerTextBtn") as HTMLButtonElement;
export const fileHint = document.getElementById("fileHint")!;
export const mentionHint = document.getElementById("mentionHint")!;
export const attachHint = document.getElementById("attachHint")!;
export const pasteHint = document.getElementById("pasteHint")!;
export const remoteHint = document.getElementById("remoteHint")!;
export const viewerTextHint = document.getElementById("viewerTextHint")!;
export const profileMode = document.getElementById("profileMode") as HTMLSelectElement;
export const permissionMode = document.getElementById("permissionMode") as HTMLSelectElement;
export const sshMode = document.getElementById("sshMode") as HTMLSelectElement;
export const fileInput = document.getElementById("fileInput") as HTMLInputElement;
export const thumbs = document.getElementById("thumbs")!;
export const dropHint = document.getElementById("dropHint")!;
export const chatPanel = document.getElementById("chatPanel")!;
/** The starting page: what the tool is, the recent chats, the two ways in. */
export const welcome = document.getElementById("welcome")!;
export const welcomeChats = document.getElementById("welcomeChats")!;
export const welcomeNewBtn = document.getElementById("welcomeNewBtn") as HTMLButtonElement;
export const welcomeOpenBtn = document.getElementById("welcomeOpenBtn") as HTMLButtonElement;
export const chatsBtn = document.getElementById("chatsBtn") as HTMLButtonElement;
export const newChatBtn = document.getElementById("newChatBtn") as HTMLButtonElement;
export const transcriptBtn = document.getElementById("transcriptBtn") as HTMLButtonElement;
/** The plan of the task in hand: its top-bar button and the dropdown it opens. */
export const planBtn = document.getElementById("planBtn") as HTMLButtonElement;
export const planPanel = document.getElementById("planPanel")!;

// --- Scroll anchoring ----------------------------------------------------
// The transcript chases new output only while the reader is already at the
// bottom. Scrolling up during a generation detaches it, so the next delta no
// longer drags the view back down; returning to the bottom — or the ↓ button,
// or sending a message — re-attaches it.
const TAIL_SLACK_PX = 24;
let followingTail = true;

function setFollowingTail(following: boolean): void {
  followingTail = following;
  toBottomBtn.hidden = following;
}

function atTail(): boolean {
  return log.scrollHeight - log.scrollTop - log.clientHeight <= TAIL_SLACK_PX;
}

/** Keep the newest output visible, unless the reader has scrolled away. */
export function followTail(): void {
  if (followingTail) log.scrollTop = log.scrollHeight;
}

/** Re-attach and jump — for the reader's own actions (send, ↓, new chat). */
export function pinToTail(): void {
  setFollowingTail(true);
  log.scrollTop = log.scrollHeight;
}

/** Wire the reader's own gestures to the follow decision; called once. */
export function watchTailScrolling(): void {
  // A wheel or touch gesture detaches immediately: the scroll event it produces
  // can land after the next delta has already re-pinned the view, which is
  // exactly what made scrolling up mid-generation impossible.
  log.addEventListener("wheel", (e) => {
    if (e.deltaY < 0) setFollowingTail(false);
  }, { passive: true });
  log.addEventListener("touchmove", () => setFollowingTail(false), { passive: true });
  // Scrollbar drags and keyboard paging arrive here; being at the bottom again
  // is the single condition for following the tail.
  log.addEventListener("scroll", () => setFollowingTail(atTail()), { passive: true });
  toBottomBtn.addEventListener("click", pinToTail);
}

/**
 * Create an append-only visual row. Rendering follows the transcript stream;
 * this helper never assigns semantic success or failure on its own.
 */
export function el(cls: string, text: string, parent?: HTMLElement): HTMLElement {
  const node = document.createElement("div");
  node.className = cls;
  if (node.classList.contains("assistant")) {
    node.dataset.messageRole = "assistant";
    node.dataset.aiGenerated = "true";
    node.setAttribute("aria-label", "AI-generated assistant message");
  }
  node.textContent = text;
  (parent || log).appendChild(node);
  followTail();
  return node;
}

export function pill(text: string, cls?: string): HTMLElement {
  const span = document.createElement("span");
  span.className = `pill${cls ? ` ${cls}` : ""}`;
  span.textContent = text;
  return span;
}

export function fmt(n: number): string {
  return n.toLocaleString("en-US");
}
