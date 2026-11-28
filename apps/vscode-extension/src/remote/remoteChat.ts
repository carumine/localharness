/**
 * The chat view in remote mode: the existing webview, driven by a
 * `localharness-web` host on another machine instead of a local session.
 *
 * It holds no agent state. The host owns the conversation, the tools, the
 * files, the terminal and every policy decision; this controller only carries
 * the webview's requests to the host's routes and the host's stream back to
 * the webview, through `remoteAdapter.ts`.
 *
 * Two behaviours are its own, because the web host has a different shape:
 *
 *   - **One turn at a time, many devices.** The host refuses a message while a
 *     turn runs (409). A message typed here during a turn — this device's or
 *     another's — is queued, as it is in local mode, and sent when the turn
 *     ends. If another device wins the race for the idle host, the message
 *     goes back to the composer with the reason, never silently lost.
 *   - **Laptop-only features.** The workspace pickers and the local
 *     transcript files do not exist for a chat whose files are on another
 *     machine, and each says so when used. The agent's changes are already
 *     written on the host: instead of Accept/Undo before the turn goes on,
 *     each change gets a card with its diff and, for the newest, Undo
 *     (`remoteChanges.ts`).
 */

import { parseChatCommand, parseRecordCommand, chatCommands, type ChatCommandName } from "@localharness/host";
import { RemoteHostClient, type RemoteClientOptions, type RemoteConnection, type RemoteReply } from "./remoteClient.js";
import { translateHostMessage, stateMessages, type RemoteSnapshot } from "./remoteAdapter.js";
import { RemoteChanges, type DiffSide, type RemoteChangesHost } from "./remoteChanges.js";
import type { RemoteTarget } from "./remoteUrl.js";
import { type ChatPermissionMode, isChatPermissionMode } from "../chat/permissions.js";

/** The slash commands a web host answers (apps/web WEB_CHAT_COMMANDS). */
export const REMOTE_CHAT_COMMANDS: readonly ChatCommandName[] = [
  "help", "status", "memory", "new", "profile", "compact", "record",
];

/** What the controller needs from the editor; injected so tests need no VS Code. */
export interface RemoteChatHost extends RemoteChangesHost {
  /** Deliver one message to the webview. */
  post(message: unknown): void;
  copyToClipboard(text: string): void;
  /** A non-modal warning, used once per outage. */
  notifyWarning(text: string): void;
  /** A modal question for a post-turn warning: true keeps the change. */
  confirmWarning(detail: string): Promise<boolean>;
  /**
   * The preview of a private consultation running on the host: the full
   * request shown, then an explicit send. Absent, the preview is refused.
   */
  confirmConsult?(preview: { id: string; detail: string; sha256: string; bytes: number }): Promise<boolean>;
}

interface QueuedMessage {
  text: string;
  images?: string[];
}

/** How long a refused message waits for the other device's turn to show up. */
const RACE_GRACE_MS = 750;

/** Whether the host starts a turn for this text, or answers it as a command. */
export function startsRemoteTurn(text: string, hasImages: boolean): boolean {
  if (hasImages) return true;
  if (parseRecordCommand(text)) return false;
  const command = parseChatCommand(text, REMOTE_CHAT_COMMANDS);
  return command === undefined || command.kind === "message";
}

export class RemoteChatController {
  private readonly client: RemoteHostClient;
  private readonly changes: RemoteChanges;
  private state: RemoteSnapshot | undefined;
  /** Policies the host reported while the chat followed its profile. */
  private profilePolicies: Record<string, string> | undefined;
  private busy = false;
  private sending = false;
  /** Turns the stream has seen end; tells a fast turn from one not started yet. */
  private turnsDone = 0;
  private queue: QueuedMessage[] = [];
  private connection: RemoteConnection = { state: "connecting", attempt: 1 };
  private outageNotified = false;
  private disposed = false;
  /** Warnings already put to the user, so a bootstrap repeating them does not ask twice. */
  private readonly warningsAsked = new Set<string>();

  constructor(
    private readonly target: RemoteTarget,
    private readonly host: RemoteChatHost,
    clientOptions: Partial<Omit<RemoteClientOptions, "target" | "onMessage" | "onConnection">> = {},
  ) {
    this.client = new RemoteHostClient({
      ...clientOptions,
      target,
      onMessage: (message) => this.onHostMessage(message),
      onConnection: (state) => this.onConnection(state),
    });
    this.changes = new RemoteChanges(this.client, host, target.label);
  }

  get label(): string {
    return this.target.label;
  }

  /**
   * Whether someone is looking at this chat: the editor window has the focus
   * and the chat view is visible. When not, the host counts this device as
   * away and its phone notifications go out.
   */
  setActive(active: boolean): void {
    if (!this.disposed) this.client.setActive(active);
  }

  /** The last connection state, for the editor's own commands. */
  get connectionState(): RemoteConnection["state"] {
    return this.connection.state;
  }

  /** Route one webview message. Unknown shapes are ignored, as in local mode. */
  handleWebviewMessage(raw: unknown): void {
    if (this.disposed || typeof raw !== "object" || raw === null) return;
    const m = raw as Record<string, unknown>;
    switch (m.type) {
      case "webview_ready":
        this.host.post({ type: "chat_commands", commands: chatCommands(REMOTE_CHAT_COMMANDS) });
        this.postRemoteState();
        // A (re)loaded webview has drawn nothing: a new stream brings a bootstrap.
        this.client.reconnectNow();
        return;
      case "user_message":
        if (typeof m.text === "string") this.submit(m.text, remoteImages(m.images));
        return;
      case "cancel_turn":
        this.queue = [];
        this.postQueue();
        void this.action("/api/stop", {}, "Stop");
        return;
      case "approval_decision":
        if (
          typeof m.approvalId === "string" &&
          (m.decision === "deny" || m.decision === "allow_once" || m.decision === "allow_chat")
        ) {
          // "Allow for this chat" becomes the host's allow_session, which also overrides what the profile denies and
          // holds for every device: with a profile that denies something it stays a single approval.
          void this.decide(
            m.approvalId,
            m.decision === "allow_chat" ? (this.profileDenies() ? "allow_once" : "allow_session") : m.decision,
          );
        }
        return;
      case "set_permission_mode":
        if (isChatPermissionMode(m.mode)) void this.setPermissionMode(m.mode);
        return;
      case "set_ssh_policy":
        if (m.mode === "allow" || m.mode === "deny" || m.mode === "profile") {
          void this.stateAction("/api/ssh", { mode: m.mode }, "SSH", "The SSH policy can change when the current turn ends.");
        }
        return;
      case "select_profile":
        if (typeof m.name === "string") {
          void this.stateAction(
            "/api/profile",
            { name: m.name },
            "Profiles",
            `Could not switch to "${m.name}" now: a turn is running, or it is already active.`,
          );
        }
        return;
      case "new_chat":
        void this.action("/api/chats/new", {}, "New chat", "A new chat can start when the current turn ends.");
        return;
      case "list_chats":
        void this.postChatList();
        return;
      case "open_chat":
        if (typeof m.id === "string") {
          void this.action("/api/chats/resume", { id: m.id }, "Chats", "That chat can open when the current turn ends.");
        }
        return;
      case "delete_chat":
        if (typeof m.id === "string") void this.deleteChat(m.id);
        return;
      case "copy_code":
        if (typeof m.text === "string") this.host.copyToClipboard(m.text);
        return;
      case "pick_workspace_files":
      case "pick_mention":
        this.unavailable(
          "Files",
          `Remote mode: the files of this computer are not visible to ${this.label}. ` +
            "Files and terminal are those of the remote machine; paste the text or attach an image instead.",
        );
        return;
      case "remote_change_diff":
        if (typeof m.id === "string" && typeof m.path === "string") void this.changes.showDiff(m.id, m.path);
        return;
      case "remote_change_undo":
        if (m.all === true) void this.changes.undo({ all: true });
        else if (typeof m.id === "string") void this.changes.undo({ id: m.id });
        return;
      case "review_decision":
      case "view_diff":
        this.unavailable("Review", this.changes.unavailableText());
        return;
      case "open_verifiable_transcript":
        this.unavailable(
          "Transcript",
          `Remote mode: the transcript and its RunEventV1 record are on ${this.label}, under ~/.localharness/. Open them there.`,
        );
        return;
      default:
        return;
    }
  }

  /** One side of one changed file, for the editor's read-only documents. */
  changeContent(id: string, path: string, side: DiffSide): Promise<string> {
    return this.changes.content(id, path, side);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.queue = [];
    this.changes.dispose();
    this.client.dispose();
  }

  // --- host → webview --------------------------------------------------

  private onHostMessage(message: unknown): void {
    if (this.disposed) return;
    const translated = translateHostMessage(message, this.label);
    if (translated.state) {
      this.state = translated.state;
      this.busy = translated.state.busy === true;
      if (translated.state.permissionMode === "profile" && translated.state.policies) {
        this.profilePolicies = translated.state.policies;
      }
    }
    const type = (message as { type?: unknown }).type;
    if (type === "turn_started") this.busy = true;
    if (type === "turn_done") {
      this.busy = false;
      this.turnsDone += 1;
    }
    for (const outgoing of translated.webview) this.host.post(outgoing);
    // A reset zeroed the webview's queue counter: say again what is waiting.
    if (translated.bootstrap && this.queue.length > 0) this.postQueue();
    // A warning pending on the host when this device (re)connects arrives only inside the bootstrap: ask it here,
    // otherwise the turn waits on the host with no question on this device.
    if (translated.bootstrap) {
      for (const pending of translated.state?.pendingDecisions ?? []) {
        if (pending.kind === "warning") void this.answerWarning({ id: pending.id, detail: pending.detail });
        if (pending.kind === "consult") {
          void this.answerConsult({ id: pending.id, detail: pending.detail, sha256: pending.sha256 ?? "", bytes: pending.bytes ?? 0 });
        }
      }
    }
    if (translated.warning) void this.answerWarning(translated.warning);
    if (translated.consult) void this.answerConsult(translated.consult);
    // The change cards: after a bootstrap has drawn the tool calls they hang
    // on, when the host says the list changed, and when a turn or a policy
    // change decides whether Undo is admitted.
    if (
      translated.bootstrap ||
      type === "changes_updated" ||
      type === "turn_started" ||
      type === "turn_done" ||
      type === "session_state"
    ) {
      this.changes.scheduleRefresh(100, translated.bootstrap === true);
    }
    if (!this.busy) void this.drain();
  }

  private onConnection(state: RemoteConnection): void {
    this.connection = state;
    if (state.state === "connected") {
      this.outageNotified = false;
    } else if (state.state === "reconnecting" && state.retryInMs > 0 && !this.outageNotified && !this.disposed) {
      this.outageNotified = true;
      this.host.notifyWarning(
        `LocalHarness: not connected to the remote host ${this.label} (${state.reason}). Retrying in the background.`,
      );
    }
    if (!this.disposed) this.postRemoteState();
  }

  /** The banner: where this chat runs, and whether the link is up. */
  private postRemoteState(): void {
    const where = `remote: ${this.label} — files and terminal are on that machine`;
    const connection = this.connection;
    const text =
      connection.state === "connected"
        ? where
        : connection.state === "connecting"
          ? `${where} · connecting…`
          : connection.state === "reconnecting"
            ? `${where} · not connected: ${connection.reason}${connection.retryInMs > 0 ? ` · retrying in ${Math.ceil(connection.retryInMs / 1000)} s` : " · reconnecting"}`
            : `${where} · disconnected`;
    this.host.post({
      type: "remote_state",
      label: this.label,
      state: connection.state,
      text,
    });
  }

  // --- webview → host --------------------------------------------------

  private submit(text: string, images: string[] | undefined): void {
    if (text.trim() === "" && !images?.length) return;
    const message: QueuedMessage = { text, ...(images?.length ? { images } : {}) };
    this.queue.push(message);
    if (this.busy || this.sending) {
      this.postQueue();
      return;
    }
    void this.drain();
  }

  private async drain(): Promise<void> {
    if (this.busy || this.sending || this.disposed) return;
    const next = this.queue.shift();
    if (!next) return;
    this.postQueue();
    await this.send(next);
  }

  private async send(message: QueuedMessage): Promise<void> {
    this.sending = true;
    const doneBefore = this.turnsDone;
    let reply: RemoteReply;
    try {
      reply = await this.client.post("/api/messages", {
        text: message.text,
        ...(message.images ? { images: message.images } : {}),
      });
    } finally {
      this.sending = false;
    }
    if (this.disposed) return;
    if (reply.status === 202) {
      if (startsRemoteTurn(message.text, Boolean(message.images?.length))) {
        // The turn is ours and its turn_started may still be on the way: hold
        // the queue until its turn_done, unless that already went past.
        if (this.turnsDone === doneBefore) this.busy = true;
      } else if (!this.busy) {
        // A command is answered with a card and no turn: release the composer.
        this.host.post({ type: "turn_done" });
      }
      if (!this.busy) void this.drain();
      return;
    }
    if (reply.status === 409 && reply.body?.code === "vision_unavailable") {
      this.host.post({
        type: "image_unsupported",
        text: "The model on the remote host cannot see images; the message is back in the box.",
        draftText: message.text,
        images: message.images ?? [],
      });
      if (!this.busy) this.host.post({ type: "turn_done" });
      return;
    }
    if (reply.status === 409) {
      // The host is busy. When another device's turn is what holds it, its
      // turn_started is already on the stream, or about to be.
      if (!this.busy) await delay(RACE_GRACE_MS);
      if (this.disposed) return;
      if (this.busy) {
        this.queue.unshift(message);
        this.postQueue();
        this.host.post({
          type: "command_output",
          title: "Queued",
          text: `Another device started a turn on ${this.label} first. Your message is queued and will be sent when that turn ends.`,
          ok: true,
        });
        return;
      }
      this.returnDraft(message, `${this.label} refused the message (busy, or nothing to send). It is back in the box.`);
      return;
    }
    const reason = reply.status === 0
      ? `${this.label} is not reachable: ${reply.error ?? "no answer"}`
      : `${this.label} refused the message (${reply.status}${typeof reply.body?.error === "string" ? `: ${reply.body.error}` : reply.error ? `: ${reply.error}` : ""})`;
    this.returnDraft(message, `${reason}. It is back in the box.`);
  }

  /** Put a message back in the composer and release it, with the reason. */
  private returnDraft(message: QueuedMessage, text: string): void {
    this.host.post({
      type: "draft_returned",
      text,
      draftText: message.text,
      images: message.images ?? [],
    });
    if (!this.busy) this.host.post({ type: "turn_done" });
    // Anything queued behind it would now overtake it: keep the order by
    // returning those too, in one block of text.
    if (this.queue.length > 0) {
      const rest = this.queue.splice(0);
      this.postQueue();
      this.host.post({
        type: "command_output",
        title: "Not sent",
        text: rest.map((item) => item.text).join("\n\n"),
        ok: false,
      });
    }
  }

  private postQueue(): void {
    this.host.post({ type: "queue_state", count: this.queue.length });
  }

  private async decide(id: string, decision: "deny" | "allow_once" | "allow_session"): Promise<void> {
    const reply = await this.client.post(`/api/decisions/${encodeURIComponent(id)}`, { decision });
    if (reply.status === 200) return;
    if (reply.status === 404) {
      this.note("Approval", "That request was already answered (on another device, or the turn was stopped).", true);
      return;
    }
    this.failure("Approval", reply);
  }

  /**
   * A consultation preview from the host: never a silent wait. Shown and
   * asked when the editor can; refused at once when it cannot, so the turn
   * goes on and the model learns that nothing was sent.
   */
  private async answerConsult(preview: { id: string; detail: string; sha256: string; bytes: number }): Promise<void> {
    if (this.warningsAsked.has(preview.id)) return;
    this.warningsAsked.add(preview.id);
    const send = this.host.confirmConsult ? await this.host.confirmConsult(preview).catch(() => false) : false;
    if (this.disposed) return;
    const reply = await this.client.post(`/api/decisions/${encodeURIComponent(preview.id)}`, {
      decision: send ? "allow_once" : "deny",
    });
    if (reply.status !== 200 && reply.status !== 404) this.failure("Consultation", reply);
  }

  private async answerWarning(warning: { id: string; detail: string }): Promise<void> {
    if (this.warningsAsked.has(warning.id)) return;
    this.warningsAsked.add(warning.id);
    const keep = await this.host.confirmWarning(warning.detail);
    if (this.disposed) return;
    const reply = await this.client.post(`/api/decisions/${encodeURIComponent(warning.id)}`, {
      decision: keep ? "allow_once" : "deny",
    });
    if (reply.status !== 200 && reply.status !== 404) this.failure("Warning", reply);
  }

  private async setPermissionMode(mode: ChatPermissionMode): Promise<void> {
    // An older host's "allow" overrides the profile's denies on every device; locally "Allow" never does.
    if (mode === "allow" && this.profileDenies()) {
      this.note(
        "Permissions",
        `"Allow" on ${this.label} would override what its profile denies, on every device. ` +
          "Change the profile on the host instead.",
        false,
      );
      if (this.state) for (const message of stateMessages(this.state, this.label)) this.host.post(message);
      return;
    }
    // The host has the same four modes: each is sent as it is.
    await this.stateAction("/api/permissions", { mode }, "Permissions", "Permissions can change when the current turn ends.");
  }

  /** Whether the host's profile denies files, terminal or MCP; unknown counts as yes (the careful side). */
  private profileDenies(): boolean {
    // A host that says so keeps the profile's denies under `allow`: nothing to guard.
    // Older hosts do not say it, and keep the guard.
    if (this.state?.deniesHold === true) return false;
    const policies = this.profilePolicies;
    if (!policies) return true;
    return policies.files === "deny" || policies.terminal === "deny" || policies.mcp === "deny";
  }

  /**
   * An action whose answer is a snapshot. Whatever the outcome, the webview's
   * controls are set back from the host's state: a refused switch must not
   * leave a selector showing a choice that did not happen.
   */
  private async stateAction(path: string, body: Record<string, unknown>, title: string, busyText: string): Promise<void> {
    const reply = await this.client.post(path, body);
    const state = reply.body?.state;
    if (reply.status === 200 && state && typeof state === "object") {
      this.state = state as RemoteSnapshot;
    } else if (reply.status === 409) {
      this.note(title, busyText, false);
    } else {
      this.failure(title, reply);
    }
    if (this.state) for (const message of stateMessages(this.state, this.label)) this.host.post(message);
  }

  /** A plain action; the host publishes its consequences on the stream. */
  private async action(path: string, body: Record<string, unknown>, title: string, busyText?: string): Promise<void> {
    const reply = await this.client.post(path, body);
    if (reply.status >= 200 && reply.status < 300) return;
    if (reply.status === 409 && busyText) {
      this.note(title, busyText, false);
      return;
    }
    if (reply.status === 404) {
      this.note(title, "Not found on the remote host.", false);
      return;
    }
    this.failure(title, reply);
  }

  private async postChatList(): Promise<void> {
    const reply = await this.client.get("/api/chats");
    const chats = Array.isArray(reply.body?.chats) ? (reply.body.chats as Array<Record<string, unknown>>) : [];
    const currentId = reply.body?.currentId;
    this.host.post({
      type: "chat_list",
      chats: chats
        .filter((chat) => typeof chat.id === "string")
        .map((chat) => ({
          id: chat.id,
          title: typeof chat.title === "string" ? chat.title : String(chat.id),
          lastModified: chat.lastModified,
          active: chat.id === currentId,
          canDelete: chat.id !== currentId,
        })),
      background: { running: 0, unread: 0, attention: 0, total: 0 },
    });
    if (reply.status !== 200) this.failure("Chats", reply);
  }

  private async deleteChat(id: string): Promise<void> {
    await this.action("/api/chats/delete", { id }, "Chats", "The current chat cannot be deleted.");
    await this.postChatList();
  }

  private unavailable(title: string, text: string): void {
    this.note(title, text, false);
  }

  private note(title: string, text: string, ok: boolean): void {
    this.host.post({ type: "command_output", title, text, ok });
  }

  private failure(title: string, reply: RemoteReply): void {
    const reason = reply.status === 0
      ? `${this.label} is not reachable: ${reply.error ?? "no answer"}`
      : `${this.label} answered ${reply.status}${typeof reply.body?.error === "string" ? `: ${reply.body.error}` : reply.error ? `: ${reply.error}` : ""}`;
    this.note(title, reason, false);
  }
}

/** Pictures from the composer: data URLs only, at most four; the host re-checks. */
function remoteImages(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const images = value
    .filter((item): item is string => typeof item === "string" && /^data:image\/(?:png|jpe?g|webp|gif);base64,/iu.test(item))
    .slice(0, 4);
  return images.length > 0 ? images : undefined;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
