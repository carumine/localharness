/**
 * Tool cards, live tickers, the plan and the approval cards.
 *
 * A card is only ever coloured by the host's own outcome for its call, and a
 * decision is only ever a message back to the host: a card sends a choice; the
 * host owns what that choice means and when it stops applying.
 */
import { icon } from "@localharness/markdown";
import { api } from "../core/api.js";
import { ICON } from "../core/icons.js";
import { t } from "../core/preferences.js";
import type { AnyRecord } from "../core/state.js";
import { errorMessage, showToast } from "../core/ui.js";
import { follow } from "./scroll.js";
import {
  appendToTurn,
  closeReasoning,
  endAnswerSegment,
  removeTyping,
  removeWelcome,
} from "./transcript.js";

interface ToolEntry {
  card: HTMLElement;
  state: HTMLElement;
  detail: HTMLDetailsElement;
  body: HTMLElement;
  dot: HTMLElement;
}

const TRANSACTIONAL_TOOLS = new Set(["edit_file", "write_file", "delete_file"]);

// Open tool cards and approval cards, keyed by the host's own ids so a later
// event updates the card it belongs to rather than the most recent one.
const tools = new Map<string, ToolEntry>();
const decisions = new Map<string, HTMLElement>();
const modificationCalls = new Set<string>();
let lastModificationCallId: string | undefined;
let planCard: HTMLElement | undefined;
// Live process output and MCP progress carry no callId, so — as on the VS Code
// surface — they are shown against the call that is currently running, and go
// away with it.
let activeToolCallId: string | undefined;

/** Forget every card: the log they lived in has just been emptied. */
export function resetToolCards(): void {
  tools.clear();
  decisions.clear();
  modificationCalls.clear();
  lastModificationCallId = undefined;
  planCard = undefined;
  activeToolCallId = undefined;
}

/** The turn ended: no call is running any more for a ticker to attach to. */
export function clearActiveTool(): void {
  activeToolCallId = undefined;
}

function toolSummary(request: AnyRecord): string {
  const args = request.arguments ?? {};
  const path = typeof args.path === "string" ? args.path : "";
  if (request.name === "write_file") return t("toolWrite", { path });
  if (request.name === "edit_file") return t("toolEdit", { path });
  if (request.name === "delete_file") return t("toolDelete", { path });
  if (request.name === "run_command") {
    return typeof args.command === "string" ? `${t("toolCommand")} · ${args.command.split("\n")[0]}` : t("toolCommand");
  }
  if (request.name === "read_file") return t("toolRead", { path });
  if (request.name === "list_directory") return t("toolList", { path: path || "." });
  if (request.name === "search_text") return t("toolSearch");
  if (request.name === "find_files") return t("toolFind");
  if (request.name === "web_search") {
    return typeof args.query === "string" ? `${t("toolWebSearch")} · ${args.query}` : t("toolWebSearch");
  }
  if (request.name === "web_fetch") return t("toolWebFetch", { path: typeof args.url === "string" ? args.url : "" });
  return `${request.name}${path ? ` · ${path}` : ""}`;
}

export function proposedTool(request: AnyRecord): void {
  removeWelcome();
  closeReasoning();
  removeTyping();
  endAnswerSegment();
  const card = document.createElement("section");
  card.className = "tool-card";
  const detail = document.createElement("details");
  detail.className = "tool-details";
  detail.open = false;
  // The card's header is the disclosure itself. Artifact links and decision
  // cards are appended to the outer section later, so they remain visible
  // even while this details element is closed.
  const head = document.createElement("summary");
  head.className = "tool-head";
  head.setAttribute("aria-expanded", "false");
  const dot = document.createElement("span");
  dot.className = "tool-dot";
  dot.setAttribute("role", "img");
  dot.setAttribute("aria-label", t("statusProposed"));
  const label = document.createElement("strong");
  label.textContent = toolSummary(request);
  label.title = label.textContent;
  const state = document.createElement("span");
  state.className = "tool-state";
  state.setAttribute("aria-live", "polite");
  head.append(dot, label, state);
  const body = document.createElement("div");
  body.className = "tool-detail-body";
  const pre = document.createElement("pre");
  pre.textContent = JSON.stringify(request.arguments ?? {}, null, 2);
  body.appendChild(pre);
  detail.append(head, body);
  card.appendChild(detail);
  detail.addEventListener("toggle", () => {
    head.setAttribute("aria-expanded", detail.open ? "true" : "false");
  });
  head.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " " && event.key !== "Spacebar") return;
    event.preventDefault();
    detail.open = !detail.open;
  });
  appendToTurn(card);
  tools.set(request.callId, { card, state, detail, body, dot });
  if (TRANSACTIONAL_TOOLS.has(request.name)) {
    modificationCalls.add(request.callId);
    lastModificationCallId = request.callId;
  }
  activeToolCallId = request.callId;
}

function setToolState(
  entry: ToolEntry,
  state: "running" | "success" | "failed" | "denied" | "cancelled" | "undone",
): void {
  entry.card.classList.remove("running", "success", "failed", "denied", "cancelled", "undone");
  entry.card.classList.add(state);
  const words = {
    running: "",
    success: "",
    failed: t("statusFailed").toLowerCase(),
    denied: t("statusDenied").toLowerCase(),
    cancelled: t("statusCancelled").toLowerCase(),
    undone: "undone",
  } as const;
  entry.state.textContent = words[state] ? ` · ${words[state]}` : "";
  const accessible = state === "success"
    ? t("statusVerified")
    : state === "running"
      ? t("statusRunning")
      : words[state] || state;
  entry.dot.setAttribute("aria-label", accessible);
}

export function markToolPolicy(event: AnyRecord): void {
  const entry = tools.get(event.callId);
  if (!entry) return;
  if (event.decision?.ruling === "denied") {
    setToolState(entry, "denied");
  } else if (event.decision?.ruling === "allowed") {
    setToolState(entry, "running");
  }
}

export function markToolStarted(event: AnyRecord): void {
  const entry = tools.get(event.callId);
  if (entry) setToolState(entry, "running");
  activeToolCallId = event.callId;
}

/**
 * Show one line of live output against the running tool call.
 *
 * Replaced in place rather than appended: the host throttles these to ten a
 * second and they are explicitly transient — the output that matters reaches
 * the transcript through the tool result, so a ticker line that is missed, or
 * dropped when the call ends, loses nothing.
 */
export function toolTicker(text: string): void {
  const entry = activeToolCallId ? tools.get(activeToolCallId) : undefined;
  if (!entry) return;
  let ticker = entry.body.querySelector<HTMLElement>(".tool-ticker");
  if (!ticker) {
    ticker = document.createElement("div");
    ticker.className = "tool-ticker";
    entry.body.appendChild(ticker);
  }
  ticker.textContent = text;
  follow();
}

export function finishTool(event: AnyRecord): void {
  const entry = tools.get(event.callId);
  if (!entry) return;
  if (activeToolCallId === event.callId) activeToolCallId = undefined;
  // The ticker described a call that is now over; the authoritative outcome
  // below is what the detail keeps.
  entry.body.querySelector(".tool-ticker")?.remove();
  const outcome = event.outcome ?? {};
  const wasDenied = entry.card.classList.contains("denied") ||
    outcome.error?.code === "POLICY_DENIED";
  if (outcome.status === "succeeded") {
    setToolState(entry, "success");
  } else if (wasDenied) {
    setToolState(entry, "denied");
  } else if (outcome.status === "cancelled" && outcome.error?.code === "USER_UNDONE") {
    setToolState(entry, "undone");
  } else if (outcome.status === "cancelled") {
    setToolState(entry, "cancelled");
  } else {
    setToolState(entry, "failed");
  }
  if (Array.isArray(outcome.changedPaths) && outcome.changedPaths.length > 0) {
    modificationCalls.add(event.callId);
    lastModificationCallId = event.callId;
  }
  const lines: string[] = [];
  if (outcome.verification?.details) lines.push(outcome.verification.details);
  if (outcome.verification?.evidence) lines.push(outcome.verification.evidence);
  if (outcome.error?.message) {
    lines.push(
      `${outcome.error.code}: ${outcome.error.message}` +
        (outcome.error.details === undefined ? "" : ` ${JSON.stringify(outcome.error.details)}`),
    );
  }
  if (Array.isArray(outcome.observations)) {
    for (const observation of outcome.observations) {
      if (observation?.source !== "system" && observation?.message) lines.push(observation.message);
    }
  }
  if (lines.length > 0) {
    const pre = entry.body.querySelector("pre");
    if (pre) pre.textContent += `\n\n${t("outcome")}\n${lines.join("\n")}`;
  }
  const downloadable = Array.isArray(outcome.changedPaths)
    ? outcome.changedPaths.filter(
        (change: AnyRecord) =>
          change?.expectedKind === "file" &&
          change?.operation !== "delete" &&
          typeof change?.path === "string",
      )
    : [];
  if (downloadable.length > 0) {
    const links = document.createElement("div");
    links.className = "artifact-links";
    for (const change of downloadable) {
      const link = document.createElement("a");
      link.href = `/api/artifacts/${encodeURIComponent(change.path)}`;
      link.download = change.path.split(/[\\/]/).pop() || "artifact";
      link.append(icon(ICON.download), document.createTextNode(t("download", { name: change.path })));
      links.appendChild(link);
    }
    // Deliberately outside the details element: downloads stay visible when
    // the action itself is closed.
    entry.card.appendChild(links);
  }
  dismissDecision(event.callId);
}

/**
 * Put an LSP result in the disclosure of the modification that produced it.
 * Returns false when there is no such card, leaving the caller to draw the
 * same fallback note used for diagnostics without a modification.
 */
export function renderToolDiagnostics(event: AnyRecord): boolean {
  const direct = event.callId ? tools.get(event.callId) : undefined;
  const entry = direct && event.callId && modificationCalls.has(event.callId)
    ? direct
    : lastModificationCallId
      ? tools.get(lastModificationCallId)
      : undefined;
  if (!entry) return false;
  const rows = [t("codeDiagnostics", { detail: event.detail })];
  if (Array.isArray(event.diagnostics)) {
    for (const diagnostic of event.diagnostics) {
      const start = diagnostic?.range?.start;
      const location = start
        ? `${diagnostic.file}:${start.line + 1}:${start.character + 1}`
        : diagnostic?.file ?? "unknown file";
      rows.push(`${location} ${diagnostic?.message ?? ""}`);
    }
  }
  const row = document.createElement("pre");
  row.className = "tool-diagnostics";
  row.textContent = rows.join("\n");
  entry.body.appendChild(row);
  return true;
}

export function renderPlan(event: AnyRecord): void {
  const items = Array.isArray(event.items) ? event.items : [];
  if (items.length === 0) {
    planCard?.remove();
    planCard = undefined;
    return;
  }
  if (!planCard?.isConnected) {
    planCard = document.createElement("section");
    planCard.className = "plan-card";
    appendToTurn(planCard);
  }
  const title = document.createElement("strong");
  const done = items.filter((item: AnyRecord) => item.status === "done").length;
  title.textContent = `${t("plan")} · ${done}/${items.length}`;
  const list = document.createElement("ol");
  for (const item of items) {
    const row = document.createElement("li");
    row.className = item.status;
    row.textContent = item.title;
    list.appendChild(row);
  }
  planCard.replaceChildren(title, list);
  follow();
}

export function renderDecision(decision: AnyRecord): void {
  if (!decision?.id || decisions.has(decision.id)) return;
  const card = document.createElement("div");
  card.className = "decision-card";
  const title = document.createElement("strong");
  title.textContent = decision.kind === "warning"
    ? t("keepDespiteWarning")
    : t("approvalRequired", { tool: decision.tool });
  const detail = document.createElement("pre");
  detail.textContent = decision.detail ?? t("changesState");
  const actions = document.createElement("div");
  actions.className = "decision-actions";
  const deny = document.createElement("button");
  deny.type = "button";
  deny.textContent = decision.kind === "warning" ? t("doNotKeep") : t("deny");
  const once = document.createElement("button");
  once.type = "button";
  once.className = "primary";
  once.textContent = decision.kind === "warning" ? t("keepAnyway") : t("allowOnce");
  const session = document.createElement("button");
  session.type = "button";
  session.textContent = t("allowSession");
  actions.append(deny, once);
  if (decision.kind === "tool") actions.appendChild(session);
  card.append(title, detail, actions);
  const target = decision.callId ? tools.get(decision.callId)?.card : undefined;
  if (target) target.appendChild(card);
  else appendToTurn(card);
  decisions.set(decision.id, card);

  const choose = async (choice: "deny" | "allow_once" | "allow_session"): Promise<void> => {
    for (const button of actions.querySelectorAll("button")) button.disabled = true;
    try {
      await api(`/api/decisions/${encodeURIComponent(decision.id)}`, {
        method: "POST",
        body: JSON.stringify({ decision: choice }),
      });
    } catch (error) {
      showToast(errorMessage(error), "error");
    }
  };
  deny.addEventListener("click", () => void choose("deny"));
  once.addEventListener("click", () => void choose("allow_once"));
  session.addEventListener("click", () => void choose("allow_session"));
  follow();
}

/** A decision the host no longer waits for: its card goes. */
export function dismissDecision(id: string): void {
  decisions.get(id)?.remove();
  decisions.delete(id);
}
