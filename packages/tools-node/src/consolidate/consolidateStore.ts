/**
 * The two files of `storage.consolidate`, beside the global config:
 *
 * - `consolidate-queue.jsonl` — the chats still to hand over. A chat is
 *   entered as soon as its transcript holds an event (write-ahead), marked
 *   with the process that holds it open, and leaves only on a verified
 *   acknowledgement. A session that crashes, is killed or ends while the
 *   service is down therefore leaves its chat here, and the next session
 *   delivers it from the transcript.
 * - `consolidated.jsonl` — one record per verified delivery: chat id,
 *   transcript path, digest of the body sent, events, chunks, and the size and
 *   modification time of the transcript at that moment, so a later step can
 *   tell whether the file changed after it was consolidated.
 *
 * Neither file holds chat text: the queue names transcripts, the register
 * names digests and counts. Both go through the storage codec with the
 * `consolidation` purpose, so they are encrypted exactly when the transcripts
 * are, and refused (never rewritten in plain text) when they cannot be read
 * with the keys at hand.
 *
 * The queue is rewritten whole (temporary file and rename) under a lock file,
 * so two sessions of the same machine do not lose each other's entries; the
 * register is append-only, one codec segment per record, like the audit log.
 */

import { randomBytes } from "node:crypto";
import { appendFile, chmod, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ensurePrivateDirectory, PRIVATE_FILE_MODE } from "../chat/transcriptWriter.js";
import type { LineCodec } from "../storage/jsonlCodec.js";

export const CONSOLIDATE_QUEUE_FILE = "consolidate-queue.jsonl";
export const CONSOLIDATED_REGISTER_FILE = "consolidated.jsonl";
/** More chats than any machine leaves undelivered on purpose; the oldest go first. */
export const MAX_CONSOLIDATE_QUEUE = 1_000;
const LOCK_WAIT_MS = 5_000;
const LOCK_STALE_MS = 60_000;
const FIRST_RETRY_MS = 60_000;
const LONGEST_RETRY_MS = 6 * 60 * 60 * 1_000;

/** One chat waiting to be handed over. */
export interface ConsolidateQueueEntry {
  chatId: string;
  /** The transcript the next attempt reads. */
  transcript: string;
  workspace: string;
  profile: string;
  /** When the chat entered the queue. */
  queuedAt: string;
  /** Failed deliveries so far. */
  attempts: number;
  /** Not tried again before this time. */
  nextAttemptAt: string;
  /** Why the last attempt failed: a status or a field, never chat text. */
  lastError?: string;
  /** The process holding the chat open, while it does; other sessions leave the entry alone. */
  pid?: number;
  /** When `pid` took the chat. */
  openedAt?: string;
}

/** One verified delivery. */
export interface ConsolidatedRecord {
  at: string;
  chatId: string;
  transcript: string;
  /** `delivery`: the digest is of the body sent, not of the file. */
  mode: "delivery";
  sha256: string;
  events: number;
  chunks: number;
  bodyBytes: number;
  redacted: boolean;
  /** The transcript's size and modification time when the acknowledgement came. */
  transcriptBytes?: number;
  transcriptModified?: string;
}

/** How long to wait before the next attempt after `attempts` failures. */
export function retryDelayMs(attempts: number): number {
  const exponent = Math.max(0, Math.min(attempts - 1, 20));
  return Math.min(FIRST_RETRY_MS * 2 ** exponent, LONGEST_RETRY_MS);
}

export interface ConsolidateStoreOptions {
  /** The folder of the global config: `~/.localharness`. */
  directory: string;
  /** A fresh codec (one segment) per write. */
  codec: () => LineCodec;
}

export class ConsolidateStore {
  readonly queuePath: string;
  readonly registerPath: string;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: ConsolidateStoreOptions) {
    this.queuePath = join(options.directory, CONSOLIDATE_QUEUE_FILE);
    this.registerPath = join(options.directory, CONSOLIDATED_REGISTER_FILE);
  }

  /** The queue as it is now. Throws when it cannot be read with the keys at hand. */
  async read(): Promise<ConsolidateQueueEntry[]> {
    return this.decode(this.queuePath, isQueueEntry);
  }

  /** Every verified delivery, oldest first. Throws like `read`. */
  async register(): Promise<ConsolidatedRecord[]> {
    return this.decode(this.registerPath, isRecord);
  }

  /**
   * Change the queue in one step: read, apply, write a temporary file, rename.
   * Serialized within the process and across processes by a lock file. Returns
   * the entries that were dropped to keep the queue under its ceiling.
   */
  update(change: (entries: ConsolidateQueueEntry[]) => ConsolidateQueueEntry[]): Promise<number> {
    const next = this.chain.then(() =>
      this.locked(async () => {
        let entries = change(await this.read());
        let dropped = 0;
        if (entries.length > MAX_CONSOLIDATE_QUEUE) {
          entries = [...entries].sort((a, b) => a.queuedAt.localeCompare(b.queuedAt));
          dropped = entries.length - MAX_CONSOLIDATE_QUEUE;
          entries = entries.slice(dropped);
        }
        await this.rewrite(entries);
        return dropped;
      }),
    );
    this.chain = next.catch(() => undefined);
    return next;
  }

  /** Append one record to the register: one codec segment, mode 0600. */
  async record(record: ConsolidatedRecord): Promise<void> {
    const codec = this.options.codec();
    const header = codec.header();
    const data = `${header === undefined ? "" : `${header}\n`}${codec.encode(JSON.stringify(record))}\n`;
    await ensurePrivateDirectory(this.options.directory);
    await appendFile(this.registerPath, data, { encoding: "utf8", mode: PRIVATE_FILE_MODE, flag: "a" });
    if (process.platform !== "win32") await chmod(this.registerPath, PRIVATE_FILE_MODE);
  }

  private async decode<T>(path: string, accept: (value: unknown) => value is T): Promise<T[]> {
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch {
      return [];
    }
    const decode = this.options.codec().decoder();
    const items: T[] = [];
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue;
      // An integrity failure throws: the caller leaves the file alone.
      const record = decode(line);
      if (record === undefined) continue;
      try {
        const parsed: unknown = JSON.parse(record);
        if (accept(parsed)) items.push(parsed);
      } catch {
        // A torn last line (a crash mid-append) is dropped, not retried forever.
      }
    }
    return items;
  }

  private async rewrite(entries: readonly ConsolidateQueueEntry[]): Promise<void> {
    await ensurePrivateDirectory(this.options.directory);
    let data = "";
    if (entries.length > 0) {
      const codec = this.options.codec();
      const header = codec.header();
      if (header !== undefined) data += `${header}\n`;
      for (const entry of entries) data += `${codec.encode(JSON.stringify(entry))}\n`;
    }
    const temporary = `${this.queuePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(temporary, data, { encoding: "utf8", mode: PRIVATE_FILE_MODE });
    try {
      await rename(temporary, this.queuePath);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
    if (process.platform !== "win32") await chmod(this.queuePath, PRIVATE_FILE_MODE);
  }

  private async locked<T>(work: () => Promise<T>): Promise<T> {
    const lockPath = `${this.queuePath}.lock`;
    await ensurePrivateDirectory(this.options.directory);
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        const handle = await open(lockPath, "wx", PRIVATE_FILE_MODE);
        await handle.writeFile(String(process.pid));
        await handle.close();
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        // A lock left by a process that died mid-update is taken over: at once
        // when its pid is gone, after a minute in any case.
        const info = await stat(lockPath).catch(() => undefined);
        const holder = Number.parseInt(await readFile(lockPath, "utf8").catch(() => ""), 10);
        const dead = Number.isInteger(holder) && holder > 0 && holder !== process.pid && !processAlive(holder);
        if (info !== undefined && (dead || Date.now() - info.mtimeMs > LOCK_STALE_MS)) {
          await rm(lockPath, { force: true });
          continue;
        }
        if (Date.now() > deadline) throw new Error("the consolidation queue is locked by another session");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    try {
      return await work();
    } finally {
      await rm(lockPath, { force: true });
    }
  }
}

/** Whether a process still runs. EPERM: it exists and belongs to someone else. */
export function processAlive(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function isQueueEntry(value: unknown): value is ConsolidateQueueEntry {
  if (value === null || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.chatId === "string" &&
    typeof entry.transcript === "string" &&
    typeof entry.queuedAt === "string" &&
    typeof entry.nextAttemptAt === "string" &&
    typeof entry.attempts === "number"
  );
}

function isRecord(value: unknown): value is ConsolidatedRecord {
  if (value === null || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return typeof record.chatId === "string" && typeof record.sha256 === "string";
}
