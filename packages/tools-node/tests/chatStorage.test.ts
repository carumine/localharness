/**
 * ChatStorage is the one seam hosts use for chats and run contracts. With the
 * plain codec it must be invisible: the same bytes as the writer and sink it
 * wraps, and the same reads as the chat store.
 */

import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { TranscriptEvent } from "@localharness/protocol";
import { listChats, readChatEvents } from "../src/chat/chatStore.js";
import { createRunEventSink } from "../src/chat/runEventSink.js";
import { createTranscriptWriter } from "../src/chat/transcriptWriter.js";
import { createChatStorage } from "../src/storage/chatStorage.js";

const WORKSPACE = "/work/myproject";

function events(): TranscriptEvent[] {
  return [
    { type: "chat_profile", seq: 0, timestamp: "t0", profile: "p", location: "local" } as TranscriptEvent,
    { type: "user_message", seq: 1, timestamp: "t1", text: "ciao «mondo»   é" },
    { type: "assistant_message", seq: 2, timestamp: "t2", text: "line\nbreak" } as TranscriptEvent,
  ];
}

describe("createChatStorage with the plain codec", () => {
  it("writes a chat byte-identical to createTranscriptWriter", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lh-storage-"));
    const before = join(dir, "before.jsonl");
    const old = createTranscriptWriter(before);
    const storage = createChatStorage({ transcriptsDirectory: join(dir, "chats") });
    const writer = storage.openWriter(WORKSPACE);
    for (const event of events()) {
      old.listener(event);
      writer.listener(event);
    }
    await old.flush();
    await writer.flush();
    expect(writer.filePath.startsWith(join(dir, "chats"))).toBe(true);
    expect(writer.filePath.endsWith("-myproject.jsonl")).toBe(true);
    expect(await readFile(writer.filePath)).toEqual(await readFile(before));
  });

  it("appends to a resumed chat exactly as the writer does", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lh-storage-resume-"));
    const a = join(dir, "a-myproject.jsonl");
    const b = join(dir, "b-myproject.jsonl");
    const storage = createChatStorage({ transcriptsDirectory: dir });
    for (const path of [a, b]) {
      const first = createTranscriptWriter(path);
      first.listener(events()[0]!);
      await first.flush();
    }
    const old = createTranscriptWriter(a);
    const resumed = storage.openWriter(WORKSPACE, { path: b });
    old.listener(events()[1]!);
    resumed.listener(events()[1]!);
    await old.flush();
    await resumed.flush();
    expect(await readFile(b)).toEqual(await readFile(a));
    expect(await storage.readEvents(b)).toEqual(await readChatEvents(a));
    expect((await storage.list(WORKSPACE)).map((chat) => chat.title)).toEqual(
      (await listChats(WORKSPACE, dir)).map((chat) => chat.title),
    );
  });

  it("writes a run contract byte-identical to createRunEventSink, and reads it back unchanged", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lh-storage-run-"));
    const before = join(dir, "before.jsonl");
    const old = await createRunEventSink(before);
    const storage = createChatStorage({ runsDirectory: join(dir, "runs") });
    const sink = (await storage.openRunSink("run-1"))!;
    for (const value of [{ type: "run_started", n: 1 }, { type: "run_finished", text: "é\n" }]) {
      old.append(value);
      sink.append(value);
    }
    await old.flush();
    await old.close();
    await sink.flush();
    await sink.close();
    expect(await readdir(join(dir, "runs"))).toEqual(["run-1.jsonl"]);
    const written = await readFile(join(dir, "runs", "run-1.jsonl"));
    expect(written).toEqual(await readFile(before));
    expect(await storage.readRunText(join(dir, "runs", "run-1.jsonl"))).toBe(written.toString("utf8"));
  });

  it("honours an explicit run path and refuses an existing one", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lh-storage-run-path-"));
    const storage = createChatStorage();
    const path = join(dir, "explicit.jsonl");
    const sink = (await storage.openRunSink("ignored", path))!;
    await sink.close();
    await expect(storage.openRunSink("ignored", path)).rejects.toThrow(/already exists/);
  });
});
