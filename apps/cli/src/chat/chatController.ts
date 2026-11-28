/** Persistence and selection of interactive CLI chats. */

import {
  latestChatProfile,
  Transcript,
  transcriptJsonlBytes,
} from "@localharness/core";
import type { TranscriptEvent } from "@localharness/protocol";
import {
  createChatStorage,
  resolveChatPath,
  type ChatRecorder,
  type ChatStorage,
  type ChatSummary,
} from "@localharness/tools-node";

export interface ChatProfileIdentity {
  profile: string;
  model?: string;
  location: "local" | "remote";
}

export interface ReopenedChat {
  id: string;
  events: TranscriptEvent[];
}

/** Owns the writer/transcript pair so replacing a chat cannot split them. */
export class ChatController {
  writer: ChatRecorder;
  transcript: Transcript;
  private persistedPrefix: TranscriptEvent[] = [];

  constructor(
    private readonly workspaceRoot: string,
    private readonly render: (event: TranscriptEvent) => void,
    profile: ChatProfileIdentity,
    readonly storage: ChatStorage = createChatStorage(),
  ) {
    this.writer = storage.openWriter(workspaceRoot);
    this.transcript = this.createTranscript();
    this.appendProfile(profile);
  }

  async list(query?: string): Promise<ChatSummary[]> {
    await this.writer.flush();
    return filterChats(await this.storage.list(this.workspaceRoot), query);
  }

  async startNew(profile: ChatProfileIdentity): Promise<void> {
    await this.writer.flush();
    await this.release();
    this.persistedPrefix = [];
    this.writer = this.storage.openWriter(this.workspaceRoot);
    this.transcript = this.createTranscript();
    this.appendProfile(profile);
  }

  async reopen(id: string, profile: ChatProfileIdentity): Promise<ReopenedChat> {
    const filePath = resolveChatPath(this.workspaceRoot, id);
    await this.writer.flush();
    const events = await this.storage.readEvents(filePath);
    if (events.length === 0) return { id, events };

    await this.release();
    this.persistedPrefix = [...events];
    this.writer = this.storage.openWriter(this.workspaceRoot, { path: filePath, events });
    this.transcript = this.createTranscript(events);
    if (latestChatProfile(events)?.profile !== profile.profile) this.appendProfile(profile);
    return { id, events };
  }

  /**
   * Let go of the current chat's mirror client, if it has one. Called when the
   * writer is about to be replaced and on the way out: a client per chat ever
   * opened would keep its heartbeat and its held read for the whole session.
   */
  async release(): Promise<void> {
    await this.writer.close?.().catch(() => undefined);
  }

  /** Persisted prefix plus events appended by the current live session. */
  allEvents(): readonly TranscriptEvent[] {
    return [...this.persistedPrefix, ...this.transcript.all()];
  }

  appendProfile(profile: ChatProfileIdentity): void {
    this.transcript.append({
      type: "chat_profile",
      profile: profile.profile,
      ...(profile.model ? { model: profile.model } : {}),
      location: profile.location,
    });
  }

  private createTranscript(events: TranscriptEvent[] = []): Transcript {
    return new Transcript(
      (event) => {
        this.render(event);
        this.writer.listener(event);
      },
      events.length === 0 ? 0 : events[events.length - 1]!.seq + 1,
      events.length === 0 ? 0 : transcriptJsonlBytes(events),
    );
  }
}

/** Case-insensitive search over stable id and human title. */
export function filterChats(chats: readonly ChatSummary[], query?: string): ChatSummary[] {
  const needle = query?.trim().toLocaleLowerCase();
  if (!needle) return [...chats];
  return chats.filter(
    (chat) =>
      chat.id.toLocaleLowerCase().includes(needle) ||
      chat.title.toLocaleLowerCase().includes(needle),
  );
}
