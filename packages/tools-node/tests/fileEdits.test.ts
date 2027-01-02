/**
 * write_file, edit_file and delete_file: the three ways to change a file,
 * behind one transaction. What is pinned here is both halves of that sentence
 * — that the easy case is easy, and that none of the transaction's guarantees
 * was left out on the way.
 */

import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import type { RawExecution } from "@localharness/protocol";
import { deleteFileTool, editFileTool, writeFileTool } from "../src/editing/fileEdits.js";

async function workspace(files: Record<string, string> = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "localharness-file-edits-"));
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content, "utf8");
  }
  return root;
}

const read = (root: string, path: string): Promise<string> => readFile(join(root, path), "utf8");
const reported = (raw: RawExecution): string =>
  raw.observations.map((observation) => observation.message).join("\n");

describe("write_file", () => {
  it("creates a file, its folders, and the final newline a model rarely types", async () => {
    const root = await workspace();
    const tool = writeFileTool(root);
    const args = { path: "src/app/panel.component.html", content: '<section class="panel">\n</section>' };
    const raw = await tool.execute(args);

    expect(raw.error).toBeUndefined();
    expect(await read(root, "src/app/panel.component.html")).toBe('<section class="panel">\n</section>\n');
    expect(raw.changedPaths).toEqual([
      { path: "src/app/panel.component.html", expectedKind: "file", operation: "create" },
    ]);
    expect(reported(raw)).toContain("A src/app/panel.component.html");
    expect(await tool.verify(args, raw)).toMatchObject({
      status: "success",
      details: "all 1 write_file postconditions match",
    });
  });

  it("replaces an existing file and keeps its line endings", async () => {
    const root = await workspace({ "windows.ts": "export const a = 1;\r\nexport const b = 2;\r\n" });
    const raw = await writeFileTool(root).execute({
      path: "windows.ts",
      content: "export const a = 10;\nexport const b = 20;\n",
    });

    expect(raw.error).toBeUndefined();
    expect(await read(root, "windows.ts")).toBe("export const a = 10;\r\nexport const b = 20;\r\n");
    expect(raw.changedPaths[0]).toMatchObject({ path: "windows.ts", operation: "update" });
    expect(reported(raw)).toContain("Kept the conventions of the file it replaces: CRLF line endings");
  });

  it("writes an empty file when asked for one", async () => {
    const root = await workspace();
    const raw = await writeFileTool(root).execute({ path: "pkg/__init__.py", content: "" });

    expect(raw.error).toBeUndefined();
    expect(await read(root, "pkg/__init__.py")).toBe("");
  });

  // What is asked for is a state, and the state holds: failing told a model
  // that had already done the work that it had not.
  it("succeeds without writing when the file already holds that content", async () => {
    const root = await workspace({ "a.txt": "same\n" });
    const tool = writeFileTool(root);
    const args = { path: "a.txt", content: "same" };
    const raw = await tool.execute(args);

    expect(raw.error).toBeUndefined();
    expect(raw.changedPaths).toEqual([]);
    expect(reported(raw)).toContain("already holds exactly this content; nothing was written");
    expect((await tool.verify(args, raw)).status).toBe("success");
  });

  it("names the changed path relative to the workspace whatever was passed", async () => {
    const root = await workspace();
    const raw = await writeFileTool(root).execute({ path: join(root, "docs", "note.md"), content: "x" });

    expect(raw.error).toBeUndefined();
    expect(raw.changedPaths[0]?.path).toBe("docs/note.md");
  });

  it("refuses a path outside the workspace", async () => {
    const root = await workspace();
    const raw = await writeFileTool(root).execute({ path: "../outside.txt", content: "x" });

    expect(raw.error?.code).toBe("PATH_OUTSIDE_WORKSPACE");
    expect(raw.error?.message).toContain("run_command");
  });

  // The guarantees are the transaction's, so they hold here without being
  // written twice.
  it("refuses content that would not parse, like any other mutation", async () => {
    const root = await workspace({ "ok.ts": "export const a = 1;\n" });
    const raw = await writeFileTool(root).execute({
      path: "ok.ts",
      content: "export const a = {;\n",
    });

    expect(raw.error?.code).toBe("SYNTAX_REGRESSION");
    expect(await read(root, "ok.ts")).toBe("export const a = 1;\n");
  });

  it("raises the same warnings a patch would", async () => {
    const root = await workspace();
    const raw = await writeFileTool(root).execute({
      path: "src/mock.ts",
      content: "import { Doc } from './models/doc';\nexport const docs: Doc[] = [];\n",
    });

    expect(raw.error).toBeUndefined();
    expect(raw.warnings?.map((warning) => warning.kind)).toContain("unresolved_imports");
  });

  it("refuses a NUL byte instead of writing a binary file", async () => {
    const root = await workspace();
    const raw = await writeFileTool(root).execute({ path: "a.txt", content: "a\0b" });

    expect(raw.error?.code).toBe("INVALID_ARGS");
  });
});

describe("edit_file", () => {
  const SERVICE = [
    "export class DocService {",
    "  load(id: string) {",
    "    return this.http.get(\"/api/docs/\" + id);",
    "  }",
    "",
    "  save(doc: Doc) {",
    "    return this.http.post('/api/docs', doc);",
    "  }",
    "}",
    "",
  ].join("\n");

  it("replaces one piece of text and leaves every other byte alone", async () => {
    const root = await workspace({ "doc.service.ts": SERVICE.replaceAll("\n", "\r\n") });
    const tool = editFileTool(root);
    const args = { path: "doc.service.ts", old_string: "this.http.get(", new_string: "this.client.get(" };
    const raw = await tool.execute(args);

    expect(raw.error).toBeUndefined();
    expect(await read(root, "doc.service.ts")).toBe(
      SERVICE.replace("this.http.get(", "this.client.get(").replaceAll("\n", "\r\n"),
    );
    expect(raw.changedPaths).toEqual([
      { path: "doc.service.ts", expectedKind: "file", operation: "update" },
    ]);
    expect((await tool.verify(args, raw)).status).toBe("success");
  });

  it("spells a multi-line replacement with the file's own line endings", async () => {
    const root = await workspace({ "doc.service.ts": SERVICE.replaceAll("\n", "\r\n") });
    const raw = await editFileTool(root).execute({
      path: "doc.service.ts",
      old_string: "  load(id: string) {\n    return this.http.get(\"/api/docs/\" + id);\n  }",
      new_string: "  load(id: string) {\n    this.log(id);\n    return this.http.get(\"/api/docs/\" + id);\n  }",
    });

    expect(raw.error).toBeUndefined();
    const text = await read(root, "doc.service.ts");
    expect(text).toContain("  load(id: string) {\r\n    this.log(id);\r\n    return");
    expect(text).not.toMatch(/[^\r]\n/);
  });

  it("deletes text when new_string is empty", async () => {
    const root = await workspace({ "a.txt": "keep\ndrop\nkeep too\n" });
    const raw = await editFileTool(root).execute({ path: "a.txt", old_string: "drop\n", new_string: "" });

    expect(raw.error).toBeUndefined();
    expect(await read(root, "a.txt")).toBe("keep\nkeep too\n");
  });

  it("refuses to choose between several places, and names them", async () => {
    const root = await workspace({ "doc.service.ts": SERVICE });
    const raw = await editFileTool(root).execute({
      path: "doc.service.ts",
      old_string: "this.http.",
      new_string: "this.client.",
    });

    expect(raw.error?.code).toBe("NOT_UNIQUE");
    expect(raw.error?.message).toContain("occurs 2 times in doc.service.ts (lines 3, 7)");
    expect(raw.error?.message).toContain("replace_all");
    expect(await read(root, "doc.service.ts")).toBe(SERVICE);
  });

  it("changes every place when replace_all says so", async () => {
    const root = await workspace({ "doc.service.ts": SERVICE });
    const raw = await editFileTool(root).execute({
      path: "doc.service.ts",
      old_string: "this.http.",
      new_string: "this.client.",
      replace_all: true,
    });

    expect(raw.error).toBeUndefined();
    expect(await read(root, "doc.service.ts")).toBe(SERVICE.replaceAll("this.http.", "this.client."));
  });

  // The mistake a model makes copying a block: the words right, the leading
  // whitespace not.
  it("finds whole lines whose indentation was copied wrong, and says it did", async () => {
    const root = await workspace({ "doc.service.ts": SERVICE });
    const tool = editFileTool(root);
    const args = {
      path: "doc.service.ts",
      // The block as it reads in the file, minus the two spaces it sits at.
      old_string: "save(doc: Doc) {\n  return this.http.post('/api/docs', doc);\n}",
      new_string: "save(doc: Doc) {\n  return this.http.put('/api/docs', doc);\n}",
    };
    const raw = await tool.execute(args);

    expect(raw.error).toBeUndefined();
    expect(await read(root, "doc.service.ts")).toBe(SERVICE.replace(".post(", ".put("));
    expect(reported(raw)).toContain("Normalized request: old_string was matched as whole lines");
    expect((await tool.verify(args, raw)).details).toContain("after 1 host repair(s), not the request as sent");
  });

  it("does not let the tolerant match pick one of several look-alikes", async () => {
    const root = await workspace({ "list.py": "if a:\n    run()\nif b:\n        run()\n" });
    const raw = await editFileTool(root).execute({
      path: "list.py",
      // A tab where the file has spaces: found nowhere exactly, twice loosely.
      old_string: "\trun()",
      new_string: "\tstop()",
    });

    expect(raw.error?.code).toBe("NOT_UNIQUE");
    expect(raw.error?.message).toContain("once differences in indentation are ignored");
  });

  it("shows the closest current lines when the text is not there", async () => {
    const root = await workspace({ "doc.service.ts": SERVICE });
    const raw = await editFileTool(root).execute({
      path: "doc.service.ts",
      old_string: "    return this.http.post('/api/documents', doc);",
      new_string: "    return this.http.put('/api/documents', doc);",
    });

    expect(raw.error?.code).toBe("NO_MATCH");
    expect(raw.error?.message).toContain("old_string was not found in doc.service.ts");
    expect(raw.error?.message).toContain("7\t    return this.http.post('/api/docs', doc);");
    expect(raw.error?.message).not.toContain("patch");
    expect(await read(root, "doc.service.ts")).toBe(SERVICE);
  });

  it("points at write_file for a file that does not exist", async () => {
    const root = await workspace();
    const raw = await editFileTool(root).execute({ path: "new.ts", old_string: "a", new_string: "b" });

    expect(raw.error?.code).toBe("ENOENT");
    expect(raw.error?.message).toContain("create it with write_file");
  });

  it("refuses an edit that states no change", async () => {
    const root = await workspace({ "a.txt": "x\n" });
    const tool = editFileTool(root);

    expect((await tool.execute({ path: "a.txt", old_string: "", new_string: "y" })).error?.code)
      .toBe("INVALID_ARGS");
    expect((await tool.execute({ path: "a.txt", old_string: "x", new_string: "x" })).error?.code)
      .toBe("NO_CHANGE");
    expect((await tool.execute({ path: "a.txt", old_string: "x", new_string: "y", replace_all: "yes" })).error?.code)
      .toBe("INVALID_ARGS");
  });

  it("refuses an edit that would leave the file unparseable", async () => {
    const root = await workspace({ "ok.ts": "export function f() {\n  return 1;\n}\n" });
    const raw = await editFileTool(root).execute({
      path: "ok.ts",
      old_string: "  return 1;\n}",
      new_string: "  return 1;",
    });

    expect(raw.error?.code).toBe("SYNTAX_REGRESSION");
    expect(await read(root, "ok.ts")).toBe("export function f() {\n  return 1;\n}\n");
  });
});

describe("delete_file", () => {
  it("removes the file and verifies that it is gone", async () => {
    const root = await workspace({ "src/old.ts": "export const old = 1;\n", "src/kept.ts": "export {};\n" });
    const tool = deleteFileTool(root);
    const args = { path: "src/old.ts" };
    const raw = await tool.execute(args);

    expect(raw.error).toBeUndefined();
    await expect(read(root, "src/old.ts")).rejects.toMatchObject({ code: "ENOENT" });
    expect(await read(root, "src/kept.ts")).toBe("export {};\n");
    expect(raw.changedPaths).toHaveLength(1);
    expect(raw.changedPaths[0]).toMatchObject({ path: "src/old.ts", operation: "delete" });
    expect(reported(raw)).toContain("D src/old.ts");
    expect(await tool.verify(args, raw)).toMatchObject({
      status: "success",
      details: "all 1 delete_file postconditions match",
    });
  });

  it("refuses a path that holds no file, by its own name", async () => {
    const root = await workspace({ "src/kept.ts": "export {};\n" });
    const raw = await deleteFileTool(root).execute({ path: "src/missing.ts" });

    expect(raw.error?.code).toBe("ENOENT");
    expect(raw.error?.message).toContain('delete_file requires an existing file at "src/missing.ts"');
    expect(raw.changedPaths).toEqual([]);
  });

  it("does not delete a folder or leave the workspace", async () => {
    const root = await workspace({ "src/kept.ts": "export {};\n" });
    const tool = deleteFileTool(root);

    expect((await tool.execute({ path: "src" })).error?.code).toBe("INVALID_PATH_KIND");
    expect((await tool.execute({ path: "../outside.ts" })).error).toBeDefined();
    expect(await read(root, "src/kept.ts")).toBe("export {};\n");
  });
});
