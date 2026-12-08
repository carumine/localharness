/**
 * `storage.consolidate`: at the end of a session, hand each chat to a memory
 * service and keep the acknowledgement.
 *
 * It rides the same tee as the mirror (`withMirror`), so it sees exactly what
 * the recorder wrote and nothing else: a chat kept off the disk with
 * `/record off` is never delivered, a chat that starts recording mid-way is
 * delivered from its first event, and a discarded chat leaves the queue. The
 * events pass through the mirror's redactor first (`redact`, on by default),
 * so the service receives what a mirror hub would.
 *
 * A chat with no message from the user (a session opened and closed) has
 * nothing to consolidate: it is neither queued nor sent.
 *
 * Nothing here may slow a turn down or fail one. `send` only remembers event
 * references and, the first time, enters the chat in the queue in the
 * background. Closing a chat (`/new`, `/resume`, the end of the session)
 * starts its delivery and returns; the host waits for the deliveries only on
 * its way out, each bounded by `timeoutMs`. A failure keeps the chat in the
 * queue, and the next session start delivers it from the transcript.
 *
 * Deleting a consolidated transcript (`deleteAfterAck`, `keepDays`) is not
 * implemented: with `deleteAfterAck: true` the host says so once, and every
 * transcript stays where it is.
 */

import { readFile, stat } from "node:fs/promises";
import { hostname } from "node:os";
import type { StorageConsolidateConfig } from "@localharness/core";
import type { TranscriptEvent } from "@localharness/protocol";
import { createMirrorRedactor, type MirrorRedactor } from "../mirror/mirrorRedact.js";
import type { MirrorSink, MirrorSinkFactory } from "../mirror/mirrorSink.js";
import { expandHomePath, mirrorIdForTranscript } from "../mirror/mirrorTarget.js";
import { type ConsolidateFetch, type ConsolidateRequest, consolidateBody, deliverChat } from "./consolidateProtocol.js";
import { type ConsolidateQueueEntry, type ConsolidateStore, processAlive, retryDelayMs } from "./consolidateStore.js";

/** Said once when a profile asks for deletion this version does not do. */
export const CONSOLIDATE_DELETE_DISABLED =
  "storage.consolidate.deleteAfterAck is set, but deletion is not enabled in this version: every transcript is kept";

/** Same floor as the mirror's token: long enough not to guess. */
const MIN_TOKEN_CHARS = 24;
/** A chat is worth handing over once the user said something in it. */
function hasUserMessage(events: readonly TranscriptEvent[]): boolean {
  return events.some((event) => event.type === "user_message");
}

/** A process that has held a chat this long is not trusted to still hold it (its pid may be reused). */
const OPEN_ENTRY_TRUST_MS = 2 * 24 * 60 * 60 * 1_000;

export class ConsolidateTokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConsolidateTokenError";
  }
}

/**
 * Read the service token from its file: private to its owner outside Windows,
 * one line of at least 24 printable characters. The content never appears in
 * a message, nor does a path that names no file (it may be a pasted token).
 */
export async function readConsolidateToken(written: string): Promise<string> {
  const path = expandHomePath(written);
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(path);
  } catch {
    throw new ConsolidateTokenError(
      `storage.consolidate.tokenFile: no readable file at the path given (${path.length} characters, not shown)`,
    );
  }
  if (!info.isFile()) throw new ConsolidateTokenError(`storage.consolidate.tokenFile ${path} is not a regular file`);
  if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
    throw new ConsolidateTokenError(`storage.consolidate.tokenFile ${path} is accessible to other users; run chmod 600 on it`);
  }
  const token = (await readFile(path, "utf8")).trim();
  if (token.length < MIN_TOKEN_CHARS || !/^[\x21-\x7e]+$/u.test(token)) {
    throw new ConsolidateTokenError(
      `storage.consolidate.tokenFile ${path} must hold one line of at least ${MIN_TOKEN_CHARS} printable characters, without spaces`,
    );
  }
  return token;
}

export interface ConsolidatorOptions {
  config: StorageConsolidateConfig;
  /** The profile the session runs under; sent with each chat. */
  profile: string;
  store: ConsolidateStore;
  /** The token, already read; absent, chats are queued and nothing is sent. */
  token?: string;
  /** Read a stored chat through the storage codec, for a queued delivery. */
  readEvents: (path: string) => Promise<TranscriptEvent[]>;
  /** The label of this machine in the request. Default the host name. */
  host?: string;
  fetchImpl?: ConsolidateFetch;
  /** One line per delivery or failure, for the host's log. Never chat text. */
  log?: (message: string) => void;
  now?: () => Date;
  /** Whether a process still runs; injectable for tests. */
  isAlive?: (pid: number) => boolean;
}

export interface ConsolidateSummary {
  /** Chats acknowledged by the service in this session. */
  delivered: number;
  /** Chats that failed and wait in the queue. */
  queued: number;
}

export interface Consolidator {
  /** What a host passes to `ChatStorageOptions.consolidate`. */
  readonly factory: MirrorSinkFactory;
  /** Deliver the queued chats that are due and held by no running session. */
  drain(): Promise<ConsolidateSummary>;
  /** End of session: deliver every chat still open and wait for every delivery started. */
  closeAll(): Promise<ConsolidateSummary>;
  /** What happened so far in this session. */
  readonly summary: ConsolidateSummary;
}

export function createConsolidator(options: ConsolidatorOptions): Consolidator {
  const { config, store } = options;
  const now = options.now ?? (() => new Date());
  const isAlive = options.isAlive ?? processAlive;
  const host = (options.host?.trim() || hostname() || "unknown").slice(0, 60);
  const log = (message: string): void => {
    try {
      options.log?.(message);
    } catch {
      // A host that cannot log is not a reason to deliver less.
    }
  };
  const redactor: MirrorRedactor | undefined = config.redact ? createMirrorRedactor() : undefined;
  const summary: ConsolidateSummary = { delivered: 0, queued: 0 };
  const open = new Set<{ close(): Promise<void> }>();
  const pending = new Set<Promise<void>>();
  // One delivery at a time: a session ending with several chats open must not
  // make the service embed them all at once.
  let turn: Promise<void> = Promise.resolve();

  if (config.deleteAfterAck) log(CONSOLIDATE_DELETE_DISABLED);

  const queueUpdate = async (change: (entries: ConsolidateQueueEntry[]) => ConsolidateQueueEntry[]) => {
    try {
      const dropped = await store.update(change);
      if (dropped > 0) log(`consolidation queue full: ${dropped} oldest chats dropped from it (their transcripts are kept)`);
      return true;
    } catch (error) {
      log(`consolidation queue not updated: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  };

  const failed = async (chatId: string, reason: string, base?: ConsolidateQueueEntry): Promise<void> => {
    summary.queued += 1;
    const at = now();
    await queueUpdate((entries) => {
      const current = entries.find((entry) => entry.chatId === chatId) ?? base;
      if (current === undefined) return entries;
      const attempts = current.attempts + 1;
      const { pid: _pid, openedAt: _openedAt, ...rest } = current;
      const updated: ConsolidateQueueEntry = {
        ...rest,
        attempts,
        lastError: reason,
        nextAttemptAt: new Date(at.getTime() + retryDelayMs(attempts)).toISOString(),
      };
      return [...entries.filter((entry) => entry.chatId !== chatId), updated];
    });
    log(`chat ${chatId} not consolidated (${reason}); it stays queued for the next session`);
  };

  /** Send one chat and settle the queue and the register. Never throws. */
  const deliver = (entry: ConsolidateQueueEntry, events: readonly TranscriptEvent[]): Promise<void> => {
    const run = turn.then(async () => {
      if (options.token === undefined) {
        await failed(entry.chatId, "no usable token", entry);
        return;
      }
      const sent = redactor === undefined ? events : events.map((event) => redactor.redact(event));
      const info = { chatId: entry.chatId, profile: entry.profile, host, workspace: entry.workspace };
      let request: ConsolidateRequest;
      try {
        request = consolidateBody(info, sent, redactor !== undefined);
      } catch {
        await failed(entry.chatId, "the chat could not be serialized", entry);
        return;
      }
      // A chat reopened and closed without a change is the same body: the last
      // acknowledgement still holds, and the service is not asked again.
      const known = await store.register().catch(() => [] as Awaited<ReturnType<ConsolidateStore["register"]>>);
      if (known.some((record) => record.chatId === entry.chatId && record.sha256 === request.sha256)) {
        await queueUpdate((entries) => entries.filter((queued) => queued.chatId !== entry.chatId));
        return;
      }
      const outcome = await deliverChat({
        url: config.endpoint,
        token: options.token,
        info,
        events: sent,
        redacted: redactor !== undefined,
        timeoutMs: config.timeoutMs,
        request,
        ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
      });
      if (!outcome.ok) {
        await failed(entry.chatId, outcome.reason, entry);
        return;
      }
      const file = await stat(entry.transcript).catch(() => undefined);
      try {
        await store.record({
          at: now().toISOString(),
          chatId: entry.chatId,
          transcript: entry.transcript,
          mode: "delivery",
          sha256: outcome.ack.sha256,
          events: outcome.ack.events,
          chunks: outcome.ack.chunks,
          bodyBytes: outcome.bodyBytes,
          redacted: redactor !== undefined,
          ...(file === undefined
            ? {}
            : { transcriptBytes: file.size, transcriptModified: file.mtime.toISOString() }),
        });
      } catch (error) {
        // Acknowledged but not registered: delivered again next time, which the
        // service treats as the same chat.
        await failed(entry.chatId, `register not written: ${error instanceof Error ? error.message : String(error)}`, entry);
        return;
      }
      summary.delivered += 1;
      await queueUpdate((entries) => entries.filter((queued) => queued.chatId !== entry.chatId));
      log(`chat ${entry.chatId} consolidated: ${outcome.ack.events} events, ${outcome.ack.chunks} chunks`);
    });
    turn = run.catch(() => undefined);
    const tracked = run.catch(() => undefined);
    pending.add(tracked);
    void tracked.finally(() => pending.delete(tracked));
    return tracked;
  };

  const factory: MirrorSinkFactory = (info) => {
    const chatId = mirrorIdForTranscript(info.transcriptPath);
    const events: TranscriptEvent[] = [];
    let entered: Promise<unknown> | undefined;
    let substantive = false;
    let closed = false;
    const entry = (): ConsolidateQueueEntry => {
      const at = now().toISOString();
      return {
        chatId,
        transcript: info.transcriptPath,
        workspace: info.workspaceRoot,
        profile: options.profile,
        queuedAt: at,
        attempts: 0,
        nextAttemptAt: at,
        pid: process.pid,
        openedAt: at,
      };
    };
    const sink: MirrorSink = {
      send(batch) {
        if (closed || batch.length === 0) return;
        events.push(...batch);
        substantive ||= hasUserMessage(batch);
        if (!substantive) return;
        // Write-ahead: from its first stored event the chat is in the queue, so
        // a session that is killed still leaves it for the next one.
        entered ??= queueUpdate((entries) => {
          const fresh = entry();
          const known = entries.find((queued) => queued.chatId === chatId);
          const merged = known === undefined ? fresh : { ...known, pid: fresh.pid, openedAt: fresh.openedAt };
          return [...entries.filter((queued) => queued.chatId !== chatId), merged];
        });
      },
      async dropped() {
        // The file is gone: nothing is left to deliver, and nothing is queued.
        events.length = 0;
        substantive = false;
        const waiting = entered;
        entered = undefined;
        await waiting;
        await queueUpdate((entries) => entries.filter((queued) => queued.chatId !== chatId));
      },
      async close() {
        if (closed) return;
        closed = true;
        open.delete(sink);
        if (!substantive) return;
        const snapshot = events.slice();
        const waiting = entered;
        // Started, not awaited: a /new must not wait for the service to index
        // the chat it leaves. The host waits for it on the way out.
        void deliver(entry(), snapshot);
        await waiting;
      },
    };
    open.add(sink);
    return sink;
  };

  // Set on the way out: a drain still running starts no further delivery, so
  // an exit waits for one bounded attempt at most, never for the whole queue.
  let stopping = false;
  let draining: Promise<ConsolidateSummary> | undefined;

  const drainOnce = async (): Promise<ConsolidateSummary> => {
    const before = { ...summary };
    if (options.token === undefined) return { delivered: 0, queued: 0 };
    let entries: ConsolidateQueueEntry[];
    try {
      entries = await store.read();
    } catch (error) {
      log(`consolidation queue not read: ${error instanceof Error ? error.message : String(error)}`);
      return { delivered: 0, queued: 0 };
    }
    const at = now().getTime();
    for (const queued of entries) {
      if (stopping) break;
      const heldOpen =
        queued.pid !== undefined &&
        isAlive(queued.pid) &&
        (queued.openedAt === undefined || at - Date.parse(queued.openedAt) < OPEN_ENTRY_TRUST_MS);
      if (heldOpen) continue;
      if (Date.parse(queued.nextAttemptAt) > at) continue;
      const file = await stat(queued.transcript).catch(() => undefined);
      if (file === undefined) {
        await queueUpdate((current) => current.filter((entry) => entry.chatId !== queued.chatId));
        log(`chat ${queued.chatId} left the consolidation queue: its transcript is gone, so it was never consolidated`);
        continue;
      }
      const events = await options.readEvents(queued.transcript).catch(() => [] as TranscriptEvent[]);
      if (events.length === 0) {
        await failed(queued.chatId, "the transcript is empty or cannot be read with the keys at hand", queued);
        continue;
      }
      if (!hasUserMessage(events)) {
        await queueUpdate((current) => current.filter((entry) => entry.chatId !== queued.chatId));
        continue;
      }
      await deliver(queued, events);
    }
    return { delivered: summary.delivered - before.delivered, queued: summary.queued - before.queued };
  };

  const drain = (): Promise<ConsolidateSummary> => {
    draining ??= drainOnce().finally(() => {
      draining = undefined;
    });
    return draining;
  };

  return {
    factory,
    drain,
    async closeAll() {
      stopping = true;
      for (const sink of [...open]) await sink.close();
      await draining?.catch(() => undefined);
      while (pending.size > 0) await Promise.allSettled([...pending]);
      return { ...summary };
    },
    get summary() {
      return { ...summary };
    },
  };
}
