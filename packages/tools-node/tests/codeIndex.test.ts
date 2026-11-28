/**
 * The code index on a small workspace: chunks, conceptual search, incremental
 * refresh, and the tool's verification that pointed-at files are unchanged.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CodeIndex, chunkLines, indexable } from "../src/memory/codeIndex.js";
import { codebaseSearchTool } from "../src/memory/codeIndexTool.js";

const open: CodeIndex[] = [];
afterEach(() => {
  for (const i of open.splice(0)) i.close();
});

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), "codeidx-"));
  mkdirSync(join(root, "src"));
  mkdirSync(join(root, "node_modules", "x"), { recursive: true });
  writeFileSync(join(root, "src", "policy.ts"), "export function admitToolCall(request) {\n  // the policy decides before any mutation runs\n  return ruling(request);\n}\n");
  writeFileSync(join(root, "src", "transcript.ts"), "export class TranscriptWriter {\n  append(event) { /* writes the JSONL transcript */ }\n}\n");
  writeFileSync(join(root, "node_modules", "x", "index.js"), "module.exports = 'ignored dependency';\n");
  writeFileSync(join(root, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0]));
  writeFileSync(join(root, "package-lock.json"), "{}");
  return root;
}

async function indexOf(root: string): Promise<CodeIndex> {
  const index = await CodeIndex.open(join(root, "..", `idx-${Date.now()}-${Math.random()}.db`), root);
  open.push(index);
  return index;
}

describe("code index", () => {
  it("chunks by line windows and skips binaries, lockfiles and dependencies", async () => {
    expect(chunkLines(Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join("\n")).map((c) => [c.startLine, c.endLine])).toEqual([[1, 48], [41, 88], [81, 100]]);
    expect(indexable("src/a.ts")).toBe(true);
    expect(indexable("package-lock.json")).toBe(false);
    expect(indexable("dist/app.min.js")).toBe(false);
    const root = workspace();
    const index = await indexOf(root);
    const report = await index.refresh();
    expect(report.filesIndexed).toBe(2);
    expect(index.stats()).toEqual({ files: 2, chunks: 2 });
  });

  it("answers a conceptual question with the file and lines, and refreshes incrementally", async () => {
    const root = workspace();
    const index = await indexOf(root);
    await index.refresh();
    const found = await index.search("where are tool calls admitted by the policy", 3);
    expect(found.engine).toBe("fulltext");
    expect(found.hits[0]?.path).toBe("src/policy.ts");
    expect(found.hits[0]?.startLine).toBe(1);
    // Unchanged: nothing re-read. Changed: that file only. Removed: dropped.
    expect((await index.refresh()).filesIndexed).toBe(0);
    writeFileSync(join(root, "src", "transcript.ts"), "export class TranscriptWriter { /* rewritten */ }\n");
    rmSync(join(root, "src", "policy.ts"));
    const second = await index.refresh();
    expect(second).toMatchObject({ filesIndexed: 1, filesRemoved: 1 });
    expect((await index.search("policy admitted", 3)).hits).toEqual([]);
  });

  it("the tool reports pointers and its verification fails when a pointed-at file changed", async () => {
    const root = workspace();
    const index = await indexOf(root);
    const tool = codebaseSearchTool(root, index);
    const raw = await tool.execute({ query: "writes the transcript" });
    expect(raw.error).toBeUndefined();
    expect(raw.observations[0]!.message).toContain("src/transcript.ts:1-");
    expect(raw.observations[0]!.message).toContain("Pointers, not facts");
    expect((await tool.verify({}, raw)).status).toBe("success");
    writeFileSync(join(root, "src", "transcript.ts"), "changed\n");
    const after = await tool.verify({}, raw);
    expect(after.status).toBe("failure");
    expect(after.details).toContain("src/transcript.ts");
  });
});
