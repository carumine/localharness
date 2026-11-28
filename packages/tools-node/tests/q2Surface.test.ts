/**
 * Minimal surface — regression over the removals from the default catalogue.
 *
 * Q2 had removed create_directory and run_tests. A later A/B campaign
 * — 228 cases, two models, two fixtures — removed four more:
 * get_project_map, get_architecture_map, list_directory and
 * get_syntax_symbols. Their adapters were deleted later, past the
 * review date the removal had set itself.
 *
 * Then apply_patch was removed too, on the evidence of the local
 * transcripts, and delete_file took its place.
 *
 * Deep path coverage stays in workspacePolicy.test.ts.
 */

import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createDefaultTools } from "../src/index.js";

const RETIRED = [
  "create_directory",
  "run_tests",
  "get_project_map",
  "get_architecture_map",
  "list_directory",
  "get_syntax_symbols",
  "apply_patch",
] as const;

describe("superficie predefinita ridotta", () => {
  it("non pubblicizza i tool rimossi", () => {
    const names = createDefaultTools("C:\\fake").map((t) => t.spec.name);
    for (const retired of RETIRED) expect(names).not.toContain(retired);
    // Nine after the A/B removals; eleven since write_file and edit_file
    // joined apply_patch, and eleven still with delete_file in its
    // place: decisions taken on the evidence of runs, not yet of a benchmark.
    expect(names).toHaveLength(11);
    expect(names).toEqual(expect.arrayContaining(["edit_file", "write_file", "delete_file"]));
  });

  it("the two navigation primitives measured as load-bearing stay", () => {
    // find_files carries the questions about the shape of the tree,
    // search_text those about content: removing either costs 3.8x-4.8x the
    // context on its own question. They are the only two navigation rows the
    // measurement justifies.
    const names = createDefaultTools("C:\\fake").map((t) => t.spec.name);
    expect(names).toContain("find_files");
    expect(names).toContain("search_text");
    expect(names).toContain("read_file");
  });

  it("write_file crea le directory parent mancanti", async () => {
    const ws = await mkdtemp(join(tmpdir(), "localharness-q2-"));
    const writeFile = createDefaultTools(ws).find((t) => t.spec.name === "write_file");
    expect(writeFile).toBeDefined();
    const args = { path: "deep/nested/dir/nuovo.txt", content: "contenuto\n" };
    const raw = await writeFile!.execute(args);
    expect(raw.error).toBeUndefined();
    const verification = await writeFile!.verify(args, raw);
    expect(verification.status).toBe("success");
    const content = await readFile(
      join(ws, "deep", "nested", "dir", "nuovo.txt"),
      "utf8",
    );
    expect(content).toBe("contenuto\n");
  });

  it("keeps the policy of the default mutations", () => {
    const specs = new Map(
      createDefaultTools("C:\\fake").map((t) => [t.spec.name, t.spec]),
    );
    // Not readonly and uncategorized: all three answer to fileWritesPolicy.
    for (const name of ["edit_file", "write_file", "delete_file"]) {
      expect(specs.get(name)?.readonly, name).toBe(false);
      expect(specs.get(name)?.category, name).toBeUndefined();
    }
  });
});
