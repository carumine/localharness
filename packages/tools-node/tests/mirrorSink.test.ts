/**
 * The tee between a recorder and a mirror.
 *
 * What matters here is not that events arrive but that the mirror is a copy of
 * the transcript and never a channel around it: what the user kept off the disk
 * stays off the mirror, a chat that starts recording mid-way backfills from its
 * first event, and a discarded chat takes its copy with it.
 */

import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { TranscriptEvent } from "@localharness/protocol";
import { createChatStorage } from "../src/storage/chatStorage.js";
import type { MirrorSink, MirrorSinkFactory } from "../src/mirror/mirrorSink.js";

const WORKSPACE = "/work/myproject";

function events(count: number): TranscriptEvent[] {
  return Array.from({ length: count }, (_, index) => ({
    type: "user_message",
    seq: index,
    timestamp: `2026-11-23T10:0${index}:00Z`,
    text: `event ${index}`,
  })) as unknown as TranscriptEvent[];
}

/** A sink that remembers what it was handed, and whether it was dropped. */
function spySink(): MirrorSink & { sent: TranscriptEvent[]; drops: number; closed: number } {
  const sink = {
    sent: [] as TranscriptEvent[],
    drops: 0,
    closed: 0,
    send(batch: readonly TranscriptEvent[]) {
      sink.sent.push(...batch);
    },
    async dropped() {
      sink.drops += 1;
    },
    async close() {
      sink.closed += 1;
    },
  };
  return sink;
}

async function storageWith(sinkFactory: MirrorSinkFactory, recording?: "on" | "off") {
  const dir = await mkdtemp(join(tmpdir(), "lh-mirror-tee-"));
  const storage = createChatStorage({
    transcriptsDirectory: join(dir, "chats"),
    ...(recording === undefined ? {} : { recording: { mode: recording, allowed: true, source: "profile" } }),
    mirror: sinkFactory,
  });
  return Object.assign(storage, { chatsDirectory: join(dir, "chats") });
}

describe("the mirror tee", () => {
  it("forwards each event once, in the order the recorder wrote it", async () => {
    const sink = spySink();
    const asked: Array<{ workspaceRoot: string; transcriptPath: string }> = [];
    const storage = await storageWith((info) => {
      asked.push(info);
      return sink;
    });
    const writer = storage.openWriter(WORKSPACE);
    for (const event of events(3)) writer.listener(event);
    await writer.flush();
    // The factory is asked once per chat, with what it needs to name the copy.
    expect(asked).toHaveLength(1);
    expect(asked[0]!.workspaceRoot).toBe(WORKSPACE);
    expect(asked[0]!.transcriptPath).toBe(writer.filePath);
    expect(writer.filePath.startsWith(storage.chatsDirectory)).toBe(true);
    expect(sink.sent.map((event) => (event as { seq: number }).seq)).toEqual([0, 1, 2]);

    // A second flush writes nothing new, so it must not forward anything either.
    await writer.flush();
    expect(sink.sent).toHaveLength(3);
  });

  it("holds back what the recorder holds back, and backfills when recording starts", async () => {
    const sink = spySink();
    const storage = await storageWith(() => sink, "off");
    const writer = storage.openWriter(WORKSPACE);
    for (const event of events(2)) writer.listener(event);
    await writer.flush();
    expect(writer.written).toBe(0);
    expect(sink.sent).toHaveLength(0);

    const written = writer.start();
    expect(written).toBe(2);
    expect(sink.sent.map((event) => (event as { seq: number }).seq)).toEqual([0, 1]);

    writer.listener(events(1)[0]!);
    await writer.flush();
    expect(sink.sent).toHaveLength(3);
  });

  it("deletes the copy when the chat is discarded, and starts from nothing after", async () => {
    const sink = spySink();
    const storage = await storageWith(() => sink);
    const writer = storage.openWriter(WORKSPACE);
    for (const event of events(2)) writer.listener(event);
    await writer.flush();
    expect(sink.sent).toHaveLength(2);

    await writer.discard();
    expect(sink.drops).toBe(1);

    // Recording again writes the same two events to a new file, and the copy
    // has to be rebuilt from the first of them: they are not "already sent".
    expect(writer.start()).toBe(2);
    expect(sink.sent.map((event) => (event as { seq: number }).seq)).toEqual([0, 1, 0, 1]);
  });

  it("leaves the writer alone when the host asks for no mirror", async () => {
    const storage = await storageWith(() => undefined);
    const writer = storage.openWriter(WORKSPACE);
    for (const event of events(2)) writer.listener(event);
    await writer.flush();
    expect(writer.written).toBe(2);
  });

  it("keeps the file the tee writes identical to the one without a tee", async () => {
    const { readFile } = await import("node:fs/promises");
    const plain = await storageWith(() => undefined);
    const mirrored = await storageWith(() => spySink());
    const first = plain.openWriter(WORKSPACE);
    const second = mirrored.openWriter(WORKSPACE);
    for (const event of events(3)) {
      first.listener(event);
      second.listener(event);
    }
    await first.flush();
    await second.flush();
    expect(await readFile(second.filePath, "utf8")).toBe(await readFile(first.filePath, "utf8"));
  });
});

describe("the mirror tee and the events kept for a rebuild", () => {
  it("forwards the same number of events, the raw reasoning without its text", async () => {
    const sink = spySink();
    const storage = await storageWith(() => sink);
    const writer = storage.openWriter(WORKSPACE);
    const kept = [
      { type: "user_message", seq: 0, timestamp: "2026-12-07T10:00:00Z", text: "hello" },
      { type: "reasoning_replay", seq: 1, timestamp: "2026-12-07T10:00:01Z", generation: 1, text: "raw thoughts" },
      { type: "assistant_text", seq: 2, timestamp: "2026-12-07T10:00:02Z", text: "hi" },
      {
        type: "context_handoff",
        seq: 3,
        timestamp: "2026-12-07T10:00:03Z",
        reason: "context_pressure",
        style: "compact",
        message: "summary",
        keptMessages: [{ role: "assistant", content: "kept answer", reasoning_content: "kept thoughts" }],
      },
    ] as unknown as TranscriptEvent[];
    for (const event of kept) writer.listener(event);
    await writer.flush();
    // The hub acknowledges by position: one event out for each one written.
    expect(sink.sent.map((event) => event.seq)).toEqual([0, 1, 2, 3]);
    expect(JSON.stringify(sink.sent)).not.toContain("raw thoughts");
    // The messages a compaction kept leave without their reasoning.
    expect(JSON.stringify(sink.sent)).not.toContain("kept thoughts");
    expect(sink.sent[3]).toMatchObject({ type: "context_handoff", keptMessages: [{ role: "assistant", content: "kept answer" }] });
    expect(sink.sent[1]).toMatchObject({ type: "reasoning_replay", generation: 1, text: "" });
    // The file keeps it: the rebuild reads it from there.
    expect(JSON.stringify(writer.events)).toContain("raw thoughts");
    expect(JSON.stringify(writer.events)).toContain("kept thoughts");
  });
});
