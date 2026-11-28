/**
 * The hub's copy of a chat that runs somewhere else.
 *
 * A mirrored chat is not a session: nothing here composes a model, admits a
 * tool or runs a command. The machine that owns the chat pushes copies of its
 * transcript events here; this module appends them to a file and hands them
 * back to whoever is watching. The owner stays the only place where the chat
 * can be steered — the hub is a viewer with a mailbox.
 *
 * One directory per mirrored chat under `~/.localharness/web-mirror/`, mode
 * 0700, with three files:
 *
 *   `events.jsonl`  the events, through the storage codec: encrypted at rest
 *                   when the host's chats are, under a purpose of their own so
 *                   a mirror file can never be replayed as a real transcript;
 *   `input.jsonl`   the messages a viewer asked to hand to the owner, through
 *                   the same codec, for as long as the owner has not picked
 *                   them up. Text with no meaning here: the hub never runs it,
 *                   and only the owner decides whether it becomes a message;
 *   `meta.json`     what the owner declared (host, workspace, profile, whether
 *                   it takes input at all) and how far the copy got (sequence,
 *                   bytes, last time it was heard from). Written whole, through
 *                   a temporary file and a rename, so a crash leaves the
 *                   previous version rather than half a record.
 *
 * The sequence is the whole consistency story. A batch says which event index
 * it starts at; if that is not the next one the hub has, the batch is refused
 * with the index it expects and the owner resynchronises by re-sending from
 * zero with `reset`. Nothing is silently dropped and nothing is written twice,
 * which is what makes a re-delivered batch after a dropped connection harmless.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, truncate, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { TranscriptEvent } from "@localharness/protocol";
import {
  createTranscriptWriter,
  type LineCodec,
  plainCodec,
  readChatEvents,
  type TranscriptWriter,
} from "@localharness/tools-node";

/** A mirror id is a plain token: no path, no separator, bounded in length. */
export const MIRROR_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

/** Default ceilings, all overridable: a hub must not be filled by a mirror. */
export const DEFAULT_MIRROR_MAX_CHAT_BYTES = 64 * 1024 * 1024;
export const DEFAULT_MIRROR_MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
export const DEFAULT_MIRROR_RETENTION_DAYS = 7;
/**
 * How often a running hub forgets the copies past retention. Well inside a
 * window counted in days; a hub that only pruned at startup would keep a quiet
 * copy for as long as it stayed up.
 */
export const MIRROR_PRUNE_INTERVAL_MS = 3_600_000;
/** A mirror quieter than this is shown as disconnected rather than live. */
export const MIRROR_LIVE_WINDOW_MS = 120_000;
/**
 * How much a viewer may leave waiting for the owner: a few messages, each the
 * size of a message. A phone that keeps typing must not turn the hub's disk
 * into someone's queue, and a text this long is not a message anyway.
 */
export const MIRROR_INPUT_MAX_ITEMS = 16;
export const MIRROR_INPUT_MAX_CHARS = 4000;
/**
 * How much of what an owner declares about itself is kept: a host label and a
 * profile name are short, a workspace is a path. An owner cannot make a row of
 * the list, or the metadata file, as large as it likes.
 */
export const MIRROR_HOST_MAX_CHARS = 60;
export const MIRROR_PROFILE_MAX_CHARS = 60;
export const MIRROR_WORKSPACE_MAX_CHARS = 512;

/** One message a viewer left for the owner, as the queue holds it. */
export interface MirrorInput {
  /** Opaque id minted here; the owner may quote it, nothing keys off it. */
  id: string;
  /** Exactly what the viewer typed. The hub gives it no meaning. */
  text: string;
  /** When it arrived here, ISO. */
  at: string;
}

/** What the owner says about itself; shown to the viewer exactly as sent. */
export interface MirrorOrigin {
  /** Machine name the owner declares (its `hostname`, unless overridden). */
  host: string;
  /** Workspace path on the owner, as text: the hub never reads that path. */
  workspace: string;
  /** Profile name the chat is running under on the owner. */
  profile: string;
}

/** One mirrored chat, as the hub knows it. */
export interface MirrorChat extends MirrorOrigin {
  id: string;
  /**
   * The first words the owner's user typed, as the list labels this copy.
   *
   * Derived here from the events already in the copy rather than sent by the
   * owner: an owner that is an older build, or a CLI that never named its
   * transcript, still gets a readable row, and nothing new leaves the machine
   * that was not already mirrored. Empty until a `user_message` arrives.
   */
  title: string;
  /** How many events the copy holds; also the index the next batch must start at. */
  stored: number;
  /** Bytes of the JSONL file, counted when the batch was written. */
  bytes: number;
  /** When this copy was created on the hub. */
  startedAt: string;
  /** When the last batch arrived — the heartbeat the page shows. */
  lastSeenAt: string;
  /** True when the ceiling was reached and further batches are refused. */
  full: boolean;
  /**
   * Whether the owner takes text from a viewer for this chat. Off unless the
   * owner said so in a batch: a hub cannot accept input nobody asked for, and
   * an owner that switches it off stops being offered input with its next batch.
   */
  acceptsInput: boolean;
}

/** One batch of events pushed by an owner. */
export interface MirrorBatch {
  /** Index of the first event in this batch; must equal `stored`. */
  from: number;
  /** The events themselves, as the owner's transcript holds them. */
  events: readonly unknown[];
  /** Resynchronise: drop what is here and take this as the beginning. */
  reset?: boolean;
  origin?: Partial<MirrorOrigin>;
  /**
   * Whether the owner will pick up text a viewer leaves. Sent with every batch
   * so the hub's answer always matches what the owner wants right now; absent
   * counts as false, which is what a client that never heard of it means.
   */
  acceptsInput?: boolean;
}

/** What queuing one viewer message for the owner came to. */
export type MirrorQueueResult =
  | { ok: true; pending: number }
  /** The owner of this copy does not take input. */
  | { ok: false; reason: "no-input" }
  /** Empty text, text too long, or an id that is not a token. */
  | { ok: false; reason: "invalid" }
  /** The owner has not picked the earlier ones up. */
  | { ok: false; reason: "queue-full" }
  /** The queue could not be written: the text did not arrive. */
  | { ok: false; reason: "write-failed" };

export type MirrorIngestResult =
  | { ok: true; chat: MirrorChat }
  /**
   * A batch with no events for a copy this hub does not hold, or a reset to
   * nothing: there is no copy afterwards, and none is created. `removed` says
   * whether a copy existed and was dropped by the reset.
   */
  | { ok: true; chat: undefined; removed: boolean }
  /** The copy is behind or ahead of the batch: the owner must resynchronise. */
  | { ok: false; reason: "sequence"; expected: number }
  /** A body that is not a batch of events, or an id that is not a token. */
  | { ok: false; reason: "invalid" }
  /** This chat's copy reached its ceiling. */
  | { ok: false; reason: "chat-full" }
  /** The hub is full and pruning did not free enough room. */
  | { ok: false; reason: "hub-full" }
  /**
   * The events could not be written (a disk error). Nothing was counted, the
   * writer was let go, and the same batch can be sent again.
   */
  | { ok: false; reason: "write-failed" };

/** The first words of the first user message, bounded: a row label, not a quote. */
function deriveTitle(events: readonly TranscriptEvent[]): string {
  for (const event of events) {
    if ((event as { type?: unknown }).type !== "user_message") continue;
    const text = (event as { text?: unknown }).text;
    if (typeof text !== "string") continue;
    const first = text.trim().split(/\s+/).slice(0, 14).join(" ");
    if (first === "") continue;
    return first.length > 90 ? `${first.slice(0, 89)}…` : first;
  }
  return "";
}

export interface MirrorStoreOptions {
  /** Default `~/.localharness/web-mirror`. */
  directory?: string;
  /** A fresh codec per file opened; absent, the copies are plain. */
  codec?: () => LineCodec;
  maxChatBytes?: number;
  maxTotalBytes?: number;
  retentionDays?: number;
  /** Injectable for tests; default `Date.now()`. */
  now?: () => number;
}

function mirrorDirectory(): string {
  return join(homedir(), ".localharness", "web-mirror");
}

/** The events of a batch must be objects carrying a `type`, like a transcript. */
function usableEvents(value: unknown): TranscriptEvent[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const events: TranscriptEvent[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
    if (typeof (item as { type?: unknown }).type !== "string") return undefined;
    events.push(item as TranscriptEvent);
  }
  return events;
}

/**
 * Append-only store of the mirrored chats of this hub.
 *
 * Every mutation of one chat runs after the previous one: the class keeps a
 * promise chain per chat, so two batches arriving while the first is still on
 * its way to disk cannot both read `stored` and write over each other.
 */
export class MirrorStore {
  private readonly directory: string;
  private readonly codecFor: () => LineCodec;
  private readonly maxChatBytes: number;
  private readonly maxTotalBytes: number;
  private readonly retentionMs: number;
  private readonly now: () => number;
  /** One writer per chat, kept open: it owns the segment header of its file. */
  private readonly writers = new Map<string, TranscriptWriter>();
  /** One writer per chat for the queue of viewer messages, same reason. */
  private readonly inputWriters = new Map<string, TranscriptWriter>();
  /** Messages waiting for the owner, counted once per chat rather than per look. */
  private readonly pending = new Map<string, number>();
  private readonly chats = new Map<string, MirrorChat>();
  /** One mutation at a time per chat id. */
  private readonly chains = new Map<string, Promise<unknown>>();
  /** The periodic prune of `startRetention`, stopped by `close`. */
  private retentionTimer: ReturnType<typeof setInterval> | undefined;

  constructor(options: MirrorStoreOptions = {}) {
    this.directory = options.directory ?? mirrorDirectory();
    this.codecFor = options.codec ?? (() => plainCodec);
    this.maxChatBytes = options.maxChatBytes ?? DEFAULT_MIRROR_MAX_CHAT_BYTES;
    this.maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MIRROR_MAX_TOTAL_BYTES;
    this.retentionMs = (options.retentionDays ?? DEFAULT_MIRROR_RETENTION_DAYS) * 86_400_000;
    this.now = options.now ?? Date.now;
  }

  get root(): string {
    return this.directory;
  }

  /** The mirrored chats, the one heard from most recently first. */
  async list(): Promise<MirrorChat[]> {
    await this.loadAll();
    return [...this.chats.values()].sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
  }

  /** One mirrored chat, or undefined when the id is unknown or malformed. */
  async get(id: string): Promise<MirrorChat | undefined> {
    if (!MIRROR_ID.test(id)) return undefined;
    await this.load(id);
    return this.chats.get(id);
  }

  /** The events of one mirrored chat, decoded from disk. */
  async read(id: string): Promise<TranscriptEvent[]> {
    if (!MIRROR_ID.test(id)) return [];
    await this.load(id);
    if (!this.chats.has(id)) return [];
    return readChatEvents(this.eventsPath(id), this.codecFor());
  }

  /**
   * Queue one message a viewer left for the owner of this copy.
   *
   * The hub holds the text and gives it no meaning: it is not a command, not an
   * approval, not a message to a model, and nothing here runs it. Only the
   * owner reads the queue back, and only the owner decides whether the text
   * becomes a message in a chat it controls. Refused when the owner never asked
   * for input, or when it has not picked up what is already waiting.
   */
  async queueInput(id: string, text: string): Promise<MirrorQueueResult> {
    if (!MIRROR_ID.test(id)) return { ok: false, reason: "invalid" };
    const message = typeof text === "string" ? text.trim() : "";
    if (message === "" || message.length > MIRROR_INPUT_MAX_CHARS) return { ok: false, reason: "invalid" };
    return this.serialized(id, async () => {
      await this.load(id);
      const chat = this.chats.get(id);
      if (chat === undefined || !chat.acceptsInput) return { ok: false, reason: "no-input" };
      const waiting = await this.pendingCount(id);
      if (waiting >= MIRROR_INPUT_MAX_ITEMS) return { ok: false, reason: "queue-full" };
      const item: MirrorInput = {
        id: randomUUID(),
        text: message,
        at: new Date(this.now()).toISOString(),
      };
      const before = await this.fileBytes(this.inputPath(id));
      try {
        const writer = this.inputWriterFor(id);
        writer.listener({ type: "mirror_input", ...item } as unknown as TranscriptEvent);
        await writer.flush();
      } catch {
        // Nothing on disk, nothing to hand over: the viewer is told it did not
        // arrive rather than being left believing it queued. The writer is let
        // go — it refuses every write after its first error — and whatever it
        // managed to append is cut off, so the next message starts clean.
        await this.forgetWriter(this.inputWriters, id, this.inputPath(id), before);
        return { ok: false, reason: "write-failed" };
      }
      this.pending.set(id, waiting + 1);
      return { ok: true, pending: waiting + 1 };
    });
  }

  /**
   * Everything waiting, oldest first, without touching the queue.
   *
   * Reading and emptying are deliberately two calls. A hub that empties before
   * answering hands the text to whoever asked — including a client that hung up
   * while the read was held open, which loses the message with nobody the wiser.
   * The route peeks, writes the response, and only then clears the ids it
   * actually managed to send.
   */
  async peekInputs(id: string): Promise<MirrorInput[]> {
    if (!MIRROR_ID.test(id)) return [];
    return this.serialized(id, async () => {
      await this.load(id);
      if (!this.chats.has(id)) return [];
      return this.readInputs(id);
    });
  }

  /**
   * Remove from the queue the messages an owner was given. Anything that arrived
   * after the peek is still owed, so it stays: clearing the whole file because
   * one batch went out would silently discard a message a viewer left while the
   * response was on its way.
   */
  async clearInputs(id: string, ids: readonly string[]): Promise<void> {
    if (!MIRROR_ID.test(id) || ids.length === 0) return;
    await this.serialized(id, async () => {
      const handed = new Set(ids);
      const items = await this.readInputs(id);
      const kept = items.filter((item) => !handed.has(item.id));
      if (kept.length === items.length) return;
      const writer = this.inputWriters.get(id);
      this.inputWriters.delete(id);
      await writer?.flush().catch(() => undefined);
      await rm(this.inputPath(id), { force: true });
      this.pending.set(id, kept.length);
      if (kept.length === 0) return;
      // Nothing was handed over is the common case and needs no rewrite; this
      // path only runs when a viewer typed while the answer was going out.
      const replacement = this.inputWriterFor(id);
      for (const item of kept) {
        replacement.listener({ type: "mirror_input", ...item } as unknown as TranscriptEvent);
      }
      // A writer that failed refuses every later write: let it go, so the next
      // message gets a fresh one instead of failing on this one's first error.
      await replacement.flush().catch(() => {
        if (this.inputWriters.get(id) === replacement) this.inputWriters.delete(id);
      });
    });
  }

  /** How many messages are waiting for the owner right now. */
  async pendingInputs(id: string): Promise<number> {
    if (!MIRROR_ID.test(id)) return 0;
    return this.pendingCount(id);
  }

  /**
   * Append one batch. The batch is accepted only when it starts exactly where
   * the copy stopped; anything else is a `sequence` refusal naming the index
   * the owner has to send next, which is how a re-delivered batch after a
   * reconnect becomes a no-op instead of a duplicate.
   */
  async ingest(id: string, batch: MirrorBatch): Promise<MirrorIngestResult> {
    if (!MIRROR_ID.test(id)) return { ok: false, reason: "invalid" };
    return this.serialized(id, async () => {
      await this.load(id);
      const events = usableEvents(batch.events);
      if (events === undefined) return { ok: false, reason: "invalid" };
      const from = Number.isSafeInteger(batch.from) ? batch.from : -1;
      if (from < 0) return { ok: false, reason: "invalid" };
      // A reset replaces the copy from its first event, so it can only start at
      // 0. Checked before anything is removed: a contradictory request must not
      // cost the copy it was refused for.
      if (batch.reset === true && from !== 0) return { ok: false, reason: "invalid" };

      let chat = this.chats.get(id);
      if (events.length === 0 && (batch.reset === true || chat === undefined)) {
        // Nothing to store and no copy to keep: a reset to nothing is a copy
        // with nothing in it, which is no copy at all, and a heartbeat for a
        // copy this hub does not hold must not create one. Without this an
        // owner whose chat was just discarded would bring back an empty
        // "Untitled chat" row with its next request.
        if (chat === undefined) {
          if (from !== 0) return { ok: false, reason: "sequence", expected: 0 };
          return { ok: true, chat: undefined, removed: false };
        }
        await this.dropNow(id);
        return { ok: true, chat: undefined, removed: true };
      }
      if (batch.reset === true) {
        await this.truncate(id);
        chat = undefined;
      }
      if (chat === undefined) {
        if (from !== 0) return { ok: false, reason: "sequence", expected: 0 };
        chat = this.fresh(id, batch);
      } else if (from !== chat.stored) {
        return { ok: false, reason: "sequence", expected: chat.stored };
      }
      if (chat.full) return { ok: false, reason: "chat-full" };

      if (events.length > 0) {
        const before = chat.bytes;
        try {
          const writer = this.writerFor(id);
          for (const event of events) writer.listener(event);
          await writer.flush();
        } catch {
          // The file is the copy's truth: without the bytes there is no
          // progress to report, and the owner will send the batch again. The
          // writer is let go — after its first error it refuses every write,
          // and keeping it would turn one bad moment of the disk into a copy
          // that never moves again — and what it half wrote is cut off, so the
          // retry is not appended after a torn line or a duplicate.
          await this.forgetWriter(this.writers, id, this.eventsPath(id), before);
          if (chat.stored === 0) this.chats.delete(id);
          return { ok: false, reason: "write-failed" };
        }
        chat.bytes = await this.fileBytes(this.eventsPath(id));
      }
      chat.stored += events.length;
      if (chat.title === "") {
        const label = deriveTitle(events);
        if (label !== "") chat.title = label;
      }
      chat.lastSeenAt = new Date(this.now()).toISOString();
      // Applied in place: the cache holds THIS object, so rebinding the local
      // variable would leave the cached copy on the old origin and the next
      // batch would write that stale origin back over the new one.
      if (batch.origin) Object.assign(chat, definedOnly(batch.origin));
      // Said again on every batch, so the next one can take it back: an owner
      // that stops offering input stops being offered input, no restart.
      if (typeof batch.acceptsInput === "boolean") chat.acceptsInput = batch.acceptsInput;
      if (chat.bytes > this.maxChatBytes) {
        chat.full = true;
        await this.saveMeta(chat);
        return { ok: false, reason: "chat-full" };
      }
      await this.saveMeta(chat);
      await this.enforceTotal(id);
      return { ok: true, chat };
    });
  }

  /** Drop one mirrored chat: its file, its metadata and its writer. */
  async drop(id: string): Promise<boolean> {
    if (!MIRROR_ID.test(id)) return false;
    return this.serialized(id, () => this.dropNow(id));
  }

  /** Forget every copy quieter than the retention window. Returns how many. */
  async prune(): Promise<number> {
    await this.loadAll();
    const cutoff = this.now() - this.retentionMs;
    let removed = 0;
    for (const chat of [...this.chats.values()]) {
      if (Date.parse(chat.lastSeenAt) >= cutoff) continue;
      await this.drop(chat.id);
      removed += 1;
    }
    return removed;
  }

  /**
   * Prune now, then every `intervalMs` for as long as the store is open. The
   * timer is unref'd, so it never keeps a process alive, and `close` stops it.
   * A prune that fails is reported and the next one runs all the same.
   */
  async startRetention(
    onError: (error: unknown) => void,
    intervalMs: number = MIRROR_PRUNE_INTERVAL_MS,
  ): Promise<void> {
    const run = (): Promise<void> =>
      this.prune().then(
        () => undefined,
        (error: unknown) => onError(error),
      );
    if (this.retentionTimer !== undefined) clearInterval(this.retentionTimer);
    this.retentionTimer = setInterval(() => void run(), Math.max(1, intervalMs));
    this.retentionTimer.unref?.();
    await run();
  }

  /** Close every open writer, flushing what is still buffered. */
  async close(): Promise<void> {
    if (this.retentionTimer !== undefined) clearInterval(this.retentionTimer);
    this.retentionTimer = undefined;
    const writers = [...this.writers.values(), ...this.inputWriters.values()];
    this.writers.clear();
    this.inputWriters.clear();
    for (const writer of writers) {
      await writer.flush().catch(() => undefined);
    }
  }

  /** The body of `drop`, for callers already inside this chat's chain. */
  private async dropNow(id: string): Promise<boolean> {
    const known = this.chats.has(id) || (await stat(this.chatDirectory(id)).then(() => true, () => false));
    await this.truncate(id);
    // Flushed and forgotten before the directory goes: a writer still holding
    // the queue would otherwise write it back after the removal.
    const inputWriter = this.inputWriters.get(id);
    this.inputWriters.delete(id);
    await inputWriter?.flush().catch(() => undefined);
    await rm(this.chatDirectory(id), { recursive: true, force: true });
    this.chats.delete(id);
    this.pending.delete(id);
    return known;
  }

  /**
   * Let go of a writer that failed and cut its file back to the size it had
   * before the failed write. Best effort: a disk that refused the write may
   * refuse this too, and then the next writer finds the file as it is.
   */
  private async forgetWriter(
    writers: Map<string, TranscriptWriter>,
    id: string,
    path: string,
    bytes: number,
  ): Promise<void> {
    writers.delete(id);
    const size = await this.fileBytes(path);
    if (size > bytes) await truncate(path, bytes).catch(() => undefined);
  }

  private chatDirectory(id: string): string {
    return join(this.directory, id);
  }

  private eventsPath(id: string): string {
    return join(this.chatDirectory(id), "events.jsonl");
  }

  private metaPath(id: string): string {
    return join(this.chatDirectory(id), "meta.json");
  }

  private inputPath(id: string): string {
    return join(this.chatDirectory(id), "input.jsonl");
  }

  private inputWriterFor(id: string): TranscriptWriter {
    let writer = this.inputWriters.get(id);
    if (writer === undefined) {
      writer = createTranscriptWriter(this.inputPath(id), this.codecFor());
      this.inputWriters.set(id, writer);
    }
    return writer;
  }

  /** The queue as it stands on disk, oldest first, ignoring anything else. */
  private async readInputs(id: string): Promise<MirrorInput[]> {
    const events = await readChatEvents(this.inputPath(id), this.codecFor()).catch(() => []);
    const items: MirrorInput[] = [];
    for (const event of events) {
      const record = event as unknown as Partial<MirrorInput> & { type?: unknown };
      if (record.type !== "mirror_input" || typeof record.text !== "string" || record.text === "") continue;
      items.push({
        id: typeof record.id === "string" ? record.id : "",
        text: record.text,
        at: typeof record.at === "string" ? record.at : "",
      });
    }
    return items;
  }

  /** The count the list shows, read from disk the first time a chat is asked about. */
  private async pendingCount(id: string): Promise<number> {
    const known = this.pending.get(id);
    if (known !== undefined) return known;
    const count = (await this.readInputs(id)).length;
    this.pending.set(id, count);
    return count;
  }

  private fresh(id: string, batch: MirrorBatch): MirrorChat {
    const stamp = new Date(this.now()).toISOString();
    const origin = batch.origin;
    const declared = definedOnly(origin ?? {});
    const chat: MirrorChat = {
      id,
      host: declared.host || "unknown",
      workspace: declared.workspace ?? "",
      profile: declared.profile ?? "",
      title: "",
      stored: 0,
      bytes: 0,
      startedAt: stamp,
      lastSeenAt: stamp,
      full: false,
      acceptsInput: batch.acceptsInput === true,
    };
    this.chats.set(id, chat);
    return chat;
  }

  private writerFor(id: string): TranscriptWriter {
    let writer = this.writers.get(id);
    if (writer === undefined) {
      writer = createTranscriptWriter(this.eventsPath(id), this.codecFor());
      this.writers.set(id, writer);
    }
    return writer;
  }

  /** Forget the file and the writer, leaving the metadata to be rewritten. */
  private async truncate(id: string): Promise<void> {
    const writer = this.writers.get(id);
    this.writers.delete(id);
    await writer?.flush().catch(() => undefined);
    await rm(this.eventsPath(id), { force: true });
  }

  private async fileBytes(path: string): Promise<number> {
    return stat(path).then((info) => info.size, () => 0);
  }

  /** Read one chat's metadata into the cache, once. */
  private async load(id: string): Promise<void> {
    if (this.chats.has(id)) return;
    const raw = await readFile(this.metaPath(id), "utf8").catch(() => undefined);
    if (raw === undefined) return;
    const chat = parseMeta(raw, id);
    if (chat !== undefined) this.chats.set(id, chat);
  }

  private async loadAll(): Promise<void> {
    const names = await readdir(this.directory, { withFileTypes: true }).catch(() => []);
    for (const entry of names) {
      if (!entry.isDirectory() || !MIRROR_ID.test(entry.name)) continue;
      await this.load(entry.name);
    }
  }

  /** Whole-file write through a temporary name, so a crash keeps the old meta. */
  private async saveMeta(chat: MirrorChat): Promise<void> {
    await mkdir(this.chatDirectory(chat.id), { recursive: true, mode: 0o700 });
    const temporary = `${this.metaPath(chat.id)}.tmp`;
    await writeFile(temporary, `${JSON.stringify(chat)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(temporary, this.metaPath(chat.id));
  }

  /**
   * Keep the whole mirror under its ceiling, oldest-quietest first, never
   * touching the chat that just arrived. When pruning everything older still
   * leaves the hub over its limit, the new batch is refused instead of the
   * disk being allowed to fill.
   */
  private async enforceTotal(exceptId: string): Promise<void> {
    const total = [...this.chats.values()].reduce((sum, chat) => sum + chat.bytes, 0);
    if (total <= this.maxTotalBytes) return;
    const candidates = [...this.chats.values()]
      .filter((chat) => chat.id !== exceptId)
      .sort((a, b) => a.lastSeenAt.localeCompare(b.lastSeenAt));
    let freed = 0;
    for (const chat of candidates) {
      if (total - freed <= this.maxTotalBytes) break;
      freed += chat.bytes;
      await this.drop(chat.id);
    }
  }

  /** Run one mutation after the previous one for the same chat. */
  private serialized<T>(id: string, work: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(id) ?? Promise.resolve();
    const next = previous.then(work, work);
    this.chains.set(
      id,
      next.catch(() => undefined),
    );
    return next;
  }
}

/** What the owner declared, trimmed and bounded; a field it did not send is left out. */
function definedOnly(origin: Partial<MirrorOrigin>): Partial<MirrorOrigin> {
  const kept: Partial<MirrorOrigin> = {};
  if (typeof origin.host === "string" && origin.host.trim() !== "") {
    kept.host = origin.host.trim().slice(0, MIRROR_HOST_MAX_CHARS);
  }
  if (typeof origin.workspace === "string") {
    kept.workspace = origin.workspace.trim().slice(0, MIRROR_WORKSPACE_MAX_CHARS);
  }
  if (typeof origin.profile === "string") {
    kept.profile = origin.profile.trim().slice(0, MIRROR_PROFILE_MAX_CHARS);
  }
  return kept;
}

/** Metadata as written, or undefined when the file cannot be trusted. */
function parseMeta(raw: string, id: string): MirrorChat | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Partial<MirrorChat> & { id?: string };
  if (record.id !== id) return undefined;
  const stored = Number(record.stored);
  const bytes = Number(record.bytes);
  if (!Number.isSafeInteger(stored) || stored < 0) return undefined;
  if (!Number.isFinite(bytes) || bytes < 0) return undefined;
  if (typeof record.lastSeenAt !== "string" || Number.isNaN(Date.parse(record.lastSeenAt))) return undefined;
  return {
    id,
    host: typeof record.host === "string" ? record.host : "unknown",
    workspace: typeof record.workspace === "string" ? record.workspace : "",
    profile: typeof record.profile === "string" ? record.profile : "",
    title: typeof record.title === "string" ? record.title : "",
    stored,
    bytes,
    startedAt: typeof record.startedAt === "string" ? record.startedAt : record.lastSeenAt,
    lastSeenAt: record.lastSeenAt,
    full: record.full === true,
    acceptsInput: record.acceptsInput === true,
  };
}
