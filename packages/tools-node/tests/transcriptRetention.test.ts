/**
 * Transcript retention: oldest chats beyond the byte cap are pruned,
 * but the newest few always survive — trimming history must never eat the
 * chat the user is looking at.
 */

import { mkdtemp, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { pruneTranscripts, transcriptUsage } from "../src/chat/transcriptRetention.js";

/** Create a store of jsonl files; index 0 is the OLDEST by mtime. */
async function storeFixture(sizes: number[]): Promise<{ dir: string; names: string[] }> {
  const dir = await mkdtemp(join(tmpdir(), "localharness-retention-"));
  const names: string[] = [];
  const base = Date.now() - sizes.length * 60_000;
  for (let index = 0; index < sizes.length; index += 1) {
    const name = `chat-${index}.jsonl`;
    await writeFile(join(dir, name), "x".repeat(sizes[index]!), "utf8");
    const when = new Date(base + index * 60_000);
    await utimes(join(dir, name), when, when);
    names.push(name);
  }
  return { dir, names };
}

describe("transcript retention", () => {
  it("reports usage across all stored chats", async () => {
    const { dir } = await storeFixture([100, 200, 300]);
    await writeFile(join(dir, "not-a-chat.txt"), "ignored", "utf8");
    const usage = await transcriptUsage(dir);
    expect(usage).toEqual({ files: 3, totalBytes: 600 });
  });

  it("prunes the oldest chats beyond the byte cap", async () => {
    const { dir } = await storeFixture([500, 500, 100, 100, 100, 100]);
    const result = await pruneTranscripts(400, dir);
    // Newest four fit the pattern: 3 always kept + one more within... the
    // cap of 400 keeps the newest 3 (300 bytes) plus the fourth would hit
    // 400 exactly — kept; the two oldest 500-byte chats go.
    expect(result.deletedFiles).toBe(2);
    expect(result.freedBytes).toBe(1000);
    expect(await transcriptUsage(dir)).toEqual({ files: 4, totalBytes: 400 });
  });

  it("always keeps the newest chats even when they alone exceed the cap", async () => {
    const { dir, names } = await storeFixture([10, 5000, 5000, 5000]);
    const result = await pruneTranscripts(1, dir);
    expect(result.deletedFiles).toBe(1);
    const usage = await transcriptUsage(dir);
    expect(usage.files).toBe(3);
    // The one deleted is the oldest.
    const survivors = (await import("node:fs/promises")).readdir(dir);
    expect(await survivors).not.toContain(names[0]);
  });

  it("returns empty results for a store that does not exist yet", async () => {
    const missing = join(tmpdir(), "localharness-retention-ghost");
    expect(await transcriptUsage(missing)).toEqual({ files: 0, totalBytes: 0 });
    expect(await pruneTranscripts(100, missing)).toMatchObject({
      deletedFiles: 0,
      freedBytes: 0,
    });
  });
});
