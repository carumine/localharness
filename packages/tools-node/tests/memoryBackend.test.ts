/**
 * The local backend behind a session, the index a session renders from it,
 * and the import of Markdown memories (Claude Code's format).
 */

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalMemoryBackend } from "../src/memory/backend.js";
import { importMemoryDirectory, parseMemoryMarkdown } from "../src/memory/import.js";
import { SessionMemory } from "../src/memory/memory.js";
import { MemoryStore } from "../src/memory/store.js";

const backends: LocalMemoryBackend[] = [];
afterEach(() => {
  for (const b of backends.splice(0)) b.close();
});

async function local(): Promise<LocalMemoryBackend> {
  const dir = mkdtempSync(join(tmpdir(), "membe-"));
  const path = join(dir, "memory.db");
  const backend = new LocalMemoryBackend(await MemoryStore.open(path), path);
  backends.push(backend);
  return backend;
}

describe("local backend", () => {
  it("saves, finds, lists, searches and forgets, scoped by workspace", async () => {
    const backend = await local();
    const saved = await backend.save({ name: "machine-state", kind: "project", description: "machine state", body: "RAM 64 GB, one GPU", workspace: "/w/a" });
    expect(saved.created).toBe(true);
    const again = await backend.save({ name: "machine-state", kind: "project", description: "machine state", body: "RAM 64 GB, one GPU, TP on", workspace: "/w/a" });
    expect(again.created).toBe(false);
    expect((await backend.find("machine-state", "/w/a", false))?.body).toContain("TP on");
    expect(await backend.find("machine-state", "/w/b", false)).toBeUndefined();
    await backend.save({ name: "io", kind: "user", description: "who the user is", body: "experienced engineer" });
    expect((await backend.list("/w/a")).map((r) => r.name).sort()).toEqual(["io", "machine-state"]);
    const found = await backend.search("GPU", "/w/a", 5);
    expect(found.engine).toBe("fulltext");
    expect(found.records[0]?.name).toBe("machine-state");
    expect(await backend.forget("machine-state", "/w/a")).toBe(true);
    expect(await backend.forget("machine-state", "/w/a")).toBe(false);
  });

  it("serves a session: the index is a snapshot that every change refreshes", async () => {
    const memory = new SessionMemory(await local(), "/w/dev");
    await memory.refreshIndex();
    expect(memory.promptBlock(2_000)).toContain("(nothing saved yet)");
    await memory.save({ name: "rule", kind: "feedback", description: "the user makes the commits", body: "never commit" });
    expect(memory.promptBlock(2_000)).toContain("- [feedback] rule: the user makes the commits");
    expect(memory.promptBlock(2_000)).toContain("CURRENT state");
    expect((await memory.search("commit")).records[0]?.name).toBe("rule");
    expect(await memory.forget("rule")).toBe(true);
    expect(memory.promptBlock(2_000)).toContain("(nothing saved yet)");
  });
});

describe("import of Markdown memories", () => {
  it("parses the front matter and skips what is not a memory", () => {
    const parsed = parseMemoryMarkdown("workstation.md", "---\nname: workstation\ndescription: \"the workstation\"\nmetadata:\n  type: project\n---\n\nThe body.\n");
    expect(parsed.skipped).toBeUndefined();
    expect(parsed.input).toMatchObject({ name: "workstation", kind: "project", description: "the workstation", body: "The body." });
    expect(parseMemoryMarkdown("x.md", "no front matter").skipped).toMatch(/no front matter/u);
    expect(parseMemoryMarkdown("y.md", "---\nname: y\n---\nbody").skipped).toMatch(/no description/u);
  });

  it("imports a directory as global memories, updating on a second run", async () => {
    const backend = await local();
    const dir = mkdtempSync(join(tmpdir(), "memimp-"));
    writeFileSync(join(dir, "MEMORY.md"), "# index\n- [a](a.md)\n");
    writeFileSync(join(dir, "a.md"), "---\nname: a\ndescription: done a\nmetadata:\n  type: reference\n---\nA\n");
    writeFileSync(join(dir, "b.md"), "---\nname: b\ndescription: done b\nmetadata:\n  type: feedback\n---\nB\n");
    writeFileSync(join(dir, "c.md"), "no front matter\n");
    const first = await importMemoryDirectory(backend, dir);
    expect(first).toEqual({ saved: ["a", "b"], updated: [], skipped: ["MEMORY.md: index file", "c.md: no front matter"] });
    const second = await importMemoryDirectory(backend, dir);
    expect(second.updated).toEqual(["a", "b"]);
    const all = await backend.list("/any");
    expect(all.map((r) => `${r.kind}:${r.name}:${r.workspace ?? "global"}`).sort()).toEqual(["feedback:b:global", "reference:a:global"]);
  });
});
