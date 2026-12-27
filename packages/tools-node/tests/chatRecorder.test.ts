/**
 * Recording decided by the user: the chat file is always a prefix of the chat,
 * and while a chat is not recorded nothing at all reaches the disk.
 */

import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { TranscriptEvent } from "@localharness/protocol";
import { readChatEvents } from "../src/chat/chatStore.js";
import { createChatStorage } from "../src/storage/chatStorage.js";
import { resolveRecording } from "../src/storage/chatRecorder.js";

const WORKSPACE = "/work/myproject";

function event(seq: number): TranscriptEvent {
  return { type: "user_message", seq, timestamp: `t${seq}`, text: `message ${seq}` };
}

/** Three fake turns: a user message and an answer each. */
function turns(listener: (event: TranscriptEvent) => void, from = 0, count = 6): void {
  for (let seq = from; seq < from + count; seq++) listener(event(seq));
}

async function storageIn(mode: "on" | "off" | "ask") {
  const dir = await mkdtemp(join(tmpdir(), "lh-recorder-"));
  const chats = join(dir, "transcripts");
  const storage = createChatStorage({
    transcriptsDirectory: chats,
    runsDirectory: join(dir, "runs"),
    recording: resolveRecording({ storage: { recording: mode } }),
  });
  return { dir, chats, storage };
}

describe("chat recorder", () => {
  it("writes nothing, not even the directory, for a chat that is not recorded", async () => {
    const { dir, storage } = await storageIn("off");
    const chat = storage.openWriter(WORKSPACE);
    turns(chat.listener);
    await chat.flush();
    expect(chat.recording).toBe(false);
    expect(chat.held).toBe(6);
    expect(await storage.openRunSink("run-1", undefined, chat.recording)).toBeUndefined();
    expect(await readdir(dir)).toEqual([]);
  });

  it("writes the whole chat, in seq order, when recording is turned on midway", async () => {
    const { storage } = await storageIn("off");
    const chat = storage.openWriter(WORKSPACE);
    turns(chat.listener, 0, 4);
    expect(chat.start()).toBe(4);
    turns(chat.listener, 4, 2);
    await chat.flush();
    expect((await readChatEvents(chat.filePath)).map((e) => e.seq)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(chat.held).toBe(0);
  });

  it("save writes the chat up to here and then stays off", async () => {
    const { storage } = await storageIn("off");
    const chat = storage.openWriter(WORKSPACE);
    turns(chat.listener, 0, 3);
    expect(chat.save()).toBe(3);
    await chat.flush();
    const saved = await readFile(chat.filePath);
    turns(chat.listener, 3, 3);
    await chat.flush();
    expect(await readFile(chat.filePath)).toEqual(saved);
    expect(chat.recording).toBe(false);
    expect(chat.held).toBe(3);
    // A second save keeps the file a prefix: it appends what was held.
    chat.save();
    await chat.flush();
    expect((await readChatEvents(chat.filePath)).map((e) => e.seq)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it("discard deletes the file and stays off; recording again writes the chat from its start", async () => {
    const { storage } = await storageIn("on");
    const chat = storage.openWriter(WORKSPACE);
    turns(chat.listener, 0, 4);
    await chat.flush();
    expect(existsSync(chat.filePath)).toBe(true);
    await chat.discard();
    expect(existsSync(chat.filePath)).toBe(false);
    turns(chat.listener, 4, 2);
    await chat.flush();
    expect(existsSync(chat.filePath)).toBe(false);
    expect(chat.held).toBe(6);
    chat.start();
    await chat.flush();
    expect((await readChatEvents(chat.filePath)).map((e) => e.seq)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it("a resumed chat keeps its stored prefix and holds only what is new", async () => {
    const { storage } = await storageIn("on");
    const first = storage.openWriter(WORKSPACE);
    turns(first.listener, 0, 2);
    await first.flush();
    storage.recordsNewChats = false;
    const events = await storage.readEvents(first.filePath);
    const resumed = storage.openWriter(WORKSPACE, { path: first.filePath, events });
    expect(resumed.recording).toBe(false);
    turns(resumed.listener, 2, 2);
    expect(resumed.held).toBe(2);
    resumed.start();
    await resumed.flush();
    expect((await readChatEvents(first.filePath)).map((e) => e.seq)).toEqual([0, 1, 2, 3]);
  });

  it("ask: a new chat is held and undecided until the user answers", async () => {
    const { storage } = await storageIn("ask");
    const chat = storage.openWriter(WORKSPACE);
    expect(chat.undecided).toBe(true);
    expect(chat.recording).toBe(false);
    chat.listener(event(0));
    chat.start();
    expect(chat.undecided).toBe(false);
    await chat.flush();
    expect((await readChatEvents(chat.filePath)).map((e) => e.seq)).toEqual([0]);
  });

  it("with no recording rule every chat is written at once, as before", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lh-recorder-default-"));
    const storage = createChatStorage({ transcriptsDirectory: dir });
    const chat = storage.openWriter(WORKSPACE);
    expect(chat.recording).toBe(true);
    expect(chat.undecided).toBe(false);
    turns(chat.listener, 0, 2);
    await chat.flush();
    expect((await readChatEvents(chat.filePath)).map((e) => e.seq)).toEqual([0, 1]);
  });

  it("close flushes the current writer", async () => {
    const { storage } = await storageIn("on");
    const chat = storage.openWriter(WORKSPACE);
    turns(chat.listener, 0, 2);
    expect(chat.close).toBeTypeOf("function");
    await chat.close!();
    expect((await readChatEvents(chat.filePath)).map((e) => e.seq)).toEqual([0, 1]);
  });
});

describe("resolveRecording", () => {
  it("defaults to on, follows the profile, and lets the session override it", () => {
    expect(resolveRecording({})).toEqual({ mode: "on", allowed: true, source: "default" });
    expect(resolveRecording({ storage: { recording: "off" } }).mode).toBe("off");
    expect(resolveRecording({ storage: { recording: "off" }, env: { LOCALHARNESS_RECORDING: "on" } })).toEqual({
      mode: "on",
      allowed: true,
      source: "session",
    });
    expect(() => resolveRecording({ env: { LOCALHARNESS_RECORDING: "maybe" } })).toThrow(/on, off or ask/);
  });

  it("lets the workspace policy only tighten", () => {
    const forbid = { recording: "off" as const };
    expect(resolveRecording({ env: { LOCALHARNESS_RECORDING: "on" }, workspacePolicy: forbid })).toEqual({
      mode: "off",
      allowed: false,
      source: "workspace policy",
    });
    expect(resolveRecording({ workspacePolicy: { recording: "ask" } }).mode).toBe("ask");
    expect(resolveRecording({ storage: { recording: "off" }, workspacePolicy: { recording: "ask" } }).mode).toBe("off");
  });

  it("refuses to start or save a chat the workspace forbids recording", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lh-recorder-policy-"));
    const storage = createChatStorage({
      transcriptsDirectory: dir,
      recording: resolveRecording({ workspacePolicy: { recording: "off" } }),
    });
    storage.recordsNewChats = true;
    expect(storage.recordsNewChats).toBe(false);
    expect(storage.openWriter(WORKSPACE).recording).toBe(false);
  });
});
