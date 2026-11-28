/**
 * The sidebar: a column on a wide screen, a drawer on a phone, and the chat
 * history it holds.
 *
 * The history is the transcripts the host can see, so the list can never
 * disagree with the audit log; titles come from user messages and are drawn
 * as text.
 */
import { icon } from "@localharness/markdown";
import type { StringKey } from "../i18n.js";
import { api } from "../core/api.js";
import {
  historyList,
  historySearch,
  sidebarBackdrop,
  sidebarClose,
  sidebarReopen,
  sidebarToggle,
} from "../core/dom.js";
import { ICON } from "../core/icons.js";
import { currentLocale, t } from "../core/preferences.js";
import { type AnyRecord, session } from "../core/state.js";
import { errorMessage, showToast } from "../core/ui.js";
import { renderBootstrapFromHost } from "../conversation/hostEvents.js";
import { stopSpeaking } from "../conversation/speaker.js";

export function setSidebarCollapsed(collapsed: boolean, persist = true): void {
  document.body.classList.toggle("sidebar-collapsed", collapsed);
  sidebarToggle.setAttribute("aria-expanded", String(!collapsed));
  sidebarReopen.setAttribute("aria-expanded", String(!collapsed));
  sidebarReopen.setAttribute("aria-hidden", String(!collapsed));
  sidebarToggle.title = collapsed ? t("showSidebar") : t("hideSidebar");
  if (!persist) return;
  try {
    window.localStorage.setItem("localharness.sidebarCollapsed", collapsed ? "1" : "0");
  } catch {
    // Storage is presentation-only; a restrictive browser can safely refuse it.
  }
}

const narrowViewport = window.matchMedia("(max-width: 760px)");

/** Open or close the sidebar as it was left, and wire its controls. */
export function wireSidebar(): void {
  let initialSidebarCollapsed = narrowViewport.matches;
  try {
    const storedSidebar = window.localStorage.getItem("localharness.sidebarCollapsed");
    // A phone always opens onto the conversation: a drawer left open last time
    // would cover the chat on every load.
    if (storedSidebar !== null && !narrowViewport.matches) initialSidebarCollapsed = storedSidebar === "1";
  } catch {
    // Keep the viewport-derived default.
  }
  setSidebarCollapsed(initialSidebarCollapsed, false);
  sidebarToggle.addEventListener("click", () => {
    setSidebarCollapsed(!document.body.classList.contains("sidebar-collapsed"));
  });
  sidebarClose.addEventListener("click", () => setSidebarCollapsed(true));
  sidebarReopen.addEventListener("click", () => setSidebarCollapsed(false));
  sidebarBackdrop.addEventListener("click", () => setSidebarCollapsed(true));
  // Crossing into phone width turns the sidebar into a drawer over the chat; it
  // starts closed there, as it does on a phone's first load.
  narrowViewport.addEventListener?.("change", (event) => {
    if (event.matches) setSidebarCollapsed(true, false);
  });
  historySearch.addEventListener("input", renderHistory);
}

/** On a phone the drawer covers the chat, so any choice made in it closes it. */
export function closeDrawerOnPhone(): void {
  if (narrowViewport.matches) setSidebarCollapsed(true, false);
}

// ── chat history ─────────────────────────────────────────────────────────

let historyChats: AnyRecord[] = [];

/** Coarse, dependency-free age of a chat; exact stamps live in the title. */
function relativeTime(iso: string): string {
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return "";
  const minutes = Math.floor((Date.now() - then) / 60_000);
  if (minutes < 1) return t("justNow");
  if (minutes < 60) return t("minutesAgo", { count: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t("hoursAgo", { count: hours });
  const days = Math.floor(hours / 24);
  return days < 30 ? t("daysAgo", { count: days }) : new Date(then).toLocaleDateString(currentLocale() === "it" ? "it-IT" : "en-US");
}

function historyGroup(iso: string): StringKey {
  const then = new Date(Date.parse(iso));
  if (Number.isNaN(then.getTime())) return "groupOlder";
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const day = new Date(then);
  day.setHours(0, 0, 0, 0);
  const days = Math.round((today.getTime() - day.getTime()) / 86_400_000);
  if (days <= 0) return "groupToday";
  if (days === 1) return "groupYesterday";
  if (days <= 7) return "groupWeek";
  if (days <= 30) return "groupMonth";
  return "groupOlder";
}

/**
 * Redraw the chat list from the transcripts the host can see.
 *
 * A failure is silent on purpose: the history is an aid, and a page that can
 * still hold a conversation must not be interrupted because a directory
 * listing failed. Titles come from user messages, so they are rendered as text.
 */
export async function refreshHistory(): Promise<void> {
  let payload: AnyRecord;
  try {
    payload = await api("/api/chats");
  } catch {
    return;
  }
  if (typeof payload.currentId === "string") session.currentChatId = payload.currentId;
  historyChats = Array.isArray(payload.chats) ? payload.chats : [];
  renderHistory();
}

function renderHistory(): void {
  const query = historySearch.value.trim().toLowerCase();
  const chats = query === ""
    ? historyChats
    : historyChats.filter((chat) => String(chat.title ?? "").toLowerCase().includes(query));
  historyList.replaceChildren();
  if (chats.length === 0) {
    const empty = document.createElement("p");
    empty.className = "history-empty";
    empty.textContent = query === "" ? t("noChats") : t("noMatches");
    historyList.appendChild(empty);
    return;
  }
  let group: StringKey | undefined;
  for (const chat of chats) {
    const id = String(chat.id ?? "");
    // A transcript with no user message yet is titled by its file name; that
    // is an id, not a title, and it reads like one.
    const rawTitle = String(chat.title ?? "");
    // Markdown markers at the start of a first message (a pasted "## Title")
    // are formatting, not words.
    const cleanTitle = rawTitle.replace(/^(?:\s*(?:#{1,6}|>|[-*+]|\d+[.)])\s+)+/, "").trim();
    const title = cleanTitle === "" || rawTitle === id || /^\d{4}-\d{2}-\d{2}T[\d-]+Z/.test(rawTitle)
      ? t("untitledChat")
      : cleanTitle;
    const chatGroup = historyGroup(String(chat.lastModified ?? ""));
    if (chatGroup !== group) {
      group = chatGroup;
      const label = document.createElement("div");
      label.className = "history-group-label";
      label.textContent = t(chatGroup);
      historyList.appendChild(label);
    }
    const item = document.createElement("div");
    item.className = "history-item";
    item.setAttribute("role", "button");
    item.tabIndex = 0;
    if (id === session.currentChatId) item.classList.add("current");

    const text = document.createElement("span");
    text.className = "history-text";
    const label = document.createElement("span");
    label.className = "history-title";
    label.textContent = title;
    label.title = title;
    const when = document.createElement("span");
    when.className = "history-when";
    when.textContent = id === session.currentChatId
      ? t("currentChat")
      : relativeTime(String(chat.lastModified ?? ""));
    text.append(label, when);
    item.appendChild(text);

    // The live transcript is not deletable: the host is still appending to it.
    if (id !== session.currentChatId) {
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "history-delete";
      remove.title = t("deleteChat");
      remove.setAttribute("aria-label", t("deleteChat"));
      remove.appendChild(icon(ICON.trash));
      // Two presses, not a modal: the first arms the control and says what it
      // will do, the second within a few seconds deletes. A transcript is the
      // only copy of a conversation, so one stray tap must not cost it.
      remove.addEventListener("click", (event) => {
        event.stopPropagation();
        if (remove.dataset.armed === "1") {
          void deleteChat(id);
          return;
        }
        remove.dataset.armed = "1";
        remove.title = t("confirmDelete", { title });
        showToast(t("confirmDelete", { title }));
        window.setTimeout(() => {
          delete remove.dataset.armed;
          remove.title = t("deleteChat");
        }, 3500);
      });
      item.appendChild(remove);
    }

    const activate = (): void => {
      closeDrawerOnPhone();
      if (id === session.currentChatId) {
        renderBootstrapFromHost();
        return;
      }
      void openChat(id, title);
    };
    item.addEventListener("click", activate);
    item.addEventListener("keydown", (event) => {
      if (event.target !== item) return;
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        activate();
      }
    });
    historyList.appendChild(item);
  }
}

/**
 * Reopen an earlier transcript as the active, writable conversation.
 *
 * The redraw is left to the bootstrap the host publishes on the stream, exactly
 * as a new chat is: rendering the HTTP response as well drew the same
 * conversation twice, and the surface that reopened a chat would be the only
 * one whose view came from somewhere other than the stream.
 */
async function openChat(id: string, title: string): Promise<void> {
  // Leaving a conversation is a barge-in: the voice belongs to the chat that
  // was on screen when it started, and it must not go on describing a
  // conversation nobody is looking at any more.
  stopSpeaking();
  try {
    await api("/api/chats/resume", { method: "POST", body: JSON.stringify({ id }) });
  } catch (error) {
    showToast(errorMessage(error), "error");
    return;
  }
  showToast(t("chatResumed", { title }));
}

async function deleteChat(id: string): Promise<void> {
  try {
    await api("/api/chats/delete", { method: "POST", body: JSON.stringify({ id }) });
  } catch (error) {
    showToast(errorMessage(error), "error");
    return;
  }
  showToast(t("chatDeleted"));
  void refreshHistory();
}
