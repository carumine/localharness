import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createDefaultTools } from "../src/index.js";
import { readFileTool } from "../src/filesystem/readFile.js";
import { writeFileTool } from "../src/editing/fileEdits.js";
import { resolveRealWithinWorkspace } from "../src/common.js";

async function makeWorkspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), "localharness-test-"));
}

describe("readFileTool", () => {
  it("returns file content as an observation", async () => {
    const workspace = await makeWorkspace();
    await writeFile(join(workspace, "hello.txt"), "hello\n", "utf8");

    const tool = readFileTool(workspace);
    const raw = await tool.execute({ path: "hello.txt" });

    expect(raw.error).toBeUndefined();
    expect(raw.observations[0]?.message).toContain("hello");
    expect((await tool.verify({ path: "hello.txt" }, raw)).status).toBe("success");
  });

  it("fails verification if the file changes after it was read", async () => {
    const workspace = await makeWorkspace();
    const path = join(workspace, "changing.txt");
    await writeFile(path, "before", "utf8");
    const tool = readFileTool(workspace);
    const raw = await tool.execute({ path: "changing.txt" });

    await writeFile(path, "after", "utf8");

    expect((await tool.verify({ path: "changing.txt" }, raw)).status).toBe(
      "failure",
    );
  });

  it("returns focused line ranges without normalizing CRLF", async () => {
    const workspace = await makeWorkspace();
    await writeFile(`${workspace}/lines.txt`, "one\r\ntwo\r\nthree\r\n", "utf8");
    const raw = await readFileTool(workspace).execute({
      path: "lines.txt",
      start_line: 2,
      end_line: 3,
    });

    expect(raw.error).toBeUndefined();
    expect(raw.observations.map((observation) => observation.message).join("\n")).toContain(
      "two\r\nthree",
    );
  });

  it("rejects reversed and out-of-bounds ranges", async () => {
    const workspace = await makeWorkspace();
    await writeFile(join(workspace, "short.txt"), "one\ntwo\n", "utf8");
    const tool = readFileTool(workspace);

    expect(
      (await tool.execute({ path: "short.txt", start_line: 2, end_line: 1 }))
        .error?.code,
    ).toBe("INVALID_ARGS");
    // A narrow request beyond EOF must not expand into a full-file read.
    const beyond = await tool.execute({ path: "short.txt", start_line: 9 });
    expect(beyond.error?.code).toBe("INVALID_ARGS");
    expect(beyond.observations[0]?.message).not.toContain("one\ntwo");
  });

  it("fails with ENOENT on a missing file", async () => {
    const raw = await readFileTool(await makeWorkspace()).execute({
      path: "missing.txt",
    });
    expect(raw.error?.code).toBe("ENOENT");
  });

  it("truncates long text with an explicit marker and honors a custom cap", async () => {
    const workspace = await makeWorkspace();
    await writeFile(join(workspace, "long.txt"), "x".repeat(8_000), "utf8");
    const raw = await readFileTool(workspace, { maxContentChars: 1_024 }).execute({
      path: "long.txt",
    });

    expect(raw.error).toBeUndefined();
    expect(raw.observations[0]?.message).toContain("truncated");
    expect(raw.observations[0]!.message.length).toBeLessThan(2_000);
  });

  it("reevaluates a live content cap on every read", async () => {
    const workspace = await makeWorkspace();
    await writeFile(join(workspace, "first.txt"), "x".repeat(8_000), "utf8");
    await writeFile(join(workspace, "second.txt"), "y".repeat(8_000), "utf8");
    let cap = 100;
    let evaluations = 0;
    const tool = readFileTool(workspace, {
      maxContentChars: () => {
        evaluations += 1;
        return cap;
      },
    });

    const first = await tool.execute({ path: "first.txt" });
    expect(first.observations[0]?.message).toContain(
      "read_file truncated: first 100 of 8000",
    );
    cap = 200;
    const second = await tool.execute({ path: "second.txt" });
    expect(second.observations[0]?.message).toContain(
      "read_file truncated: first 200 of 8000",
    );
    expect(evaluations).toBe(2);
  });

  it("refuses oversized and binary files", async () => {
    const workspace = await makeWorkspace();
    await writeFile(
      join(workspace, "large.txt"),
      "x".repeat(4 * 1024 * 1024 + 1),
      "utf8",
    );
    await writeFile(join(workspace, "binary.dat"), Buffer.from([1, 0, 2]));
    const tool = readFileTool(workspace, { maxContentChars: 1_024 });

    expect((await tool.execute({ path: "large.txt" })).error?.code).toBe(
      "FILE_TOO_LARGE",
    );
    expect((await tool.execute({ path: "binary.dat" })).error?.code).toBe(
      "BINARY_FILE",
    );
  });

  // A benchmark's pricelist task solved its code and still failed on
  // context_exhausted: 542k prompt tokens against ~14k of distinct tool data,
  // one 38 KB file served five times.
  describe("repeat reads", () => {
    async function workspaceWith(content: string): Promise<string> {
      const workspace = await makeWorkspace();
      await writeFile(join(workspace, "note.txt"), content, "utf8");
      return workspace;
    }

    it("alternates an unchanged re-read between a digest pointer and the bytes", async () => {
      const workspace = await workspaceWith("alpha beta gamma\n");
      const tool = readFileTool(workspace);

      const first = await tool.execute({ path: "note.txt" });
      const second = await tool.execute({ path: "note.txt" });
      const third = await tool.execute({ path: "note.txt" });
      const fourth = await tool.execute({ path: "note.txt" });

      expect(first.observations[0]?.message).toBe("alpha beta gamma\n");
      expect(third.observations[0]?.message).toBe(first.observations[0]?.message);
      expect(second.error).toBeUndefined();
      expect(second.observations[0]?.message).not.toContain("alpha beta gamma");
      expect(second.observations[0]?.message).toContain("byte-identical");
      expect(second.observations[0]?.message).not.toContain("(request");
      expect(second.observations[0]?.message).toContain("request the same read again");
      expect(fourth.observations[0]?.message).toBe(second.observations[0]?.message);
      // The pointer is a claim about current bytes, so it must still verify.
      expect(second.verificationHint?.observedSha256).toBe(
        first.verificationHint?.observedSha256,
      );
      expect((await tool.verify({ path: "note.txt" }, second)).status).toBe("success");
    });

    it("serves the new bytes in full once the file changes", async () => {
      const workspace = await workspaceWith("before\n");
      const tool = readFileTool(workspace);

      await tool.execute({ path: "note.txt" });
      const pointer = await tool.execute({ path: "note.txt" });
      expect(pointer.observations[0]?.message).toContain("byte-identical");
      await writeFile(join(workspace, "note.txt"), "after\n", "utf8");
      const reread = await tool.execute({ path: "note.txt" });

      expect(reread.observations[0]?.message).toContain("after");
      expect(reread.observations[0]?.message).not.toContain("byte-identical");
      const nextPointer = await tool.execute({ path: "note.txt" });
      expect(nextPointer.observations[0]?.message).toContain("byte-identical");
      const fullAgain = await tool.execute({ path: "note.txt" });
      expect(fullAgain.observations[0]?.message).toBe(reread.observations[0]?.message);
    });

    it("alternates a line range without disturbing another range", async () => {
      const workspace = await workspaceWith("one\ntwo\nthree\nfour\n");
      const tool = readFileTool(workspace);
      const firstRange = { path: "note.txt", start_line: 1, end_line: 2 };
      const otherRange = { path: "note.txt", start_line: 3, end_line: 4 };

      const first = await tool.execute(firstRange);
      const second = await tool.execute(firstRange);
      const other = await tool.execute(otherRange);
      const third = await tool.execute(firstRange);
      const fourth = await tool.execute(firstRange);
      const otherAgain = await tool.execute(otherRange);

      expect(first.observations.at(-1)?.message).toBe("one\ntwo\n");
      expect(third.observations.at(-1)?.message).toBe(first.observations.at(-1)?.message);
      expect(second.observations[0]?.message).toBe(fourth.observations[0]?.message);
      expect(second.observations[0]?.message).toContain("lines 1-2 of note.txt");
      expect(other.observations.at(-1)?.message).toBe("three\nfour\n");
      expect(otherAgain.observations[0]?.message).toContain("byte-identical");
      expect(otherAgain.observations[0]?.message).toContain("lines 3-4 of note.txt");
    });

    it("alternates a truncated copy and warns that it was incomplete", async () => {
      const workspace = await workspaceWith("y".repeat(4_096));
      const tool = readFileTool(workspace, { maxContentChars: 64 });

      const first = await tool.execute({ path: "note.txt" });
      const second = await tool.execute({ path: "note.txt" });
      const third = await tool.execute({ path: "note.txt" });
      const fourth = await tool.execute({ path: "note.txt" });

      expect(first.observations[0]?.message).toContain("truncated");
      expect(second.observations[0]?.message).toContain("truncated");
      expect(second.observations[0]?.message).toContain("line range");
      expect(third.observations[0]?.message).toBe(first.observations[0]?.message);
      expect(fourth.observations[0]?.message).toBe(second.observations[0]?.message);
    });

    it("keeps repeating the content when the host may evict history", async () => {
      const workspace = await workspaceWith("alpha beta gamma\n");
      const tool = readFileTool(workspace, { pointerOnRepeat: false });

      await tool.execute({ path: "note.txt" });
      const second = await tool.execute({ path: "note.txt" });

      expect(second.observations[0]?.message).toContain("alpha beta gamma");
    });

    describe("after the file changed", () => {
      const numbered = (count: number): string =>
        `${Array.from({ length: count }, (_, index) => `line ${index + 1}`).join("\n")}\n`;

      it("sends only the changed lines after a pointer, then resumes the cycle", async () => {
        const workspace = await workspaceWith(numbered(40));
        const tool = readFileTool(workspace);

        await tool.execute({ path: "note.txt" });
        const pointer = await tool.execute({ path: "note.txt" });
        expect(pointer.observations[0]?.message).toContain("byte-identical");
        await writeFile(
          join(workspace, "note.txt"),
          numbered(40).replace("line 20\n", "line twenty\nline 20.5\n"),
          "utf8",
        );
        const reread = await tool.execute({ path: "note.txt" });

        expect(reread.error).toBeUndefined();
        const [preamble, body] = reread.observations.map((observation) => observation.message);
        expect(preamble).toContain("changed since the copy returned earlier");
        expect(preamble).toContain("Every line not shown is exactly as in that copy");
        expect(body).toContain("@@ now lines 18-23 @@");
        expect(body).toContain(" 18\tline 18");
        expect(body).toContain("-\tline 20");
        expect(body).toContain("+20\tline twenty");
        expect(body).toContain("+21\tline 20.5");
        expect(body).toContain(" 22\tline 21");
        expect(body).not.toContain("line 5\n");
        // What was read is still the current file, and still verifies.
        expect((await tool.verify({ path: "note.txt" }, reread)).status).toBe("success");

        // That answer is now the copy of record: an unchanged re-read points.
        const again = await tool.execute({ path: "note.txt" });
        expect(again.observations[0]?.message).toContain("byte-identical");
        const fullAgain = await tool.execute({ path: "note.txt" });
        expect(fullAgain.observations.at(-1)?.message).toContain("line twenty");
        expect(fullAgain.observations.at(-1)?.message).toContain("line 20.5");
      });

      it("sends the whole text when most of it changed", async () => {
        const workspace = await workspaceWith(numbered(10));
        const tool = readFileTool(workspace);

        await tool.execute({ path: "note.txt" });
        await writeFile(join(workspace, "note.txt"), "entirely\ndifferent\ncontent\n", "utf8");
        const reread = await tool.execute({ path: "note.txt" });

        expect(reread.observations[0]?.message).toBe("entirely\ndifferent\ncontent\n");
      });

      it("says so when only the line terminators changed", async () => {
        const workspace = await workspaceWith(numbered(10));
        const tool = readFileTool(workspace);

        await tool.execute({ path: "note.txt" });
        await writeFile(join(workspace, "note.txt"), numbered(10).replaceAll("\n", "\r\n"), "utf8");
        const reread = await tool.execute({ path: "note.txt" });

        expect(reread.observations).toHaveLength(1);
        expect(reread.observations[0]?.message).toContain("only in its line terminators");
      });

      it("numbers a re-read line range by the file's own lines", async () => {
        const workspace = await workspaceWith(numbered(100));
        const tool = readFileTool(workspace);

        await tool.execute({ path: "note.txt", start_line: 20, end_line: 80 });
        await writeFile(join(workspace, "note.txt"), numbered(100).replace("line 40\n", "line forty\n"), "utf8");
        const reread = await tool.execute({ path: "note.txt", start_line: 20, end_line: 80 });

        const body = reread.observations.at(-1)?.message ?? "";
        expect(reread.observations[0]?.message).toContain("lines 20-80 of note.txt changed");
        expect(body).toContain("+40\tline forty");
        expect(body).toContain(" 38\tline 38");
      });

      it("keeps sending full text when the host may evict history", async () => {
        const workspace = await workspaceWith(numbered(40));
        const tool = readFileTool(workspace, { pointerOnRepeat: false });

        await tool.execute({ path: "note.txt" });
        await writeFile(join(workspace, "note.txt"), numbered(40).replace("line 20\n", "line twenty\n"), "utf8");
        const reread = await tool.execute({ path: "note.txt" });

        expect(reread.observations[0]?.message).toContain("line 1\nline 2\n");
      });
    });

    it("resets the repeat cycle after a conversation handoff", async () => {
      const workspace = await workspaceWith("alpha beta gamma\n");
      const tool = readFileTool(workspace);

      const first = await tool.execute({ path: "note.txt" });
      const pointer = await tool.execute({ path: "note.txt" });
      expect(pointer.observations[0]?.message).toContain("byte-identical");
      tool.forgetConversation?.();
      const again = await tool.execute({ path: "note.txt" });
      expect(again.observations[0]?.message).toBe(first.observations[0]?.message);
      const after = await tool.execute({ path: "note.txt" });
      expect(after.observations[0]?.message).toContain("byte-identical");
    });

    it("does not share read memory between two workspaces", async () => {
      const first = await workspaceWith("shared text\n");
      const second = await workspaceWith("shared text\n");

      await readFileTool(first).execute({ path: "note.txt" });
      const fresh = await readFileTool(second).execute({ path: "note.txt" });

      expect(fresh.observations[0]?.message).toContain("shared text");
    });
  });
});

describe("default toolset", () => {
  it("forwards successful read_file paths to the warm-up hook", async () => {
    const workspace = await makeWorkspace();
    await writeFile(join(workspace, "hello.txt"), "hello\n", "utf8");
    const warmed: string[] = [];
    const tools = createDefaultTools(workspace, {
      onReadFile: (file) => warmed.push(file),
    });
    const read = tools.find((tool) => tool.spec.name === "read_file")!;
    await read.execute({ path: "hello.txt", start_line: 0 });
    expect(warmed).toEqual([]);
    await read.execute({ path: "hello.txt" });
    expect(warmed).toEqual([join(workspace, "hello.txt")]);
  });

  // Until 2026-10 apply_patch stood alone. write_file and edit_file came back
  // as two more ways into the SAME transaction (editing/transaction.ts), for
  // the two edits a patch grammar serves worst: a new file and one replacement.
  // Then apply_patch was removed and delete_file came back for
  // the one operation the other two cannot express. The rest stays retired.
  it("exposes exactly the filesystem and git tools in catalogue order", async () => {
    const tools = createDefaultTools(await makeWorkspace());
    const names = tools.map((tool) => tool.spec.name);
    expect(names).toEqual([
      "find_files",
      "search_text",
      "read_file",
      "git_status",
      "git_diff",
      "git_log",
      "git_blame",
      "edit_file",
      "write_file",
      "delete_file",
    ]);
    const removed = [
      "create_file",
      "apply_edits",
      "apply_file_ops",
      "edit_file_by_instruction",
      "syntax_edit",
      "move_file",
      "apply_patch",
    ];

    expect(
      tools.filter((tool) => !tool.spec.readonly).map((tool) => tool.spec.name),
    ).toEqual(["edit_file", "write_file", "delete_file"]);
    for (const name of removed) expect(names).not.toContain(name);
  });
});

describe("workspace confinement", () => {
  it("read_file refuses a junction escaping the workspace", async () => {
    const base = await mkdtemp(join(tmpdir(), "localharness-escape-"));
    const workspace = join(base, "workspace");
    const outside = join(base, "outside");
    await mkdir(workspace, { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "secret.txt"), "confidential", "utf8");
    await symlink(outside, join(workspace, "vault"), "junction");

    const raw = await readFileTool(workspace).execute({
      path: "vault/secret.txt",
    });

    expect(raw.error?.code).toBe("PATH_OUTSIDE_WORKSPACE");
    expect(await readFile(join(outside, "secret.txt"), "utf8")).toBe(
      "confidential",
    );
  });

  // A dangling link is not a missing file: a write to it creates its target.
  // Its target, not its name, is what the workspace check must see.
  it.skipIf(process.platform === "win32")("write_file refuses a dangling link that leads outside", async () => {
    const base = await mkdtemp(join(tmpdir(), "localharness-dangling-"));
    const workspace = join(base, "workspace");
    const outside = join(base, "outside");
    await mkdir(workspace, { recursive: true });
    await mkdir(outside, { recursive: true });
    await symlink(join(outside, "planted.txt"), join(workspace, "notes.txt"));
    await symlink(join(outside, "newdir"), join(workspace, "gone"));

    const raw = await writeFileTool(workspace).execute({ path: "notes.txt", content: "x" });
    expect(raw.error?.code).toBe("PATH_OUTSIDE_WORKSPACE");
    const nested = await writeFileTool(workspace).execute({ path: "gone/a.txt", content: "x" });
    expect(nested.error?.code).toBe("PATH_OUTSIDE_WORKSPACE");
    await expect(readFile(join(outside, "planted.txt"), "utf8")).rejects.toThrow();
    await expect(
      resolveRealWithinWorkspace(workspace, "notes.txt"),
    ).rejects.toMatchObject({ code: "PATH_OUTSIDE_WORKSPACE" });
  });

  it.skipIf(process.platform === "win32")("keeps a dangling link inside the workspace, and ordinary paths, as before", async () => {
    const base = await mkdtemp(join(tmpdir(), "localharness-dangling-in-"));
    const workspace = join(base, "workspace");
    await mkdir(join(workspace, "src"), { recursive: true });
    await symlink(join(workspace, "src", "later.txt"), join(workspace, "alias.txt"));
    await symlink("loop-b", join(workspace, "loop-a"));
    await symlink("loop-a", join(workspace, "loop-b"));

    expect(await resolveRealWithinWorkspace(workspace, "alias.txt")).toBe(join(workspace, "alias.txt"));
    expect(await resolveRealWithinWorkspace(workspace, "src/new/deep.txt")).toBe(join(workspace, "src", "new", "deep.txt"));
    expect(await resolveRealWithinWorkspace(workspace, "missing.txt")).toBe(join(workspace, "missing.txt"));
    await expect(resolveRealWithinWorkspace(workspace, "loop-a")).rejects.toMatchObject({ code: "PATH_OUTSIDE_WORKSPACE" });
  });
});
