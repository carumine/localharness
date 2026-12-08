/**
 * storage.consolidate: a finished chat handed to a memory service.
 *
 * What matters is that a delivery counts only when the service's answer
 * matches what was sent, that a chat is never lost on the way (a failure, a
 * crash or a killed session leaves it in the queue, and the next session
 * delivers it from the transcript), that what the user kept off the disk is
 * never sent, and that neither the queue nor the register holds chat text or
 * the token. Nothing is ever deleted.
 */

import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { StorageConsolidateConfig } from "@localharness/core";
import type { TranscriptEvent } from "@localharness/protocol";
import {
  type ConsolidateFetch,
  consolidateBody,
  deliverChat,
  verifyConsolidateAck,
} from "../src/consolidate/consolidateProtocol.js";
import { ConsolidateStore, retryDelayMs } from "../src/consolidate/consolidateStore.js";
import {
  CONSOLIDATE_DELETE_DISABLED,
  ConsolidateTokenError,
  createConsolidator,
  readConsolidateToken,
} from "../src/consolidate/consolidator.js";
import type { MirrorSink } from "../src/mirror/mirrorSink.js";
import { type ChatStorage, createChatStorage } from "../src/storage/chatStorage.js";
import { keyId, type StorageKeys } from "../src/storage/keyring.js";

const WORKSPACE = "/work/myproject";
const TOKEN = "consolidate-test-token-0123456789abcdef";
const MARKER = "the-text-of-this-chat";

function events(count: number, text = MARKER): TranscriptEvent[] {
  return Array.from({ length: count }, (_, index) => ({
    type: "user_message",
    seq: index,
    timestamp: `2026-12-07T10:0${index}:00Z`,
    text: `${text} ${index}`,
  })) as unknown as TranscriptEvent[];
}

function keySet(): StorageKeys {
  const key = randomBytes(32);
  const kid = keyId(key);
  return { active: kid, byKid: new Map([[kid, key]]) };
}

function settings(overrides: Partial<StorageConsolidateConfig> = {}): StorageConsolidateConfig {
  return {
    endpoint: "http://127.0.0.1:9/ingest/transcript",
    tokenFile: "/not/read/here",
    when: "session-end",
    redact: true,
    deleteAfterAck: false,
    keepDays: 14,
    timeoutMs: 2_000,
    ...overrides,
  };
}

type Mode = "ok" | "down" | "wrong-sha" | "wrong-count" | "404" | "hang";

/** A memory service in a function: it answers what a correct one would, or fails as asked. */
function fakeService(initial: Mode = "ok") {
  const state = {
    mode: initial,
    calls: [] as Array<{ url: string; authorization: string; body: string }>,
  };
  const fetchImpl: ConsolidateFetch = async (url, init) => {
    state.calls.push({ url, authorization: init.headers.authorization ?? "", body: init.body });
    if (state.mode === "down") throw new Error("connect ECONNREFUSED");
    if (state.mode === "hang") {
      await new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    }
    if (state.mode === "404") return { status: 404, text: async () => '{"error":"not found"}' };
    const parsed = JSON.parse(init.body) as { chatId: string; events: unknown[] };
    const sha256 = createHash("sha256").update(init.body, "utf8").digest("hex");
    return {
      status: 200,
      text: async () =>
        JSON.stringify({
          sha256: state.mode === "wrong-sha" ? "0".repeat(64) : sha256,
          events: parsed.events.length + (state.mode === "wrong-count" ? 1 : 0),
          chunks: 3,
          chatId: parsed.chatId,
        }),
    };
  };
  return Object.assign(state, { fetchImpl });
}

/** One session of a host: its storage, its consolidator, its log. */
async function session(options: {
  dir?: string;
  service: ReturnType<typeof fakeService>;
  config?: StorageConsolidateConfig;
  token?: string | null;
  keys?: StorageKeys;
  recording?: "on" | "off";
  isAlive?: (pid: number) => boolean;
  mirror?: MirrorSink;
}) {
  const dir = options.dir ?? (await mkdtemp(join(tmpdir(), "lh-consolidate-")));
  const log: string[] = [];
  let storage: ChatStorage | undefined;
  const store = new ConsolidateStore({ directory: dir, codec: () => storage!.codec("consolidation") });
  const consolidator = createConsolidator({
    config: options.config ?? settings(),
    profile: "test-profile",
    store,
    ...(options.token === null ? {} : { token: options.token ?? TOKEN }),
    readEvents: (path) => storage!.readEvents(path),
    host: "test-host",
    fetchImpl: options.service.fetchImpl,
    log: (message) => log.push(message),
    ...(options.isAlive ? { isAlive: options.isAlive } : {}),
  });
  storage = createChatStorage({
    transcriptsDirectory: join(dir, "chats"),
    ...(options.keys ? { encryption: "required" as const, keys: options.keys } : {}),
    ...(options.recording === undefined
      ? {}
      : { recording: { mode: options.recording, allowed: true, source: "profile" as const } }),
    ...(options.mirror ? { mirror: () => options.mirror } : {}),
    consolidate: consolidator.factory,
  });
  return { dir, storage, store, consolidator, log };
}

describe("the consolidation protocol", () => {
  it("accepts an acknowledgement only when digest, event count and chat id match", () => {
    const request = consolidateBody(
      { chatId: "c1", profile: "p", host: "h", workspace: WORKSPACE },
      events(2),
      true,
    );
    expect(request.sha256).toBe(createHash("sha256").update(request.body, "utf8").digest("hex"));
    const expected = { sha256: request.sha256, events: 2, chatId: "c1" };
    const good = { sha256: request.sha256, events: 2, chunks: 1, chatId: "c1" };
    expect(verifyConsolidateAck(JSON.stringify(good), expected)).toEqual(good);
    // Upper-case hex is the same digest.
    expect(typeof verifyConsolidateAck(JSON.stringify({ ...good, sha256: request.sha256.toUpperCase() }), expected)).toBe(
      "object",
    );
    expect(verifyConsolidateAck(JSON.stringify({ ...good, sha256: "a".repeat(64) }), expected)).toMatch(/digest/u);
    expect(verifyConsolidateAck(JSON.stringify({ ...good, events: 1 }), expected)).toMatch(/1 events, 2 were sent/u);
    expect(verifyConsolidateAck(JSON.stringify({ ...good, chatId: "c2" }), expected)).toMatch(/another chat/u);
    expect(verifyConsolidateAck(JSON.stringify({ ...good, chunks: -1 }), expected)).toMatch(/chunk/u);
    expect(verifyConsolidateAck("not json", expected)).toMatch(/not JSON/u);
    expect(verifyConsolidateAck("[]", expected)).toMatch(/not an object/u);
    expect(verifyConsolidateAck(JSON.stringify({ events: 2, chunks: 1, chatId: "c1" }), expected)).toMatch(/no sha256/u);
  });

  it("sends the token as a bearer header and keeps it, and the text, out of every reason", async () => {
    for (const mode of ["down", "404", "wrong-sha", "hang"] as const) {
      const service = fakeService(mode);
      const outcome = await deliverChat({
        url: "http://127.0.0.1:9/ingest/transcript",
        token: TOKEN,
        info: { chatId: "c1", profile: "p", host: "h", workspace: WORKSPACE },
        events: events(2),
        redacted: false,
        timeoutMs: mode === "hang" ? 50 : 2_000,
        fetchImpl: service.fetchImpl,
      });
      expect(outcome.ok, mode).toBe(false);
      if (outcome.ok) continue;
      expect(outcome.reason).not.toContain(TOKEN);
      expect(outcome.reason).not.toContain(MARKER);
      if (mode === "404") expect(outcome.reason).toMatch(/no \/ingest\/transcript route/u);
      if (mode === "hang") expect(outcome.reason).toMatch(/no answer within 50 ms/u);
      expect(service.calls[0]!.authorization).toBe(`Bearer ${TOKEN}`);
    }
  });

  it("backs off from a minute to at most six hours", () => {
    expect(retryDelayMs(1)).toBe(60_000);
    expect(retryDelayMs(2)).toBe(120_000);
    expect(retryDelayMs(50)).toBe(6 * 60 * 60 * 1_000);
  });
});

describe("the consolidation sink", () => {
  it("delivers a chat when its session ends and registers the verified acknowledgement", async () => {
    const service = fakeService();
    const { storage, store, consolidator, dir } = await session({ service });
    const writer = storage.openWriter(WORKSPACE);
    for (const event of events(3)) writer.listener(event);
    await writer.flush();
    // Write-ahead: the chat is queued, held by this process, before it ends.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const before = await store.read();
    expect(before).toHaveLength(1);
    expect(before[0]!.pid).toBe(process.pid);
    expect(service.calls).toHaveLength(0);

    await writer.close?.();
    const summary = await consolidator.closeAll();
    expect(summary).toEqual({ delivered: 1, queued: 0 });
    expect(service.calls).toHaveLength(1);
    const sent = JSON.parse(service.calls[0]!.body) as { events: TranscriptEvent[]; chatId: string; profile: string };
    expect(sent.events.map((event) => event.seq)).toEqual([0, 1, 2]);
    expect(sent.profile).toBe("test-profile");
    expect(await store.read()).toEqual([]);
    const register = await store.register();
    expect(register).toHaveLength(1);
    expect(register[0]).toMatchObject({ chatId: sent.chatId, mode: "delivery", events: 3, chunks: 3, redacted: true });
    expect(register[0]!.sha256).toBe(createHash("sha256").update(service.calls[0]!.body, "utf8").digest("hex"));
    expect(register[0]!.transcriptBytes).toBe((await stat(writer.filePath)).size);
    // Neither file holds chat text or the token.
    for (const path of [store.queuePath, store.registerPath]) {
      const text = await readFile(path, "utf8");
      expect(text).not.toContain(MARKER);
      expect(text).not.toContain(TOKEN);
    }
    if (process.platform !== "win32") {
      expect((await stat(store.registerPath)).mode & 0o777).toBe(0o600);
      expect((await stat(store.queuePath)).mode & 0o777).toBe(0o600);
    }
    // Nothing was deleted.
    expect((await stat(writer.filePath)).size).toBeGreaterThan(0);
    expect(dir).toBeTruthy();
  });

  it("sends nothing for a chat kept off the disk, and nothing for a discarded one", async () => {
    const service = fakeService();
    const off = await session({ service, recording: "off" });
    const unrecorded = off.storage.openWriter(WORKSPACE);
    for (const event of events(2)) unrecorded.listener(event);
    await unrecorded.flush();
    await off.consolidator.closeAll();
    expect(service.calls).toHaveLength(0);
    expect(await off.store.read()).toEqual([]);

    const on = await session({ service });
    const discarded = on.storage.openWriter(WORKSPACE);
    for (const event of events(2)) discarded.listener(event);
    await discarded.flush();
    await discarded.discard();
    await on.consolidator.closeAll();
    expect(service.calls).toHaveLength(0);
    expect(await on.store.read()).toEqual([]);
  });

  it("neither queues nor sends a chat in which the user said nothing", async () => {
    const service = fakeService();
    const { storage, store, consolidator } = await session({ service });
    const writer = storage.openWriter(WORKSPACE);
    writer.listener({ type: "chat_profile", seq: 0, timestamp: "t0", profile: "p", location: "local" } as TranscriptEvent);
    await writer.flush();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await store.read()).toEqual([]);
    expect(await consolidator.closeAll()).toEqual({ delivered: 0, queued: 0 });
    expect(service.calls).toHaveLength(0);
  });

  it("keeps a chat the service did not acknowledge, and the next session delivers it from the transcript", async () => {
    const service = fakeService("down");
    const first = await session({ service });
    const writer = first.storage.openWriter(WORKSPACE);
    for (const event of events(4)) writer.listener(event);
    await writer.flush();
    expect(await first.consolidator.closeAll()).toEqual({ delivered: 0, queued: 1 });
    const queued = await first.store.read();
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ attempts: 1, transcript: writer.filePath });
    expect(queued[0]!.pid).toBeUndefined();
    expect(queued[0]!.lastError).toMatch(/could not be reached/u);
    expect(first.log.join("\n")).not.toContain(TOKEN);

    // Not due yet: the backoff holds the next attempt.
    service.mode = "ok";
    const early = await session({ service, dir: first.dir });
    expect(await early.consolidator.drain()).toEqual({ delivered: 0, queued: 0 });

    // Due: the next session sends the chat as the transcript holds it.
    await first.store.update((entries) => entries.map((entry) => ({ ...entry, nextAttemptAt: new Date(0).toISOString() })));
    const next = await session({ service, dir: first.dir });
    expect(await next.consolidator.drain()).toEqual({ delivered: 1, queued: 0 });
    const sent = JSON.parse(service.calls.at(-1)!.body) as { events: TranscriptEvent[] };
    expect(sent.events).toHaveLength(4);
    expect(await next.store.read()).toEqual([]);
    expect(await next.store.register()).toHaveLength(1);
  });

  it("treats an acknowledgement that does not match as a failure", async () => {
    for (const mode of ["wrong-sha", "wrong-count", "404"] as const) {
      const service = fakeService(mode);
      const { storage, store, consolidator } = await session({ service });
      const writer = storage.openWriter(WORKSPACE);
      for (const event of events(2)) writer.listener(event);
      await writer.flush();
      expect(await consolidator.closeAll(), mode).toEqual({ delivered: 0, queued: 1 });
      expect(await store.register(), mode).toEqual([]);
      expect((await store.read())[0]!.attempts, mode).toBe(1);
    }
  });

  it("leaves a chat another live session holds, and takes over one whose session died", async () => {
    const service = fakeService();
    const first = await session({ service });
    const writer = first.storage.openWriter(WORKSPACE);
    for (const event of events(2)) writer.listener(event);
    await writer.flush();
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The first session is still running: another one does not touch its chat.
    const other = await session({ service, dir: first.dir, isAlive: () => true });
    expect(await other.consolidator.drain()).toEqual({ delivered: 0, queued: 0 });
    expect(service.calls).toHaveLength(0);
    // The first session was killed without closing: the entry is taken over.
    const after = await session({ service, dir: first.dir, isAlive: () => false });
    expect(await after.consolidator.drain()).toEqual({ delivered: 1, queued: 0 });
    expect(await after.store.read()).toEqual([]);
  });

  it("drops a queued chat whose transcript is gone, and says so", async () => {
    const service = fakeService("down");
    const first = await session({ service });
    const writer = first.storage.openWriter(WORKSPACE);
    for (const event of events(2)) writer.listener(event);
    await writer.flush();
    await first.consolidator.closeAll();
    await first.store.update((entries) =>
      entries.map((entry) => ({ ...entry, transcript: join(first.dir, "gone.jsonl"), nextAttemptAt: new Date(0).toISOString() })),
    );
    service.mode = "ok";
    const next = await session({ service, dir: first.dir });
    expect(await next.consolidator.drain()).toEqual({ delivered: 0, queued: 0 });
    expect(await next.store.read()).toEqual([]);
    expect(next.log.join("\n")).toMatch(/transcript is gone/u);
  });

  it("masks credentials in what it sends and leaves the transcript as it was", async () => {
    const service = fakeService();
    const { storage, consolidator } = await session({ service });
    const writer = storage.openWriter(WORKSPACE);
    const secret = "Authorization: Bearer abcdef0123456789abcdef";
    for (const event of events(1, secret)) writer.listener(event);
    await writer.flush();
    await consolidator.closeAll();
    expect(service.calls[0]!.body).not.toContain("abcdef0123456789abcdef");
    expect(service.calls[0]!.body).toMatch(/<redacted/u);
    expect(JSON.parse(service.calls[0]!.body).redacted).toBe(true);
    expect(await readFile(writer.filePath, "utf8")).toContain("abcdef0123456789abcdef");
  });

  it("queues without sending when there is no token", async () => {
    const service = fakeService();
    const { storage, store, consolidator } = await session({ service, token: null });
    const writer = storage.openWriter(WORKSPACE);
    for (const event of events(2)) writer.listener(event);
    await writer.flush();
    expect(await consolidator.closeAll()).toEqual({ delivered: 0, queued: 1 });
    expect(service.calls).toHaveLength(0);
    expect((await store.read())[0]!.lastError).toBe("no usable token");
  });

  it("says once that deletion is not enabled, and deletes nothing", async () => {
    const service = fakeService();
    const { storage, consolidator, log } = await session({ service, config: settings({ deleteAfterAck: true, keepDays: 1 }) });
    expect(log).toEqual([CONSOLIDATE_DELETE_DISABLED]);
    const writer = storage.openWriter(WORKSPACE);
    for (const event of events(2)) writer.listener(event);
    await writer.flush();
    expect(await consolidator.closeAll()).toEqual({ delivered: 1, queued: 0 });
    expect((await stat(writer.filePath)).size).toBeGreaterThan(0);
    expect(log.filter((line) => line === CONSOLIDATE_DELETE_DISABLED)).toHaveLength(1);
  });

  it("encrypts the queue and the register with the transcripts, and refuses a queue it cannot read", async () => {
    const service = fakeService("down");
    const keys = keySet();
    const first = await session({ service, keys });
    const writer = first.storage.openWriter(WORKSPACE);
    for (const event of events(2)) writer.listener(event);
    await writer.flush();
    await first.consolidator.closeAll();
    const queueText = await readFile(first.store.queuePath, "utf8");
    expect(queueText.startsWith('{"lhenc":1')).toBe(true);
    expect(queueText).not.toContain(writer.filePath);
    expect(queueText).toContain('"purpose":"consolidation"');

    service.mode = "ok";
    await first.store.update((entries) => entries.map((entry) => ({ ...entry, nextAttemptAt: new Date(0).toISOString() })));
    const next = await session({ service, dir: first.dir, keys });
    expect(await next.consolidator.drain()).toEqual({ delivered: 1, queued: 0 });
    expect((await readFile(next.store.registerPath, "utf8")).startsWith('{"lhenc":1')).toBe(true);
    expect(await next.store.register()).toHaveLength(1);

    // A plain queue under encryption is left alone, never rewritten.
    const plainDir = await mkdtemp(join(tmpdir(), "lh-consolidate-plain-"));
    const plainLine = `${JSON.stringify({ chatId: "x", transcript: "/t", workspace: "/w", profile: "p", queuedAt: "t", attempts: 0, nextAttemptAt: "t" })}\n`;
    await writeFile(join(plainDir, "consolidate-queue.jsonl"), plainLine);
    const locked = await session({ service, dir: plainDir, keys });
    expect(await locked.consolidator.drain()).toEqual({ delivered: 0, queued: 0 });
    expect(locked.log.join("\n")).toMatch(/queue not read/u);
    expect(await readFile(join(plainDir, "consolidate-queue.jsonl"), "utf8")).toBe(plainLine);
  });

  it("runs beside a mirror: both see the chat, and both are closed", async () => {
    const service = fakeService();
    const mirrored: TranscriptEvent[] = [];
    let mirrorClosed = 0;
    const mirror: MirrorSink = {
      send: (batch) => {
        mirrored.push(...batch);
      },
      dropped: async () => undefined,
      close: async () => {
        mirrorClosed += 1;
      },
    };
    const { storage, consolidator } = await session({ service, mirror });
    const writer = storage.openWriter(WORKSPACE);
    for (const event of events(3)) writer.listener(event);
    await writer.flush();
    await writer.close?.();
    await consolidator.closeAll();
    expect(mirrored).toHaveLength(3);
    expect(mirrorClosed).toBe(1);
    expect(service.calls).toHaveLength(1);
  });
});

describe("the consolidation queue under load and on the way out", () => {
  it("does not ask the service again for a chat reopened and closed unchanged", async () => {
    const service = fakeService();
    const first = await session({ service });
    const writer = first.storage.openWriter(WORKSPACE);
    for (const event of events(2)) writer.listener(event);
    await writer.flush();
    expect(await first.consolidator.closeAll()).toEqual({ delivered: 1, queued: 0 });
    // A later session reopens the chat, looks, and leaves.
    const next = await session({ service, dir: first.dir });
    const stored = await next.storage.readEvents(writer.filePath);
    const reopened = next.storage.openWriter(WORKSPACE, { path: writer.filePath, events: stored });
    await reopened.flush();
    await reopened.close?.();
    expect(await next.consolidator.closeAll()).toEqual({ delivered: 0, queued: 0 });
    expect(service.calls).toHaveLength(1);
    expect(await next.store.read()).toEqual([]);
    expect(await next.store.register()).toHaveLength(1);
  });

  it("takes over at once a lock left by a process that is gone", async () => {
    const service = fakeService();
    const { store } = await session({ service });
    await writeFile(`${store.queuePath}.lock`, "2147483646");
    const started = Date.now();
    await store.update((entries) => entries);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("starts no further queued delivery once the session is closing", async () => {
    const service = fakeService("down");
    const first = await session({ service });
    for (let index = 0; index < 3; index += 1) {
      const writer = first.storage.openWriter(`${WORKSPACE}${index}`);
      for (const event of events(2)) writer.listener(event);
      await writer.flush();
      await writer.close?.();
    }
    await first.consolidator.closeAll();
    expect((await first.store.read()).length).toBe(3);
    await first.store.update((entries) => entries.map((entry) => ({ ...entry, nextAttemptAt: new Date(0).toISOString() })));
    service.mode = "hang";
    service.calls.length = 0;
    const next = await session({ service, dir: first.dir, config: settings({ timeoutMs: 1_000 }) });
    const draining = next.consolidator.drain();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await next.consolidator.closeAll();
    await draining;
    expect(service.calls.length).toBe(1);
    expect((await next.store.read()).length).toBe(3);
  });
});

describe("the consolidation token file", () => {
  it("reads a private token and refuses a shared, short or missing one without showing it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lh-consolidate-token-"));
    const path = join(dir, "token");
    await writeFile(path, `${TOKEN}\n`, { mode: 0o600 });
    expect(await readConsolidateToken(path)).toBe(TOKEN);
    if (process.platform !== "win32") {
      await chmod(path, 0o644);
      await expect(readConsolidateToken(path)).rejects.toThrow(/chmod 600/u);
      await chmod(path, 0o600);
    }
    await writeFile(path, "short\n", { mode: 0o600 });
    await expect(readConsolidateToken(path)).rejects.toBeInstanceOf(ConsolidateTokenError);
    const missing = readConsolidateToken(TOKEN);
    await expect(missing).rejects.toThrow(/not shown/u);
    await expect(readConsolidateToken(TOKEN)).rejects.not.toThrow(TOKEN);
  });
});
