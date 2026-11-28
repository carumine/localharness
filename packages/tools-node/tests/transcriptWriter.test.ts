/**
 * Transcript persistence: every event becomes one JSONL line, in order,
 * and the session is reconstructable by parsing the file back.
 */

import { chmod, mkdir, mkdtemp, readFile, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { TranscriptEvent } from "@localharness/protocol";
import { createRunEventSink } from "../src/chat/runEventSink.js";
import { createTranscriptWriter, defaultTranscriptPath } from "../src/chat/transcriptWriter.js";

function event(seq: number, text: string): TranscriptEvent {
  return { type: "user_message", seq, timestamp: "t", text };
}

describe("createTranscriptWriter", () => {
  it("appends one JSON line per event, in order, creating parent dirs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "localharness-tw-"));
    const filePath = join(dir, "nested", "session.jsonl");
    const writer = createTranscriptWriter(filePath);

    writer.listener(event(0, "first"));
    writer.listener(event(1, "second"));
    await writer.flush();

    const lines = (await readFile(filePath, "utf8")).trim().split("\n");
    expect(lines.length).toBe(2);
    const parsed = lines.map((l) => JSON.parse(l) as TranscriptEvent);
    expect(parsed[0]).toEqual(event(0, "first"));
    expect(parsed[1]).toEqual(event(1, "second"));
  });

  it("builds a default path under ~/.localharness/transcripts with the workspace name", () => {
    const path = defaultTranscriptPath("C:\\work\\myproject");
    expect(path).toContain(".localharness");
    expect(path).toContain("transcripts");
    expect(path).toMatch(/myproject\.jsonl$/);
  });

  it("keeps 10,000 synchronous events ordered behind asynchronous disk I/O", async () => {
    const dir = await mkdtemp(join(tmpdir(), "localharness-tw-soak-"));
    const filePath = join(dir, "soak.jsonl");
    const writer = createTranscriptWriter(filePath);

    for (let seq = 0; seq < 10_000; seq += 1) {
      writer.listener(event(seq, `event-${seq}`));
    }
    await writer.flush();

    const lines = (await readFile(filePath, "utf8")).trim().split("\n");
    expect(lines).toHaveLength(10_000);
    expect(JSON.parse(lines[0]!).seq).toBe(0);
    expect(JSON.parse(lines[4_999]!).seq).toBe(4_999);
    expect(JSON.parse(lines[9_999]!).seq).toBe(9_999);
  });

  it("isolates concurrent session writers without interleaving their transcripts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "localharness-tw-concurrent-"));
    const sessions = Array.from({ length: 6 }, (_, session) => {
      const filePath = join(dir, `session-${session}.jsonl`);
      return { filePath, writer: createTranscriptWriter(filePath), session };
    });

    for (let seq = 0; seq < 1_000; seq += 1) {
      for (const current of sessions) {
        current.writer.listener(event(seq, `session-${current.session}-${seq}`));
      }
    }
    await Promise.all(sessions.map(({ writer }) => writer.flush()));

    for (const current of sessions) {
      const lines = (await readFile(current.filePath, "utf8")).trim().split("\n");
      expect(lines).toHaveLength(1_000);
      expect(JSON.parse(lines[0]!).text).toBe(`session-${current.session}-0`);
      expect(JSON.parse(lines[999]!).text).toBe(`session-${current.session}-999`);
    }
  });
});

describe("defaultTranscriptPath", () => {
  // Two chats opened in the same millisecond used to share one file and write
  // into each other (a host start followed at once by a new chat).
  it("gives every chat of the process its own file, in creation order", () => {
    const paths = Array.from({ length: 50 }, () => defaultTranscriptPath("/w/project"));
    expect(new Set(paths).size).toBe(paths.length);
    expect([...paths].sort()).toEqual(paths);
    for (const path of paths) expect(path).toMatch(/\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-project\.jsonl$/);
  });
});

describe("private chat and run files", () => {
  const mode = async (path: string): Promise<number> => (await stat(path)).mode & 0o777;

  /** The modes must not depend on the umask: run with the most permissive one. */
  async function withOpenUmask<T>(body: () => Promise<T>): Promise<T> {
    const previous = process.umask(0);
    try {
      return await body();
    } finally {
      process.umask(previous);
    }
  }

  it.skipIf(process.platform === "win32")(
    "creates transcripts 0600 and their folders 0700 whatever the umask",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "localharness-tw-mode-"));
      const filePath = join(dir, "nested", "session.jsonl");
      await withOpenUmask(async () => {
        const writer = createTranscriptWriter(filePath);
        writer.listener(event(0, "secret prompt"));
        await writer.flush();
      });
      expect(await mode(filePath)).toBe(0o600);
      expect(await mode(join(dir, "nested"))).toBe(0o700);
    },
  );

  it.skipIf(process.platform === "win32")(
    "creates run contracts 0600 and their folders 0700 whatever the umask",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "localharness-run-mode-"));
      const filePath = join(dir, "runs", "run-1.jsonl");
      await withOpenUmask(async () => {
        const sink = await createRunEventSink(filePath);
        sink.append({ type: "run_started" });
        await sink.flush();
        await sink.close();
      });
      expect(await mode(filePath)).toBe(0o600);
      expect(await mode(join(dir, "runs"))).toBe(0o700);
    },
  );

  it.skipIf(process.platform === "win32")(
    "tightens LocalHarness's own folder when an older version left it open",
    async () => {
      const own = join(homedir(), ".localharness", `transcripts-${Date.now()}`);
      await mkdir(own, { recursive: true });
      await chmod(own, 0o775);
      const writer = createTranscriptWriter(join(own, "chat.jsonl"));
      writer.listener(event(0, "x"));
      await writer.flush();
      expect(await mode(own)).toBe(0o700);

      // A folder the user named elsewhere is not re-moded behind their back.
      const elsewhere = await mkdtemp(join(tmpdir(), "localharness-tw-user-"));
      await chmod(elsewhere, 0o755);
      const other = createTranscriptWriter(join(elsewhere, "chat.jsonl"));
      other.listener(event(0, "x"));
      await other.flush();
      expect(await mode(elsewhere)).toBe(0o755);
      expect(await mode(join(elsewhere, "chat.jsonl"))).toBe(0o600);
    },
  );
});
