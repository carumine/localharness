/**
 * Live chat registry for the single VS Code sidebar renderer.
 *
 * Every session keeps running and persisting independently. Only the active
 * entry may write to the webview; inactive entries retain a bounded
 * presentation timeline so reopening one can redraw an in-flight turn,
 * including a pending approval, without mixing it into another chat.
 */

export interface LiveChatSession {
  readonly transcriptPath: string | undefined;
  readonly busy: boolean;
  readonly queuedMessageCount: number;
  dispose(): Promise<void>;
}

export interface LiveChatMetadata<TConfig> {
  profileName: string;
  config: TConfig;
  /** Endpoint identity used to tell a shared model server from another one. */
  serverKey?: string;
}

export interface LiveChatActivity {
  busy: boolean;
  queuedMessageCount: number;
  unread: boolean;
  attention: boolean;
}

export interface LiveChatEntry<
  TSession extends LiveChatSession,
  TConfig,
> extends LiveChatMetadata<TConfig> {
  session: TSession;
  messages: unknown[];
  unread: boolean;
  pendingApprovals: Set<string>;
  pendingReviews: Set<string>;
}

export interface RecordedChatMessage {
  deliver: boolean;
  completedInBackground: boolean;
  activityChanged: boolean;
}

type MessageRecord = Record<string, unknown>;

export class LiveChats<
  TSession extends LiveChatSession,
  TConfig,
> {
  private readonly byPath = new Map<string, LiveChatEntry<TSession, TConfig>>();
  private activeEntry: LiveChatEntry<TSession, TConfig> | undefined;

  register(
    session: TSession,
    metadata: LiveChatMetadata<TConfig>,
    initialMessages: readonly unknown[] = [],
  ): LiveChatEntry<TSession, TConfig> {
    const path = session.transcriptPath;
    if (!path) throw new Error("a live chat needs a transcript path");
    const entry: LiveChatEntry<TSession, TConfig> = {
      session,
      ...metadata,
      messages: [...initialMessages],
      unread: false,
      pendingApprovals: new Set(),
      pendingReviews: new Set(),
    };
    this.byPath.set(path, entry);
    return entry;
  }

  /** Activate and return the complete renderer timeline for this live chat. */
  activate(session: TSession): readonly unknown[] {
    const entry = this.entryFor(session);
    if (!entry) return [];
    this.activeEntry = entry;
    entry.unread = false;
    return [...entry.messages];
  }

  active(): LiveChatEntry<TSession, TConfig> | undefined {
    return this.activeEntry;
  }

  find(path: string): LiveChatEntry<TSession, TConfig> | undefined {
    return this.byPath.get(path);
  }

  entries(): readonly LiveChatEntry<TSession, TConfig>[] {
    return [...this.byPath.values()];
  }

  activity(path: string): LiveChatActivity | undefined {
    const entry = this.byPath.get(path);
    if (!entry) return undefined;
    return this.entryActivity(entry);
  }

  backgroundActivity(): { running: number; unread: number; attention: number; total: number } {
    let running = 0;
    let unread = 0;
    let attention = 0;
    let total = 0;
    for (const entry of this.byPath.values()) {
      if (entry === this.activeEntry) continue;
      if (entry.session.busy) running += 1;
      if (entry.unread) unread += 1;
      const needsAttention = entry.pendingApprovals.size + entry.pendingReviews.size > 0;
      if (needsAttention) attention += 1;
      if (entry.session.busy || entry.unread || needsAttention) total += 1;
    }
    return { running, unread, attention, total };
  }

  /**
   * Whether another live chat is using the same model endpoint while this one
   * is visible. A busy chat on a different endpoint is not evidence about this
   * server, so it does not set the status.
   */
  serverBusy(): boolean {
    const active = this.activeEntry;
    if (!active?.serverKey) return false;
    for (const entry of this.byPath.values()) {
      if (
        entry !== active &&
        entry.session.busy &&
        entry.serverKey === active.serverKey
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Record first, then tell the provider whether the message belongs on screen.
   * Completed turns are compacted to durable transcript/status messages; raw
   * token deltas are only needed while a turn is still in flight.
   */
  record(session: TSession, message: unknown): RecordedChatMessage {
    const entry = this.entryFor(session);
    if (!entry) {
      return { deliver: false, completedInBackground: false, activityChanged: false };
    }
    const record = asRecord(message);
    const type = typeof record?.type === "string" ? record.type : undefined;
    const was = this.entryActivity(entry);

    updatePending(entry, record);
    entry.messages.push(message);
    const deliver = entry === this.activeEntry;
    if (!deliver && isUnreadActivity(type)) entry.unread = true;
    if (type === "turn_done") compactCompletedTimeline(entry);

    const now = this.entryActivity(entry);
    return {
      deliver,
      completedInBackground: type === "turn_done" && !deliver,
      activityChanged:
        type === "turn_started" ||
        type === "turn_done" ||
        type === "queue_state" ||
        was.busy !== now.busy ||
        was.queuedMessageCount !== now.queuedMessageCount ||
        was.unread !== now.unread ||
        was.attention !== now.attention,
    };
  }

  remove(session: TSession): void {
    const path = session.transcriptPath;
    if (!path) return;
    const entry = this.byPath.get(path);
    if (!entry || entry.session !== session) return;
    this.byPath.delete(path);
    if (this.activeEntry === entry) this.activeEntry = undefined;
  }

  async disposeAll(): Promise<void> {
    const sessions = [...this.byPath.values()].map((entry) => entry.session);
    this.byPath.clear();
    this.activeEntry = undefined;
    await Promise.allSettled(sessions.map((session) => session.dispose()));
  }

  private entryFor(session: TSession): LiveChatEntry<TSession, TConfig> | undefined {
    const path = session.transcriptPath;
    if (!path) return undefined;
    const entry = this.byPath.get(path);
    return entry?.session === session ? entry : undefined;
  }

  private entryActivity(entry: LiveChatEntry<TSession, TConfig>): LiveChatActivity {
    return {
      busy: entry.session.busy,
      queuedMessageCount: entry.session.queuedMessageCount,
      unread: entry.unread,
      attention: entry.pendingApprovals.size + entry.pendingReviews.size > 0,
    };
  }
}

function asRecord(message: unknown): MessageRecord | undefined {
  return message !== null && typeof message === "object"
    ? message as MessageRecord
    : undefined;
}

function stringField(record: MessageRecord | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" ? value : undefined;
}

function updatePending<TSession extends LiveChatSession, TConfig>(
  entry: LiveChatEntry<TSession, TConfig>,
  record: MessageRecord | undefined,
): void {
  const type = stringField(record, "type");
  if (type === "approval_requested") {
    const id = stringField(record, "approvalId");
    if (id) entry.pendingApprovals.add(id);
  } else if (type === "approval_resolved") {
    const id = stringField(record, "approvalId");
    if (id) entry.pendingApprovals.delete(id);
  } else if (type === "review_requested") {
    const id = stringField(record, "reviewId");
    if (id) entry.pendingReviews.add(id);
  } else if (type === "review_resolved") {
    const id = stringField(record, "reviewId");
    if (id) entry.pendingReviews.delete(id);
  } else if (type === "event") {
    const event = asRecord(record?.event);
    if (stringField(event, "type") !== "tool_call_finished") return;
    const callId = stringField(event, "callId");
    if (!callId) return;
    entry.pendingApprovals.delete(callId);
    entry.pendingReviews.delete(callId);
  }
}

function isUnreadActivity(type: string | undefined): boolean {
  return type === "event" ||
    type === "delta" ||
    type === "reasoning_delta" ||
    type === "approval_requested" ||
    type === "review_requested" ||
    type === "turn_done";
}

const COMPLETED_TIMELINE_TYPES = new Set([
  "event",
  "status",
  "permission_state",
  "session_cost",
  "context",
  "queue_state",
  "image_unsupported",
]);

function compactCompletedTimeline<TSession extends LiveChatSession, TConfig>(
  entry: LiveChatEntry<TSession, TConfig>,
): void {
  entry.messages = entry.messages.filter((message) => {
    const type = stringField(asRecord(message), "type");
    return type !== undefined && COMPLETED_TIMELINE_TYPES.has(type);
  });
}
