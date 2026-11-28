/** Inline human decisions correlated with one host-owned tool call. */

import { fmt, followTail, vscode } from "./dom.js";

type AnyRecord = Record<string, any>;

interface PendingCard {
  card: HTMLElement;
  buttons: HTMLButtonElement[];
}

/**
 * Own review and approval card lifecycles. The transcript renderer only tells
 * this component when a correlated call finishes; it never has to know which
 * buttons or pending DOM nodes belong to that decision.
 */
export class DecisionCards {
  private readonly reviews = new Map<string, PendingCard>();
  private readonly approvals = new Map<string, PendingCard>();
  /** Remote mode: the cards of the host's changes, redrawn from each list. */
  private readonly remoteChanges: HTMLElement[] = [];

  constructor(private readonly chips: ReadonlyMap<string, HTMLElement>) {}

  /** Forget cards after the host replaces the complete transcript view. */
  reset(): void {
    this.reviews.clear();
    this.approvals.clear();
    this.remoteChanges.length = 0;
  }

  /** Remove any pending human decision closed by the authoritative outcome. */
  finish(callId: string): void {
    const review = this.reviews.get(callId);
    if (review) {
      review.card.remove();
      this.reviews.delete(callId);
    }
    const approval = this.approvals.get(callId);
    if (approval) {
      approval.card.remove();
      this.approvals.delete(callId);
    }
  }

  /** Build the inline Accept/Undo card for a paused, verified mutation. */
  renderReview(message: AnyRecord): void {
    const chip = this.chips.get(message.reviewId);
    if (!chip) return;
    const files: AnyRecord[] = Array.isArray(message.files) ? message.files : [];
    if (!files.length) return;

    chip.classList.add("reviewing");
    const review = document.createElement("div");
    review.className = "review";
    const title = document.createElement("div");
    title.className = "review-title";
    title.textContent = files.length === 1
      ? `Review change — ${files[0]!.path}`
      : `Review transaction — ${files.length} files (all-or-nothing)`;
    review.appendChild(title);

    const buttons: HTMLButtonElement[] = [];
    for (const file of files) {
      const row = document.createElement("div");
      row.className = "review-meta review-file";
      const label = document.createElement("span");
      label.textContent =
        `${file.path} · ${fmt(file.beforeBytes)} → ${fmt(file.afterBytes)} bytes `;
      row.append(label);
      if (file.canViewDiff !== false) {
        const diff = document.createElement("button");
        diff.className = "topbtn";
        diff.textContent = "View diff";
        diff.addEventListener("click", () => {
          vscode.postMessage({
            type: "view_diff",
            reviewId: message.reviewId,
            path: file.path,
          });
        });
        buttons.push(diff);
        row.append(diff);
      }
      review.appendChild(row);
    }

    const meta = document.createElement("div");
    meta.className = "review-meta";
    meta.textContent = "LocalHarness is paused";
    review.appendChild(meta);
    const actions = document.createElement("div");
    actions.className = "review-actions";
    const undo = document.createElement("button");
    undo.textContent = files.length === 1 ? "Undo" : "Undo all";
    const accept = document.createElement("button");
    accept.className = "primary";
    accept.textContent = files.length === 1 ? "Accept" : "Accept all";
    const acceptChat = document.createElement("button");
    acceptChat.textContent = "Accept & approve chat";
    buttons.push(undo, accept, acceptChat);
    actions.append(undo, accept, acceptChat);
    review.appendChild(actions);
    chip.appendChild(review);
    this.reviews.set(message.reviewId, { card: review, buttons });

    const decide = (decision: "accept" | "accept_chat" | "undo"): void => {
      for (const button of buttons) button.disabled = true;
      meta.textContent = decision === "undo"
        ? "Restoring previous content…"
        : decision === "accept_chat"
          ? "Accepting and approving this chat…"
          : "Accepting change…";
      vscode.postMessage({
        type: "review_decision",
        reviewId: message.reviewId,
        decision,
      });
    };
    undo.addEventListener("click", () => decide("undo"));
    accept.addEventListener("click", () => decide("accept"));
    acceptChat.addEventListener("click", () => decide("accept_chat"));
    followTail();
  }

  /**
   * Remote mode: one card per change the host's agent made, on the chip of the
   * tool call that made it. It mirrors the review card, except that the change
   * is already written on the host: "applied" replaces Accept, and Undo is
   * offered for the newest change only (the host restores newest first). The
   * whole set is redrawn from every list the host sends.
   */
  renderRemoteChanges(message: AnyRecord): void {
    for (const card of this.remoteChanges.splice(0)) card.remove();
    const changes: AnyRecord[] = Array.isArray(message.changes) ? message.changes : [];
    const label = typeof message.label === "string" ? message.label : "the remote host";
    const undo: AnyRecord = message.undo ?? {};
    const reversible = changes.filter((change) => change.undo !== "none").length;
    for (const change of changes) {
      const chip = this.chips.get(change.callId);
      const files: AnyRecord[] = Array.isArray(change.files) ? change.files : [];
      if (!chip || !files.length) continue;
      const card = document.createElement("div");
      card.className = "review remote-change";
      const title = document.createElement("div");
      title.className = "review-title";
      title.textContent = files.length === 1
        ? `Applied on ${label} — ${files[0]!.path}`
        : `Applied on ${label} — ${files.length} files`;
      card.appendChild(title);
      for (const file of files) {
        const row = document.createElement("div");
        row.className = "review-meta review-file";
        const text = document.createElement("span");
        text.textContent = `${file.path} · ${file.change} · ${fmt(file.beforeBytes)} → ${fmt(file.afterBytes)} bytes `;
        row.append(text);
        if (change.diff === true) {
          const diff = document.createElement("button");
          diff.className = "topbtn";
          diff.textContent = "View diff";
          diff.addEventListener("click", () => {
            vscode.postMessage({ type: "remote_change_diff", id: change.id, path: file.path });
          });
          row.append(diff);
        }
        card.appendChild(row);
      }
      const meta = document.createElement("div");
      meta.className = "review-meta";
      meta.textContent = change.undo === "none"
        ? `Already written on ${label}. No diff or Undo: ${change.reason ?? "the host holds no before-state"}.`
        : `Already written on ${label}: there is nothing to accept.` +
          (change.undo === "next" && undo.allowed !== true && undo.reason ? ` Undo is not available now: ${undo.reason}.` : "") +
          (change.undo === "earlier" ? " Undo the newer changes first to take this one back." : "");
      card.appendChild(meta);
      if (change.undo === "next" && undo.allowed === true) {
        const actions = document.createElement("div");
        actions.className = "review-actions";
        const buttons: HTMLButtonElement[] = [];
        const one = document.createElement("button");
        one.textContent = "Undo";
        one.addEventListener("click", () => {
          for (const button of buttons) button.disabled = true;
          vscode.postMessage({ type: "remote_change_undo", id: change.id });
        });
        buttons.push(one);
        if (reversible > 1) {
          const all = document.createElement("button");
          all.textContent = `Undo all (${reversible})`;
          all.addEventListener("click", () => {
            for (const button of buttons) button.disabled = true;
            vscode.postMessage({ type: "remote_change_undo", all: true });
          });
          buttons.push(all);
        }
        actions.append(...buttons);
        card.appendChild(actions);
      }
      chip.appendChild(card);
      this.remoteChanges.push(card);
    }
  }

  /** Render pre-execution consent for commands and other mutations. */
  renderApproval(message: AnyRecord): void {
    const chip = this.chips.get(message.callId || message.approvalId);
    if (!chip || this.approvals.has(message.approvalId)) return;

    chip.classList.add("reviewing");
    const card = document.createElement("div");
    card.className = "review";
    const title = document.createElement("div");
    title.className = "review-title";
    title.textContent = `Approval required — ${message.tool || "operation"}`;
    const detail = document.createElement("div");
    detail.className = "approval-detail";
    detail.textContent = message.detail || "This operation changes state.";
    const actions = document.createElement("div");
    actions.className = "review-actions";
    const deny = document.createElement("button");
    deny.textContent = "Deny";
    const once = document.createElement("button");
    once.className = "primary";
    once.textContent = "Allow once";
    const chat = document.createElement("button");
    chat.textContent = "Approve for this chat";
    const buttons = message.allowChat === false ? [deny, once] : [deny, once, chat];
    actions.append(...buttons);
    card.append(title, detail, actions);
    chip.appendChild(card);
    this.approvals.set(message.approvalId, { card, buttons });

    const decide = (decision: "deny" | "allow_once" | "allow_chat"): void => {
      for (const button of buttons) button.disabled = true;
      vscode.postMessage({
        type: "approval_decision",
        approvalId: message.approvalId,
        decision,
      });
    };
    deny.addEventListener("click", () => decide("deny"));
    once.addEventListener("click", () => decide("allow_once"));
    chat.addEventListener("click", () => decide("allow_chat"));
    followTail();
  }
}
