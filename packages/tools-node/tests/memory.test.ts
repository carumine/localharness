/**
 * Memory across sessions: the SQLite store, search with and without an
 * embedder, the system prompt index, the journal and the three tools.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ToolAdapter } from "@localharness/protocol";
import { MemoryStore, ftsQuery, memoryName } from "../src/memory/store.js";
import { SessionMemory, memoryDatabasePath } from "../src/memory/memory.js";
import { createMemoryTools } from "../src/memory/tools.js";
import type { Embedder } from "../src/memory/embeddings.js";

const opened: { memory: SessionMemory; dir: string }[] = [];

async function session(workspace = "/work/a", embedder?: Embedder, dir?: string) {
  const root = dir ?? (await mkdtemp(join(tmpdir(), "lh-memory-")));
  const store = await MemoryStore.open(join(root, "memory.db"));
  const memory = new SessionMemory(store, workspace, embedder);
  opened.push({ memory, dir: root });
  return { memory, dir: root };
}

afterEach(async () => {
  const done = opened.splice(0);
  // Every handle first: Windows will not delete a database still open.
  for (const { memory } of done) memory.close();
  for (const { dir } of done) await rm(dir, { recursive: true, force: true });
});

function tools(memory: SessionMemory): Record<string, ToolAdapter> {
  return Object.fromEntries(createMemoryTools(memory).map((tool) => [tool.spec.name, tool]));
}

async function run(tool: ToolAdapter, args: Record<string, unknown>) {
  const raw = await tool.execute(args);
  return { raw, verification: await tool.verify(args, raw), text: raw.observations.map((o) => o.message).join("\n") };
}

/** Bag-of-words vectors over a tiny vocabulary: enough to rank paraphrases. */
function fakeEmbedder(vocabulary: string[][], calls: string[][] = []): Embedder & { calls: string[][] } {
  return {
    model: "fake",
    calls,
    async embed(texts) {
      calls.push([...texts]);
      return texts.map((text) => {
        const lower = text.toLowerCase();
        return Float32Array.from(vocabulary.map((synonyms) => (synonyms.some((word) => lower.includes(word)) ? 1 : 0)));
      });
    },
  };
}

describe("memory store", () => {
  it("normalizes names and turns free text into a safe FTS query", () => {
    expect(memoryName("Prefers Italian commit-messages!")).toBe("prefers-italian-commit-messages");
    expect(memoryName("Città")).toBe("citta");
    expect(ftsQuery('compatt "OR" a*b')).toBe('"compatt"* OR "or" OR "a" OR "b"');
    expect(ftsQuery("  ")).toBeUndefined();
  });

  it("keeps workspace and global memories apart, and replaces by name", async () => {
    const { memory, dir } = await session("/work/a");
    await memory.save({ name: "build", kind: "project", description: "how to build", body: "npm run build" });
    await memory.save({ name: "user-role", kind: "user", description: "who the user is", body: "data scientist", global: true });
    const updated = await memory.save({ name: "build", kind: "project", description: "how to build", body: "npm run build:all" });
    expect(updated.created).toBe(false);

    const other = new SessionMemory(await MemoryStore.open(join(dir, "memory.db")), "/work/b");
    opened.push({ memory: other, dir: await mkdtemp(join(tmpdir(), "lh-memory-")) });
    expect(await other.find("build")).toBeUndefined();
    expect((await other.find("user-role"))?.body).toBe("data scientist");
    expect((await memory.find("build"))?.body).toBe("npm run build:all");
  });

  it("finds by words and by prefixes, ranked", async () => {
    const { memory } = await session();
    await memory.save({ name: "compaction-design", kind: "project", description: "how compaction keeps context", body: "summary plus recent messages" });
    await memory.save({ name: "gpu", kind: "reference", description: "GPU limits", body: "thermal trip at 92 C" });
    const result = await memory.search("compatt compaction");
    expect(result.engine).toBe("fulltext");
    expect(result.records.map((record) => record.name)).toEqual(["compaction-design"]);
    expect((await memory.search("thermal")).records[0]?.name).toBe("gpu");
  });

  it("fuses semantic and full-text rankings when an embedder is configured", async () => {
    const embedder = fakeEmbedder([["car", "automobile", "vehicle"], ["food", "pasta"]]);
    const { memory } = await session("/work/a", embedder);
    await memory.save({ name: "vehicle-notes", kind: "project", description: "about the automobile", body: "it is red" });
    await memory.save({ name: "lunch", kind: "project", description: "pasta at noon", body: "food" });
    // No word in common with the record: only the vectors can find it.
    const result = await memory.search("car");
    expect(result.engine).toBe("hybrid");
    expect(result.records[0]?.name).toBe("vehicle-notes");
  });

  it("falls back to full text, and says so, when the embedder fails", async () => {
    const failing: Embedder = { model: "down", embed: async () => { throw new Error("connect ECONNREFUSED"); } };
    const { memory } = await session("/work/a", failing);
    const saved = await memory.save({ name: "a", kind: "project", description: "alpha", body: "alpha text" });
    expect(saved.note).toContain("not indexed for semantic search");
    const result = await memory.search("alpha");
    expect(result.engine).toBe("fulltext");
    expect(result.note).toContain("ECONNREFUSED");
    expect(result.records.map((record) => record.name)).toEqual(["a"]);
  });

  it("indexes kinds in order within the budget, and never the journal", async () => {
    const { memory } = await session();
    await memory.save({ name: "ref", kind: "reference", description: "a dashboard", body: "x" });
    await memory.save({ name: "me", kind: "user", description: "the user is a data scientist", body: "x" });
    await memory.journal("Goal: finish the compaction.\nNext: tests.");
    const block = memory.promptBlock(4_000);
    expect(block.indexOf("- [user] me:")).toBeLessThan(block.indexOf("- [reference] ref:"));
    expect(block).not.toContain("finish the compaction");
    expect(memory.promptBlock(10)).toContain("(2 more not listed: memory_search finds them)");
    expect((await memory.search("compaction")).records[0]).toMatchObject({
      kind: "session",
      description: "finish the compaction.",
    });
  });

  it("lives beside the global config unless the profile names a path", () => {
    expect(memoryDatabasePath({ maxIndexChars: 1 }, { LOCALHARNESS_CONFIG: join("/x", "config.yaml") })).toBe(join("/x", "memory.db"));
    expect(memoryDatabasePath({ maxIndexChars: 1, path: "/y/m.db" }, {})).toBe("/y/m.db");
  });
});

describe("memory tools", () => {
  it("saves, finds and forgets, each verified against the store", async () => {
    const { memory } = await session();
    const { memory_save, memory_search, memory_forget } = tools(memory);
    const saved = await run(memory_save!, {
      name: "Commit style",
      kind: "feedback",
      description: "commit messages in Italian",
      content: "Write commit messages in Italian. Why: the team reads Italian.",
    });
    expect(saved.raw.error).toBeUndefined();
    expect(saved.text).toContain('saved memory "commit-style" (feedback, this workspace)');
    expect(saved.verification.status).toBe("success");

    const found = await run(memory_search!, { query: "italian commit" });
    expect(found.text).toContain("## commit-style [feedback, this workspace");
    expect(found.text).toContain("check them against the workspace");

    const forgot = await run(memory_forget!, { name: "commit-style" });
    expect(forgot.verification.status).toBe("success");
    const again = await run(memory_forget!, { name: "commit-style" });
    expect(again.raw.error?.code).toBe("NOT_FOUND");
  });

  it("refuses save and forget while the chat is not recorded, and still searches", async () => {
    const { memory } = await session();
    let recording = true;
    const byName = Object.fromEntries(
      createMemoryTools(memory, {
        writeRefusal: () => (recording ? undefined : "not recorded"),
      }).map((tool) => [tool.spec.name, tool]),
    );
    const save = (name: string) =>
      byName.memory_save!.execute({ name, kind: "project", description: "d", content: "body text" });
    expect((await save("kept")).error).toBeUndefined();

    recording = false;
    const refused = await save("refused");
    expect(refused.error?.code).toBe("NOT_RECORDING");
    expect(await memory.find("refused", false)).toBeUndefined();
    const forget = await byName.memory_forget!.execute({ name: "kept" });
    expect(forget.error?.code).toBe("NOT_RECORDING");
    expect(await memory.find("kept", false)).toBeDefined();
    const found = await byName.memory_search!.execute({ query: "body" });
    expect(found.error).toBeUndefined();
    expect(found.observations.map((o) => o.message).join("\n")).toContain("kept");
  });

  it("keeps user facts global by default and refuses the journal kind", async () => {
    const { memory } = await session();
    const { memory_save } = tools(memory);
    const user = await run(memory_save!, { name: "role", kind: "user", description: "role", content: "engineer" });
    expect(user.text).toContain("(user, global)");
    const journal = await run(memory_save!, { name: "x", kind: "session", description: "d", content: "c" });
    expect(journal.raw.error?.code).toBe("INVALID_ARGS");
    expect(memory_save!.spec.category).toBe("memory");
  });
});
