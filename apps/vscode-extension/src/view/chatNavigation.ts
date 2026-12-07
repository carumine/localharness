/**
 * Chat navigation: list, open, create and delete chats. The controller owns
 * the navigation rules — keep live turns running, replay reopened transcripts,
 * mark read-only legacy chats — but it never touches the VS Code
 * view directly: it only sees the narrow host contract below, so navigation is
 * testable without building a webview, MCP servers or a profile catalog.
 */

import { isTranscriptOnlyEvent, outsideTranscriptView, type TranscriptEvent } from "@localharness/protocol";
import type { ChatSummary } from "@localharness/tools-node";
import type { ResumedChat } from "../chat/session.js";

/** The slice of a live session navigation needs to reason about. */
export interface ChatSessionHandle {
  /** A turn is running; it may continue while another chat is visible. */
  readonly busy: boolean;
  readonly queuedMessageCount: number;
  /** Legacy advisor archive: replayable, never continuable. */
  readonly readOnly: boolean;
  /** The JSONL file identifying the chat on screen. */
  readonly transcriptPath: string | undefined;
  flush(): Promise<void>;
  dispose(): Promise<void>;
}

/** Persistence boundary: the transcript directory IS the chat store. */
export interface ChatNavigationStore {
  /** Validate an untrusted webview id and resolve it to a file path. */
  resolvePath(workspaceRoot: string, id: string): string;
  readEvents(filePath: string): Promise<TranscriptEvent[]>;
  list(workspaceRoot: string): Promise<ChatSummary[]>;
  delete(workspaceRoot: string, id: string): Promise<void>;
}

/**
 * The narrow contract towards ChatViewProvider. Nothing here exposes the
 * webview object, profile resources or MCP/LSP wiring: the provider answers
 * readiness questions, swaps sessions and forwards messages.
 */
export interface ChatNavigationHost {
  /** Workspace folder, or undefined before initialization. */
  workspaceRoot(): string | undefined;
  /** Webview, workspace and config are all resolved. */
  isReady(): boolean;
  session(): ChatSessionHandle | undefined;
  sessions(): readonly ChatSessionHandle[];
  sessionByPath(filePath: string): ChatSessionHandle | undefined;
  /** True while the provider is switching model profiles. */
  profileSwitching(): boolean;
  /** Install a fresh or resumed session; started once the renderer is ready. */
  replaceSession(resume?: ResumedChat): ChatSessionHandle;
  /** Make an already-live chat current without stopping any other chat. */
  activateSession(session: ChatSessionHandle): void;
  /** Replay the cached renderer timeline of an already-live chat. */
  replaySession(session: ChatSessionHandle): void;
  /** Retire one selected live chat and remove it from the registry. */
  removeSession(session: ChatSessionHandle): Promise<void>;
  chatActivity(filePath: string): {
    busy: boolean;
    queuedMessageCount: number;
    unread: boolean;
    attention: boolean;
  } | undefined;
  backgroundActivity(): { running: number; unread: number; attention: number; total: number };
  post(message: unknown): void;
  notifyInfo(text: string): void;
  notifyError(text: string): void;
  /**
   * Adopt the profile a reopened chat was written with. Returns false — after
   * reporting to the user — when the chat cannot be opened under it.
   */
  adoptChatProfile(events: readonly TranscriptEvent[]): Promise<boolean>;
  /** Refresh the profile metadata shown in the composer. */
  postProfileState(): void;
  /**
   * Refresh what the view says the chat on screen is: an empty chat gets the
   * starting page, a chat with a history gets its history. Posted last in every
   * navigation, after the reset and any replay, so the view never shows the
   * starting page over a conversation that is already being redrawn.
   */
  postChatState(): void;
}

const READ_ONLY_REASON =
  "Legacy advisor chats are read-only audit records; continue in the linked source chat.";

export class ChatNavigationController {
  constructor(
    private readonly host: ChatNavigationHost,
    private readonly store: ChatNavigationStore,
  ) {}

  /**
   * Show a fresh, empty chat. The previous live session and transcript remain
   * available in the history list; nothing is carried into the new context.
   * The new chat is the view's starting page and stays off disk until its
   * first message, so changing your mind here costs nothing.
   */
  async startNewChat(): Promise<void> {
    if (!this.host.isReady()) return;
    if (this.navigationBlocked()) return;
    this.host.replaceSession();
    this.host.post({ type: "chat_reset" });
    this.host.post({ type: "chat_mode", readOnly: false });
    this.host.postProfileState();
    this.host.postChatState();
  }

  /**
   * Reopen a persisted chat: flush and retire the current session, replay the
   * stored events into the webview (the renderer redraws exactly what the
   * audit log says happened), and seed a new session from those same events.
   * The webview-supplied id never reaches the filesystem unvalidated.
   */
  async openChat(id: string): Promise<void> {
    if (!this.host.isReady()) return;
    if (this.navigationBlocked()) return;
    const workspaceRoot = this.host.workspaceRoot();
    if (!workspaceRoot) return;
    let filePath: string;
    try {
      filePath = this.store.resolvePath(workspaceRoot, id);
    } catch {
      return;
    }
    // Reopening the chat already on screen would only redraw it.
    if (filePath === this.host.session()?.transcriptPath) return;

    const live = this.host.sessionByPath(filePath);
    if (live) {
      this.host.activateSession(live);
      this.host.post({ type: "chat_reset" });
      this.host.replaySession(live);
      this.host.post({
        type: "chat_mode",
        readOnly: live.readOnly,
        reason: live.readOnly ? READ_ONLY_REASON : undefined,
      });
      this.host.postProfileState();
      this.host.postChatState();
      return;
    }

    let events: TranscriptEvent[];
    try {
      events = await this.store.readEvents(filePath);
    } catch (error) {
      this.host.notifyError(
        `LocalHarness: could not open chat: ${String(error)}`,
      );
      return;
    }
    if (!(await this.host.adoptChatProfile(events))) return;

    const session = this.host.replaceSession({ filePath, events });
    this.host.post({ type: "chat_reset" });
    // Raw reasoning kept for a rebuild only: the webview draws nothing from it.
    for (const event of events) {
      if (!isTranscriptOnlyEvent(event)) this.host.post({ type: "event", event: outsideTranscriptView(event) });
    }
    this.host.post({
      type: "chat_mode",
      readOnly: session.readOnly,
      reason: session.readOnly ? READ_ONLY_REASON : undefined,
    });
    this.host.postProfileState();
    this.host.postChatState();
  }

  /**
   * Delete one chat's transcript. Deleting the chat currently on screen also
   * retires its session first — flushing before rm, so no late append can
   * resurrect the file — and lands the user in a fresh chat.
   */
  async deleteChat(id: string): Promise<void> {
    const workspaceRoot = this.host.workspaceRoot();
    if (!workspaceRoot) return;
    let filePath: string;
    try {
      filePath = this.store.resolvePath(workspaceRoot, id);
    } catch {
      return;
    }
    const isCurrent = filePath === this.host.session()?.transcriptPath;
    const live = this.host.sessionByPath(filePath);
    if (live?.busy) {
      this.host.notifyInfo(
        "LocalHarness: stop or wait for that chat before deleting it.",
      );
      return;
    }
    if (live) await this.host.removeSession(live);
    try {
      await this.store.delete(workspaceRoot, id);
    } catch (error) {
      this.host.notifyError(
        `LocalHarness: could not delete chat: ${String(error)}`,
      );
    }
    if (isCurrent && this.host.isReady()) {
      this.host.replaceSession();
      this.host.post({ type: "chat_reset" });
      // Deleting the chat on screen lands on the starting page, not on a chat
      // that was silently created to replace it.
      this.host.postChatState();
    }
    await this.postChatList();
  }

  /**
   * Send the current history to the webview. The live session is flushed
   * first so the directory scan reflects even the newest turn's title.
   */
  async postChatList(): Promise<void> {
    const workspaceRoot = this.host.workspaceRoot();
    if (!workspaceRoot) return;
    try {
      await Promise.all(this.host.sessions().map((session) => session.flush()));
      const activePath = this.host.session()?.transcriptPath;
      const chats = await this.store.list(workspaceRoot);
      this.host.post({
        type: "chat_list",
        chats: chats.map((chat) => ({
          id: chat.id,
          title: chat.title,
          lastModified: chat.lastModified,
          active: chat.filePath === activePath,
          ...this.host.chatActivity(chat.filePath),
        })),
        background: this.host.backgroundActivity(),
      });
    } catch (error) {
      this.host.notifyError(
        `LocalHarness: could not list chats: ${String(error)}`,
      );
    }
  }

  /** Profile and attachment actions still use this stricter readiness gate. */
  turnInFlight(): boolean {
    if (this.host.profileSwitching()) {
      this.host.notifyInfo("LocalHarness: wait for the model switch to finish.");
      return true;
    }
    if (!this.host.session()?.busy) return false;
    this.host.notifyInfo(
      "LocalHarness: wait for the current turn to finish before switching chats.",
    );
    return true;
  }

  private navigationBlocked(): boolean {
    if (!this.host.profileSwitching()) return false;
    this.host.notifyInfo("LocalHarness: wait for the model switch to finish.");
    return true;
  }
}
