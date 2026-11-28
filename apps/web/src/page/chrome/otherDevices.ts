/**
 * The chats that run on OTHER machines, read from this hub.
 *
 * A mirrored chat is a copy, and the page treats it as one. The owner — the
 * laptop or server where the agent actually runs — pushed its transcript events
 * here (see `host/mirrorStore.ts`); this module lists them in the sidebar and
 * opens one in a dialog with no approval card, no stop button and no control of
 * any kind, because the hub has no route that would act on a copy. Steering a
 * chat from two places at once is how a conversation gets ruined; watching it
 * from a phone is not.
 *
 * The one thing the pane may send is text, and it is worth being exact about
 * what that is: the box posts into the owner's mailbox, where the words wait. It
 * runs nothing, approves nothing and interrupts nothing. The owner's machine
 * decides whether to pick the text up at all — `/remote input off` closes the
 * mailbox, and the box goes away with it — and a person there is who puts it
 * into the chat. The line under the box says exactly this, because a text box
 * inside a chat window otherwise reads as "this chat will do what I type".
 *
 * Three things keep the open pane honest:
 *
 *   - it renders the snapshot `GET /api/mirror/<id>/events` returns, and then only
 *     the batches whose index continues that snapshot. A batch that does not
 *     line up — a reconnect, a hub restart, a missed frame — is not patched in:
 *     the whole copy is re-read, the same convergence the live log uses on a
 *     bootstrap;
 *   - `mirror_chats` restates the list, so a chat that appeared or was
 *     forgotten is right without a poll. Going quiet is the one change no
 *     message announces — nothing arrives when an owner stops talking — so the
 *     list is read again once a minute while it has rows to show;
 *   - everything drawn is text or Markdown built by the renderer. Model output
 *     from another machine is as untrusted as model output from this one.
 *
 * What it shows is the subset of transcript events that reads as a conversation:
 * the messages, the tool calls with their outcome, and the few status events a
 * reader would misinterpret as a stall, and the recorded reasoning as a closed
 * block. Metrics, reasoning deltas and profile changes are in the copy and
 * deliberately not on the screen: they describe the owner's runtime, not what
 * is happening.
 */
import { renderMarkdown } from "@localharness/markdown";
import { api, errorCode } from "../core/api.js";
import {
  closeMirrorButton,
  mirrorDialog,
  mirrorDialogTitle,
  mirrorInput,
  mirrorLog,
  mirrorMeta,
  mirrorsList,
  mirrorsPanel,
  mirrorSendButton,
  mirrorSendForm,
  mirrorSendState,
} from "../core/dom.js";
import { currentLocale, t } from "../core/preferences.js";
import type { AnyRecord } from "../core/state.js";
import { errorMessage, markdownHooks, showToast } from "../core/ui.js";
import { contextHandoffText, recordedReasoningNode } from "../conversation/transcript.js";
import { closeDrawerOnPhone } from "./sidebar.js";

/** One tool card of the open copy, so its result can update the card it belongs to. */
const openCards = new Map<string, { card: HTMLElement; state: HTMLElement }>();

/** The mirrored chats this hub last reported. */
let rows: AnyRecord[] = [];
/** The copy open in the dialog, the index its pane is caught up to, and its host. */
let openId = "";
let openNext = 0;
let openHost = "";
/** What the hub last said about the open copy, so its line can be restated. */
let openChat: AnyRecord = {};
/** Whether the owner of the open copy takes text, and how many wait there. */
let openAccepts = false;
let openPending = 0;
/** One send at a time: a second click while one is in flight does nothing. */
let sending = false;
/** One re-read at a time; a gap that arrives during it is coalesced into another. */
let reloadTimer: number | undefined;

/**
 * How often the list is read again while it shows something. `live` and "last
 * heard" are computed by the hub, and an owner that goes quiet sends nothing
 * that would tell the page: without this a row stays "live" until the next
 * batch of some other chat restates the list.
 */
export const MIRROR_LIST_REFRESH_MS = 60_000;

/** Coarse age, for the row of a copy that has gone quiet. */
function relativeTime(iso: string): string {
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return "";
  const minutes = Math.floor((Date.now() - then) / 60_000);
  if (minutes < 1) return t("justNow");
  if (minutes < 60) return t("minutesAgo", { count: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t("hoursAgo", { count: hours });
  const days = Math.floor(hours / 24);
  return days < 30
    ? t("daysAgo", { count: days })
    : new Date(then).toLocaleDateString(currentLocale() === "it" ? "it-IT" : "en-US");
}

/** `host · workspace · profile · n events`, skipping whatever the owner did not send. */
function originLine(chat: AnyRecord): string {
  const parts: string[] = [];
  if (typeof chat.workspace === "string" && chat.workspace !== "") parts.push(chat.workspace);
  if (typeof chat.profile === "string" && chat.profile !== "") parts.push(chat.profile);
  if (Number.isFinite(Number(chat.stored))) parts.push(t("mirrorEvents", { count: Number(chat.stored) }));
  return parts.join(" · ");
}

/** How many messages the owner has not picked up yet; 0 when the hub said nothing. */
function pendingOf(chat: AnyRecord): number {
  const value = Number(chat.pending);
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

/** The line under the title, with the waiting count only when there is one. */
function metaLine(chat: AnyRecord): string {
  const base = originLine(chat);
  const pending = pendingOf(chat);
  return pending > 0 ? `${base} · ${t("mirrorPending", { count: pending })}` : base;
}

function clip(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/**
 * Restate the line under the title with the count this pane currently believes.
 *
 * The hub's next `mirror_chats` will say the same thing a moment later — it
 * publishes the list on every message queued and picked up — but a viewer who has
 * just left a note should not see a count that ignores it, and a viewer whose
 * note was picked up should not keep seeing one that counts it.
 */
function renderMeta(): void {
  mirrorMeta.textContent = metaLine({ ...openChat, pending: openPending });
}

// ── the list in the sidebar ──────────────────────────────────────────────

function rowNode(chat: AnyRecord): HTMLElement {
  const item = document.createElement("div");
  item.className = "mirror-item";
  item.setAttribute("role", "button");
  item.tabIndex = 0;

  const dot = document.createElement("i");
  dot.className = `mirror-dot${chat.live ? " live" : ""}`;

  const text = document.createElement("span");
  text.className = "mirror-text";
  const label = document.createElement("span");
  label.className = "mirror-title";
  const title = typeof chat.title === "string" && chat.title !== "" ? chat.title : t("untitledChat");
  label.textContent = title;
  label.title = title;
  const when = document.createElement("span");
  when.className = "mirror-when";
  when.textContent = chat.live
    ? t("mirrorLive")
    : t("mirrorLastSeen", { when: relativeTime(String(chat.lastSeenAt ?? "")) });
  text.append(label, when);
  // A message the owner has not read yet belongs on the row: it is the one thing
  // a viewer left, and the row is where you come back to look for the chat.
  const waiting = pendingOf(chat);
  if (waiting > 0) {
    const pending = document.createElement("span");
    pending.className = "mirror-pending";
    pending.textContent = t("mirrorPending", { count: waiting });
    text.appendChild(pending);
  }

  // The badge is the machine, not the chat: several copies can come from one
  // host and the row's title is what tells them apart.
  const badge = document.createElement("span");
  badge.className = "mirror-badge";
  badge.textContent = String(chat.host ?? "");
  badge.title = originLine(chat);

  item.append(dot, text, badge);
  const open = (): void => {
    closeDrawerOnPhone();
    void openMirror(String(chat.id ?? ""));
  };
  item.addEventListener("click", open);
  item.addEventListener("keydown", (event) => {
    if (event.target !== item) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      open();
    }
  });
  return item;
}

function renderList(): void {
  mirrorsPanel.hidden = rows.length === 0;
  mirrorsList.replaceChildren(...rows.map(rowNode));
}

/**
 * Re-read the list of mirrored chats.
 *
 * A failure is silent: a hub started without `--mirror-token-file` has no
 * `/api/mirror` route at all, and the section that never appears is the correct
 * answer for it — the same as a sidebar with no artifacts.
 */
export async function refreshMirrors(): Promise<void> {
  let payload: AnyRecord;
  try {
    payload = await api("/api/mirror");
  } catch {
    return;
  }
  rows = Array.isArray(payload.chats) ? payload.chats : [];
  renderList();
  noteIfGone();
  refreshOpenMailbox();
}

/** The copy open in the dialog is no longer on the hub: say so, and stop following it. */
function noteIfGone(): void {
  if (openId === "" || rows.some((row) => String(row.id ?? "") === openId)) return;
  openId = "";
  openChat = {};
  openAccepts = false;
  openPending = 0;
  openCards.clear();
  mirrorLog.replaceChildren(noteNode(t("mirrorGone")));
  renderMeta();
  // The mailbox went with the copy: there is no chat to leave text for.
  showComposer(true);
}

// ── the read-only pane ───────────────────────────────────────────────────

function noteNode(text: string): HTMLElement {
  const node = document.createElement("p");
  node.className = "mirror-note";
  node.textContent = text;
  return node;
}

function bubble(asUser: boolean, who: string): { node: HTMLElement; body: HTMLElement } {
  const node = document.createElement("div");
  node.className = `mirror-msg${asUser ? " user" : ""}`;
  const label = document.createElement("span");
  label.className = "mirror-who";
  label.textContent = who;
  const body = document.createElement("div");
  node.append(label, body);
  return { node, body };
}

function toolCard(request: AnyRecord): HTMLElement {
  const card = document.createElement("div");
  card.className = "mirror-tool";
  const head = document.createElement("div");
  const name = document.createElement("span");
  name.className = "mirror-tool-name";
  name.textContent = String(request.name ?? t("mirrorTool"));
  const state = document.createElement("span");
  state.textContent = ` · ${t("mirrorToolRunning")}`;
  head.append(name, state);
  card.appendChild(head);
  const args = safeJson(request.arguments);
  if (args !== "") {
    const pre = document.createElement("pre");
    pre.textContent = clip(args, 800);
    card.appendChild(pre);
  }
  if (typeof request.callId === "string") openCards.set(request.callId, { card, state });
  return card;
}

function safeJson(value: unknown): string {
  if (value === undefined) return "";
  try {
    const text = JSON.stringify(value);
    return text === undefined || text === "{}" ? "" : text;
  } catch {
    return "";
  }
}

/**
 * Draw one mirrored transcript event, or nothing.
 *
 * A tool result whose card is not on screen — because the pane was opened after
 * the call was proposed — still says what ended, rather than leaving a silence
 * the reader fills in with a guess.
 */
function renderEvent(event: AnyRecord): HTMLElement | undefined {
  switch (event.type) {
    case "user_message": {
      const { node, body } = bubble(true, openHost);
      body.textContent = typeof event.text === "string" ? event.text : "";
      const images = Array.isArray(event.images) ? event.images.length : 0;
      if (images > 0) body.appendChild(document.createTextNode(`\n${t("mirrorImages", { count: images })}`));
      return node;
    }
    case "image_request": {
      const { node, body } = bubble(true, openHost);
      body.textContent = typeof event.prompt === "string" ? event.prompt : "";
      return node;
    }
    // Recorded only where the owner's profile says `transcripts.reasoning: true`:
    // closed, like the owner's own page shows it once the thought is over.
    case "assistant_reasoning":
      return recordedReasoningNode(event);
    case "assistant_text": {
      const { node, body } = bubble(false, t("mirrorAssistant"));
      body.className = "markdown";
      renderMarkdown(body, typeof event.text === "string" ? event.text : "", markdownHooks);
      return node;
    }
    case "tool_call_proposed":
      return toolCard(event.request ?? {});
    case "tool_call_finished": {
      const outcome = (event.outcome ?? {}) as AnyRecord;
      const ok = outcome.status === "succeeded";
      const entry = typeof event.callId === "string" ? openCards.get(event.callId) : undefined;
      if (entry === undefined) {
        const card = document.createElement("div");
        card.className = `mirror-tool${ok ? "" : " error"}`;
        card.textContent = `${t("mirrorTool")} · ${ok ? "✓" : t("mirrorToolFailed")}`;
        return card;
      }
      entry.state.textContent = ` · ${ok ? "✓" : t("mirrorToolFailed")}`;
      if (!ok) entry.card.classList.add("error");
      const detail = outcome.error?.message
        ? `${outcome.error.code ?? ""}: ${outcome.error.message}`
        : "";
      if (detail !== "") {
        const pre = document.createElement("pre");
        pre.textContent = clip(detail, 600);
        entry.card.appendChild(pre);
      }
      return undefined;
    }
    case "turn_stopped":
      return noteNode(t("turnStopped", { detail: event.detail ?? event.reason }));
    case "context_handoff":
      return noteNode(contextHandoffText(event));
    case "warning_opened":
      return noteNode(t("workspaceWarning", { message: event.warning?.message ?? t("workspaceWarningFallback") }));
    default:
      return undefined;
  }
}

function nearBottom(): boolean {
  return mirrorLog.scrollHeight - mirrorLog.scrollTop - mirrorLog.clientHeight < 48;
}

function scrollToEnd(): void {
  mirrorLog.scrollTop = mirrorLog.scrollHeight;
}

/** Re-read the open copy, at most once per short window however many gaps arrive. */
function scheduleReload(): void {
  if (openId === "" || reloadTimer !== undefined) return;
  reloadTimer = window.setTimeout(() => {
    reloadTimer = undefined;
    void openMirror(openId);
  }, 250);
}

function setSendState(kind: "" | "ok" | "error", text: string): void {
  mirrorSendState.classList.remove("ok", "error");
  if (kind !== "") mirrorSendState.classList.add(kind);
  mirrorSendState.textContent = text;
}

/**
 * Show the mailbox or hide it.
 *
 * It disappears when the owner is not taking text instead of sitting there
 * disabled: a control that cannot be used invites the reader to find out why, and
 * the answer is on another machine's `/remote input`. What was typed stays, so a
 * mailbox that closes under someone mid-sentence does not eat the message.
 */
function showComposer(clearDraft: boolean): void {
  mirrorSendForm.hidden = !openAccepts;
  if (!clearDraft) return;
  mirrorInput.value = "";
  setSendState("", "");
}

/**
 * Leave text for the machine running this chat, and nothing more.
 *
 * The hub queues it; the owner's client reads it when — and only when — the owner
 * is taking text; a person there decides whether it becomes a message. The box is
 * cleared once the hub has taken the words, never before: a message the hub
 * refused is still the viewer's, and retyping it is a worse failure than losing it.
 */
async function sendViewerText(): Promise<void> {
  const text = mirrorInput.value.trim();
  if (sending || openId === "" || text === "") return;
  sending = true;
  mirrorSendButton.disabled = true;
  setSendState("", t("mirrorSendBusy"));
  try {
    const answer = await api(`/api/mirror/${encodeURIComponent(openId)}/input`, {
      method: "POST",
      body: JSON.stringify({ text }),
    });
    const pending = Number(answer.pending);
    openPending = Number.isSafeInteger(pending) ? pending : openPending + 1;
    mirrorInput.value = "";
    setSendState("ok", t("mirrorSendSent"));
    renderMeta();
  } catch (error) {
    const code = errorCode(error);
    setSendState(
      "error",
      code === "input_refused"
        ? t("mirrorSendRefused")
        : code === "queue_full"
          ? t("mirrorSendFull")
          : t("mirrorSendError", { error: errorMessage(error) }),
    );
  } finally {
    sending = false;
    mirrorSendButton.disabled = false;
  }
}

/** Open one copy, or re-read it: the snapshot is the only rendering path. */
async function openMirror(id: string): Promise<void> {
  let payload: AnyRecord;
  try {
    payload = await api(`/api/mirror/${encodeURIComponent(id)}/events`);
  } catch (error) {
    showToast(errorMessage(error), "error");
    return;
  }
  const chat = (payload.chat ?? {}) as AnyRecord;
  const events = Array.isArray(payload.events) ? payload.events : [];
  const anotherChat = openId !== id;
  openId = id;
  openChat = chat;
  openHost = String(chat.host ?? "");
  openAccepts = chat.acceptsInput === true;
  openPending = pendingOf(chat);
  openCards.clear();
  mirrorDialogTitle.textContent = openHost === "" ? id : openHost;
  renderMeta();
  const nodes: Node[] = [];
  for (const event of events) {
    const node = renderEvent(event);
    if (node !== undefined) nodes.push(node);
  }
  mirrorLog.replaceChildren(...nodes);
  openNext = events.length;
  // A draft belongs to the chat it was written for: opening another copy starts
  // from an empty box, so nothing is ever left in the wrong machine's mailbox.
  showComposer(anotherChat);
  if (!mirrorDialog.open) mirrorDialog.showModal();
  scrollToEnd();
}

/** Keep the open pane's mailbox in step with what the hub now says about it. */
function refreshOpenMailbox(): void {
  if (openId === "") return;
  const chat = rows.find((row) => String(row.id ?? "") === openId);
  if (chat === undefined) return;
  openChat = chat;
  openAccepts = chat.acceptsInput === true;
  openPending = pendingOf(chat);
  renderMeta();
  showComposer(false);
}

// ── wiring and the host's mirror events ──────────────────────────────────

/**
 * Read the list again every `MIRROR_LIST_REFRESH_MS` while it has rows and the
 * page is in view. A hub with no copies is asked nothing more, and neither is
 * one whose page sits in a background tab. Returns the way to stop.
 */
export function followMirrorLiveness(): () => void {
  const timer = window.setInterval(() => {
    if (rows.length === 0 || document.visibilityState === "hidden") return;
    void refreshMirrors();
  }, MIRROR_LIST_REFRESH_MS);
  return () => window.clearInterval(timer);
}

/** Wire the dialog's own control and ask the hub what it is holding. */
export function wireOtherDevices(): void {
  closeMirrorButton.addEventListener("click", () => mirrorDialog.close());
  mirrorSendForm.addEventListener("submit", (event) => {
    // The form would otherwise navigate away from the chat it is leaving a note in.
    event.preventDefault();
    void sendViewerText();
  });
  mirrorInput.addEventListener("keydown", (event) => {
    // Enter leaves the message, Shift+Enter writes a newline: the same split the
    // composer of this host uses, because a two-line note is a normal note.
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    void sendViewerText();
  });
  followMirrorLiveness();
  void refreshMirrors();
}

/** Feed one `mirror_*` message from the event stream. */
export function handleMirrorMessage(message: AnyRecord): void {
  switch (message.type) {
    case "mirror_chats":
      rows = Array.isArray(message.chats) ? message.chats : [];
      renderList();
      noteIfGone();
      // The restatement also carries the mailbox: whether the owner is taking
      // text, and how many notes are still waiting there for them.
      refreshOpenMailbox();
      break;
    case "mirror_reset":
      if (String(message.id ?? "") === openId) scheduleReload();
      break;
    case "mirror_batch": {
      if (String(message.id ?? "") !== openId) return;
      const events = Array.isArray(message.events) ? message.events : [];
      const from = Number(message.from);
      if (!Number.isSafeInteger(from) || from !== openNext) {
        // The pane is not looking at the same sequence the hub is. Patching
        // text in at the wrong place would be worse than a blank moment.
        scheduleReload();
        return;
      }
      const stick = nearBottom();
      for (const event of events) {
        const node = renderEvent(event);
        if (node !== undefined) mirrorLog.appendChild(node);
      }
      openNext += events.length;
      if (stick) scrollToEnd();
      break;
    }
  }
}
