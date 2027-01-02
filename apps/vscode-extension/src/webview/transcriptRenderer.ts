/**
 * Transcript-owned webview rendering.
 *
 * The shell in main.ts owns controls, composer state and host messages. This
 * component owns the visual state that is derived from transcript events:
 * streamed assistant/reasoning text, tool chips and collapsible command
 * details,
 * reviews, diagnostics and correlated progress. A tool is never coloured as
 * successful here unless its authoritative finished event says so. The plan is
 * the one transcript event deliberately not drawn in the log: planPanel.ts
 * projects it into the top-bar dropdown.
 */

import { isChatApproval } from "../chat/permissions.js";
import { renderCommandIo, type CommandIo, verbatimInput } from "./commandIo.js";
import { DecisionCards } from "./decisionCards.js";
import {
  el,
  followTail,
  log,
  pill,
  vscode,
  watchTailScrolling,
} from "./dom.js";
import {
  abandonLiveMetrics,
  beginLiveMetrics,
  finishLiveMetrics,
  resetLiveMetrics,
  setLiveMetrics,
  setPromptProgress,
  stopLiveTimer,
} from "./metrics.js";
import { type MarkdownHooks, renderMarkdown } from "@localharness/markdown";

type AnyRecord = Record<string, any>;

/**
 * Answers are drawn by the renderer the web page uses, so an answer reads the
 * same on both surfaces: tables, lists, quotes and coloured code rather than
 * fenced code and bold alone. Its code-block button copies through the host
 * (`vscode.env.clipboard`), as this webview always has, so the webview itself
 * never needs clipboard permission.
 */
const MARKDOWN_HOOKS: MarkdownHooks = {
  labels: { copyCode: "Copy", copied: "Copied", code: "code" },
  copy: (text) => {
    vscode.postMessage({ type: "copy_code", text });
    return Promise.resolve(true);
  },
};

function renderAnswer(target: HTMLElement, source: string): void {
  target.classList.add("markdown");
  renderMarkdown(target, source, MARKDOWN_HOOKS);
}

interface ToolAudit {
  readonly tool: string;
  readonly panel: HTMLElement;
  readonly rows: Map<string, HTMLElement>;
  reviewRequested: boolean;
  reviewDecision?: string;
  policyReason?: string;
}

const TRANSACTIONAL_TOOLS = new Set([
  "edit_file",
  "write_file",
  "delete_file",
]);

export class TranscriptRenderer {
  private streamEl: HTMLElement | null = null;
  private streamRaw = "";
  private thoughtBody: HTMLElement | null = null;
  private thoughtRaw = "";
  private readonly chips = new Map<string, HTMLElement>();
  private readonly commandIos = new Map<string, CommandIo>();
  private readonly audits = new Map<string, ToolAudit>();
  private readonly decisionCards = new DecisionCards(this.chips);
  private readonly modificationCalls = new Set<string>();
  private lastModificationCallId: string | undefined;
  private activeToolChip: { chip: HTMLElement; callId: string } | undefined;

  constructor() {
    watchTailScrolling();
  }

  reset(): void {
    resetLiveMetrics();
    log.replaceChildren();
    this.chips.clear();
    this.commandIos.clear();
    this.audits.clear();
    this.modificationCalls.clear();
    this.lastModificationCallId = undefined;
    this.decisionCards.reset();
    this.endGeneration();
    this.activeToolChip = undefined;
  }

  endGeneration(): void {
    this.streamEl = null;
    this.streamRaw = "";
    this.thoughtBody = null;
    this.thoughtRaw = "";
  }

  onTurnDone(): void {
    this.endGeneration();
    stopLiveTimer();
  }

  onGenerationStarted(contextSize: number | undefined): void {
    beginLiveMetrics(contextSize);
  }

  onPromptProgress(progress: AnyRecord): void {
    setPromptProgress(progress);
  }

  onGenerationProgress(metrics: AnyRecord): void {
    setLiveMetrics(metrics);
  }

  onApprovalRequested(message: AnyRecord): void {
    this.decisionCards.renderApproval(message);
  }

  onReviewRequested(message: AnyRecord): void {
    this.decisionCards.renderReview(message);
    const audit = this.audits.get(message.reviewId);
    if (!audit) return;
    audit.reviewRequested = true;
    const files = Array.isArray(message.files) ? message.files : [];
    this.setAuditRow(
      audit,
      "transaction",
      message.transactional === true
        ? `Yes — all-or-nothing across ${files.length} path(s)`
        : "Not declared transactional",
    );
    const verification = message.verification;
    if (verification?.status === "success") {
      this.setAuditRow(audit, "postcondition", `Verified — ${verification.details}`);
    }
    this.setAuditRow(audit, "review", "Awaiting decision — Accept or Undo");
  }

  /** Remote mode: the host's changes, each on the card of the call that made it. */
  onRemoteChanges(message: AnyRecord): void {
    this.decisionCards.renderRemoteChanges(message);
  }

  /** Remove a decision card resolved while this chat was visible or cached. */
  onDecisionResolved(callId: string, decision?: string): void {
    this.decisionCards.finish(callId);
    const audit = this.audits.get(callId);
    if (!audit || decision === undefined) return;
    audit.reviewDecision = decision;
    this.setAuditRow(
      audit,
      "review",
      decision === "undo"
        ? "Undo requested — restoring previous content"
        : "Accepted — verifying retained state",
    );
  }

  /** Keep the final user admission decision visible after its card closes. */
  onApprovalResolved(callId: string, decision?: string): void {
    this.decisionCards.finish(callId);
    const audit = this.audits.get(callId);
    if (!audit || decision === undefined) return;
    const original = audit.policyReason ? ` — ${audit.policyReason}` : "";
    const state = decision === "allow_chat"
      ? "Allowed by user for this chat"
      : decision === "allow_once"
        ? "Allowed by user once"
        : "Denied by user";
    this.setAuditRow(audit, "admission", `${state}${original}`);
  }

  onContext(attached: unknown[], skipped: unknown[]): void {
    for (const path of attached) el("note", `attached ${path}`);
    for (const path of skipped) el("note", `skipped @${path} (not a readable file)`);
  }

  onSessionCost(text: string): void {
    const row = document.createElement("div");
    row.className = "pills session";
    row.appendChild(pill(text, "info"));
    log.appendChild(row);
    followTail();
  }

  onDelta(text: string): void {
    if (!this.streamEl) {
      this.streamEl = el("msg assistant", "");
      this.streamRaw = "";
    }
    this.streamRaw += text;
    renderAnswer(this.streamEl, this.streamRaw);
    followTail();
  }

  onReasoningDelta(text: string): void {
    if (!this.thoughtBody) {
      const details = document.createElement("details");
      details.className = "thought";
      const summary = document.createElement("summary");
      summary.textContent = "Thought";
      details.appendChild(summary);
      this.thoughtBody = document.createElement("div");
      this.thoughtBody.className = "body";
      details.appendChild(this.thoughtBody);
      log.appendChild(details);
      this.thoughtRaw = "";
    }
    this.thoughtRaw += text;
    renderAnswer(this.thoughtBody, this.thoughtRaw);
    followTail();
  }

  onToolProgress(message: AnyRecord): void {
    if (!this.activeToolChip) return;
    const io = this.commandIos.get(this.activeToolChip.callId);
    if (!io) return;
    if (message.type === "mcp_progress") {
      const ratio = message.total === undefined
        ? `${message.progress}`
        : `${message.progress}/${message.total}`;
      io.setProgress(`⏳ ${ratio}${message.message ? ` — ${message.message}` : ""}`);
      return;
    }
    if (message.type === "process_output") {
      io.setProgress(`⏳ ${message.id} ${message.stream}: ${message.text}`);
    }
  }

  onEvent(ev: AnyRecord): void {
    switch (ev.type) {
      case "user_message": {
        const row = el("msg user", ev.text || "");
        if (Array.isArray(ev.images) && ev.images.length) {
          const gallery = document.createElement("div");
          gallery.className = "gallery";
          for (const url of ev.images) {
            const img = document.createElement("img");
            img.src = url;
            gallery.appendChild(img);
          }
          row.appendChild(gallery);
        }
        followTail();
        break;
      }
      case "chat_profile":
        el("note", `profile: ${ev.profile}`);
        break;
      case "host_message":
        el(
          "note",
          ev.kind === "advisor_request"
            ? "host: bounded review packet sent to advisor"
            : "host: attributed advisor feedback returned to the local model",
        );
        break;
      case "advisor_requested":
        el(
          "note",
          ev.role === "source"
            ? `paid advisor requested: ${ev.advisorProfile} (${ev.trigger})`
            : `advising chat ${ev.sourceChatId}`,
        );
        break;
      case "advisor_response": {
        const row = el("msg assistant", "");
        const heading = document.createElement("div");
        heading.className = "note";
        heading.textContent = `Advisor ${ev.advisorProfile} · unverified advice`;
        row.appendChild(heading);
        const body = document.createElement("div");
        renderAnswer(body, ev.text || "");
        row.appendChild(body);
        followTail();
        break;
      }
      case "assistant_text": {
        const target = this.streamEl ?? el("msg assistant", "");
        renderAnswer(target, ev.text || "");
        followTail();
        this.endGeneration();
        break;
      }
      case "generation_metrics":
        finishLiveMetrics(ev.metrics);
        break;
      case "tool_call_proposed": {
        this.endGeneration();
        const chip = el("chip", "");
        const label = document.createElement("div");
        label.className = "chip-label";
        label.textContent = this.toolSummary(ev.request);
        chip.appendChild(label);
        this.chips.set(ev.request.callId, chip);
        this.activeToolChip = { chip, callId: ev.request.callId };
        const input = verbatimInput(ev.request) ??
          JSON.stringify(ev.request.arguments ?? {}, null, 2);
        const io = renderCommandIo(chip, input, label);
        io.setStatus("", "running");
        this.commandIos.set(ev.request.callId, io);
        if (TRANSACTIONAL_TOOLS.has(ev.request.name)) {
          this.modificationCalls.add(ev.request.callId);
          this.lastModificationCallId = ev.request.callId;
        }
        this.audits.set(
          ev.request.callId,
          this.renderAudit(io, ev.request.name),
        );
        break;
      }
      case "tool_call_policy": {
        const chip = this.chips.get(ev.callId);
        const audit = this.audits.get(ev.callId);
        const io = this.commandIos.get(ev.callId);
        if (audit) {
          audit.policyReason = ev.decision.reason;
          const state = ev.decision.ruling === "allowed"
            ? "Allowed"
            : ev.decision.ruling === "denied"
              ? "Denied"
              : "Approval required";
          this.setAuditRow(audit, "admission", `${state} — ${ev.decision.reason}`);
        }
        // This is a real row in the disclosure. In particular, do not put it
        // in CSS: generated content is neither reliable nor consistently
        // available to a screen reader.
        if (chip && isChatApproval(ev.decision)) {
          if (!chip.classList.contains("unasked")) {
            io?.addDetail("ran without asking — Allow", "unasked");
          }
          chip.classList.add("unasked");
        }
        if (chip && ev.decision.ruling === "denied") {
          chip.classList.remove("ok", "undone", "cancelled");
          chip.classList.add("err", "denied");
          io?.setStatus("denied");
        } else if (chip && ev.decision.ruling === "allowed") {
          chip.classList.remove("denied", "err");
          io?.setStatus("", "running");
        }
        break;
      }
      case "tool_call_finished": {
        const chip = this.chips.get(ev.callId);
        if (!chip) break;
        const outcome = ev.outcome;
        const io = this.commandIos.get(ev.callId);
        const wasDenied = chip.classList.contains("denied") ||
          outcome.error?.code === "POLICY_DENIED";
        if (this.activeToolChip?.chip === chip) this.activeToolChip = undefined;
        io?.clearProgress();
        this.decisionCards.finish(ev.callId);
        chip.classList.remove(
          "reviewing", "ok", "err", "failed", "denied", "undone", "cancelled", "running",
        );
        const audit = this.audits.get(ev.callId);
        if (outcome.status === "succeeded") {
          chip.classList.add("ok");
          io?.setStatus("", "succeeded");
          if (audit) {
            this.setAuditRow(
              audit,
              "postcondition",
              `Verified — ${outcome.verification.details}`,
            );
            if (outcome.verification.evidence) {
              this.setAuditRow(audit, "evidence", outcome.verification.evidence);
            }
          }
        } else {
          const errorText = `${outcome.error.code}: ${outcome.error.message}` +
            (outcome.error.details === undefined
              ? ""
              : ` ${JSON.stringify(outcome.error.details)}`);
          io?.addDetail(errorText, "error");
          if (wasDenied) {
            chip.classList.add("err", "denied");
            io?.setStatus("denied");
          } else if (outcome.status === "cancelled" && outcome.error.code === "USER_UNDONE") {
            chip.classList.add("undone");
            io?.setStatus("undone");
          } else if (outcome.status === "cancelled") {
            chip.classList.add("cancelled");
            io?.setStatus("cancelled");
          } else {
            chip.classList.add("err", "failed");
            io?.setStatus("failed");
          }
          if (audit) {
            this.setAuditRow(
              audit,
              "postcondition",
              outcome.status === "cancelled" && outcome.error.code === "USER_UNDONE"
                ? "Verified — previous content restored"
                : `Not verified — ${errorText}`,
            );
            if (outcome.status === "cancelled" && outcome.error.code === "USER_UNDONE") {
              this.setAuditRow(audit, "review", "Undone — no changes kept");
            }
          }
        }
        if (audit) this.finishAudit(audit, outcome);
        const output = (Array.isArray(outcome.observations) ? outcome.observations : [])
          .filter((observation: AnyRecord) => observation.source !== "system")
          .map((observation: AnyRecord) => observation.message)
          .join("\n");
        // Keep the io registered: a later change_diagnostics event belongs to
        // this modification and must still be able to find its detail body.
        io?.setOutput(output);
        break;
      }
      case "turn_stopped":
        if (ev.reason !== "completed") {
          abandonLiveMetrics();
          el("banner", `host stopped the turn (${ev.reason}): ${ev.detail}`);
        }
        break;
      case "turn_continuation":
        el("note", `host: ${this.continuationLabel(ev.reason)} (attempt ${ev.attempt})`);
        break;
      // An Undo of a change the agent made: from the CLI, or from this editor
      // on a remote host. The model hears of a restore on its next turn.
      case "workspace_undo":
        el(ev.status === "restored" ? "note" : "banner", `undo: ${ev.detail}`);
        break;
      case "provider_retry":
        el(
          "note",
          `host: the model endpoint failed (${ev.code}${ev.status ? ` ${ev.status}` : ""}), ` +
            `retry ${ev.attempt}/${ev.maxAttempts} in ${Math.round(ev.delayMs / 1000)} s`,
        );
        break;
      case "context_handoff":
        el(
          "note",
          (ev.reason === "provider_rejected"
            ? "host: the provider refused the request as larger than its window" +
              (ev.requestTokens === undefined
                ? ` of ${ev.contextSize} tokens`
                : ` (${ev.requestTokens}/${ev.contextSize} tokens)`)
            : ev.style === "compact"
              ? `host: conversation compacted${ev.reason === "manual" ? " on request" : ""}` +
                (ev.usedTokens > 0 ? ` at ${ev.usedTokens}/${ev.contextSize} tokens` : "") +
                `, ${ev.removedMessages} messages summarized` +
                (ev.keptMessages?.length ? `, ${ev.keptMessages.length} kept` : "") +
                (ev.restoredFiles?.length ? `, ${ev.restoredFiles.length} files reloaded` : "")
              : `host: context handed off at ${ev.usedTokens}/${ev.contextSize} tokens`) +
            (ev.style === "compact" ? "" : ", fresh context started") +
            (ev.noteSource === "host" ? " (no note from the model, host facts only)" : ""),
        );
        break;
      case "tool_calls_deduplicated":
        el(
          "note",
          `host: ${ev.dropped} chiamate duplicate scartate su ${ev.received} (${ev.tools.join(", ")})`,
        );
        break;
      case "tool_calls_truncated":
        el(
          "note",
          `host: ${ev.dropped} calls over the per-generation ceiling of ${ev.limit} (${ev.tools.join(", ")})`,
        );
        break;
      case "change_diagnostics": {
        const message = ev.status === "errors"
          ? `LSP found ${Array.isArray(ev.diagnostics) ? ev.diagnostics.length : 0} new error(s); automatic correction ${ev.attempt}/${ev.maxAttempts}`
          : ev.status === "skipped"
            ? `LSP not run: ${ev.detail}`
            : `LSP: ${ev.detail}`;
        const io = this.diagnosticsTarget(ev.callId);
        if (io) io.addDetail(this.diagnosticsDetail(ev, message), "diagnostics");
        // New errors remain an immediately visible host warning. Clean and
        // skipped results are useful only in the modification's disclosure;
        // without a modification there is no place to put them, so keep the
        // old note as the fallback.
        if (ev.status === "errors" || !io) {
          el(ev.status === "errors" ? "banner" : "note", message);
        }
        break;
      }
      // A plan is not a line in the log: planPanel.ts projects it into the
      // top-bar dropdown, where it stays reachable after the turn that filed
      // it has scrolled past.
      case "plan_updated":
        break;
    }
  }

  private diagnosticsTarget(callId: string): CommandIo | undefined {
    if (this.modificationCalls.has(callId)) {
      const direct = this.commandIos.get(callId);
      if (direct) return direct;
    }
    return this.lastModificationCallId
      ? this.commandIos.get(this.lastModificationCallId)
      : undefined;
  }

  private diagnosticsDetail(event: AnyRecord, message: string): string {
    const rows = [message];
    if (Array.isArray(event.diagnostics)) {
      for (const diagnostic of event.diagnostics) {
        const start = diagnostic?.range?.start;
        const location = start
          ? `${diagnostic.file}:${start.line + 1}:${start.character + 1}`
          : diagnostic?.file ?? "unknown file";
        rows.push(`${location} ${diagnostic?.message ?? ""}`);
      }
    }
    return rows.join("\n");
  }

  private renderAudit(io: CommandIo, tool: string): ToolAudit {
    const panel = document.createElement("div");
    panel.className = "audit";
    const heading = document.createElement("div");
    heading.className = "audit-title";
    const title = document.createElement("span");
    title.textContent = "Host verification";
    const transcript = document.createElement("button");
    transcript.className = "audit-link";
    transcript.textContent = "Open validatable transcript ↗";
    transcript.addEventListener("click", () => {
      vscode.postMessage({ type: "open_verifiable_transcript" });
    });
    heading.append(title, transcript);
    panel.appendChild(heading);

    const rows = new Map<string, HTMLElement>();
    const add = (key: string, label: string, value: string): void => {
      const row = document.createElement("div");
      row.className = "audit-row";
      const name = document.createElement("span");
      name.className = "audit-key";
      name.textContent = label;
      const detail = document.createElement("span");
      detail.className = "audit-value";
      detail.textContent = value;
      row.append(name, detail);
      panel.appendChild(row);
      rows.set(key, detail);
    };
    add("admission", "Admission", "Pending host policy");
    add("postcondition", "Postcondition", "Waiting for execution");
    add(
      "transaction",
      "Transaction",
      TRANSACTIONAL_TOOLS.has(tool)
        ? "Yes — workspace edit is all-or-nothing"
        : "No workspace transaction declared",
    );
    add(
      "review",
      "Accept / Undo",
      TRANSACTIONAL_TOOLS.has(tool)
        ? "Pending active policy"
        : "Not available for this action",
    );
    io.body.appendChild(panel);
    return { tool, panel, rows, reviewRequested: false };
  }

  private setAuditRow(audit: ToolAudit, key: string, value: string): void {
    const row = audit.rows.get(key);
    if (row) {
      row.textContent = value;
      return;
    }
    // Optional evidence is appended after the fixed rows without turning
    // host-produced text into markup.
    const wrapper = document.createElement("div");
    wrapper.className = "audit-row";
    const label = document.createElement("span");
    label.className = "audit-key";
    label.textContent = "Evidence";
    const detail = document.createElement("span");
    detail.className = "audit-value";
    detail.textContent = value;
    wrapper.append(label, detail);
    audit.panel.appendChild(wrapper);
  }

  private finishAudit(audit: ToolAudit, outcome: AnyRecord): void {
    const changes = Array.isArray(outcome.changedPaths) ? outcome.changedPaths.length : 0;
    if (audit.policyReason === undefined) {
      this.setAuditRow(audit, "admission", "Not admitted — call ended before host policy");
    }
    if (TRANSACTIONAL_TOOLS.has(audit.tool)) {
      this.setAuditRow(
        audit,
        "transaction",
        `Yes — all-or-nothing${changes ? ` across ${changes} path(s)` : ""}`,
      );
      if (outcome.error?.code === "USER_UNDONE") return;
      if (outcome.status === "succeeded") {
        this.setAuditRow(
          audit,
          "review",
          audit.reviewRequested || audit.policyReason?.includes("post-write review")
            ? "Accepted — verified state kept"
            : "Not requested — admitted by active policy",
        );
      } else {
        const review = audit.reviewDecision === "undo"
          ? "Undo failed — workspace requires attention"
          : audit.reviewDecision === "accept"
            ? "Accept failed — retained state no longer verified"
            : "Not reached — no change was accepted";
        this.setAuditRow(audit, "review", review);
      }
      return;
    }
    this.setAuditRow(
      audit,
      "transaction",
      changes
        ? `Not declared — ${changes} changed path(s) reported`
        : "No workspace mutation reported",
    );
  }

  private toolSummary(request: AnyRecord): string {
    const path = typeof request.arguments.path === "string" ? request.arguments.path : "";
    if (request.name === "write_file") return `✎ Writing ${path || "?"}`;
    if (request.name === "edit_file") return `✎ Editing ${path || "?"}`;
    if (request.name === "delete_file") return `✎ Deleting ${path || "?"}`;
    if (request.name === "read_file") return `◉ Reading ${path}`;
    if (request.name === "list_directory") return `◫ Listing ${path || "."}`;
    if (request.name === "run_command") return "▶ Running command";
    return `⚙ ${request.name}${path ? ` ${path}` : ""}`;
  }

  private continuationLabel(reason: string): string {
    switch (reason) {
      case "malformed_tool_call":
        return "retried a malformed tool call";
      case "degenerate_output":
        return "stopped a repeating generation";
      case "inspection_progress":
        return "many checks after the edit, no change";
      case "post_edit_review":
        return "final review after the changes";
      case "incomplete_plan":
        return "incomplete plan with no call";
      case "pending_tool_notice":
        return "background output never read: asked the model to check it";
      case "empty_answer":
        return "empty answer: asked the model to continue";
      default:
        return `resumed the turn (${reason})`;
    }
  }
}
