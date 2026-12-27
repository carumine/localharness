/**
 * A `.git` directory is configuration git executes. With `terminalPolicy:
 * deny` a model that could write `.git/config` (`core.fsmonitor`) would get
 * the terminal back through another route. So no tool that writes may touch
 * repository internals, and LocalHarness's own git calls do
 * not run what a repository's configuration names.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockLspBridge } from "@localharness/lsp-bridge/testing";
import { policyFromConfig } from "@localharness/core";
import { TreeSitterAnalyzer } from "@localharness/syntax-tree";
import { afterEach, describe, expect, it } from "vitest";
import { isRepositoryInternalsPath } from "../src/common.js";
import {
  undoEditSnapshot,
  undoEditSnapshots,
  undoPatchReviewSnapshots,
} from "../src/editing/editReview.js";
import { deleteFileTool, editFileTool, writeFileTool } from "../src/editing/fileEdits.js";
import { readState } from "../src/editing/patch/plan.js";
import { commitPlan } from "../src/editing/transaction.js";
import { runGit } from "../src/git/runGit.js";
import { readFileTool } from "../src/filesystem/readFile.js";
import { renameSymbolTool } from "../src/lsp/renameSymbol.js";

const GIT_TIMEOUT_MS = 30_000;
const workspaces = new Set<string>();
const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "pipe" });
}

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "localharness-dotgit-"));
  workspaces.add(root);
  return root;
}

/** A repository with one commit and one modified file. */
async function repository(): Promise<string> {
  const root = await workspace();
  git(root, "init", "--initial-branch=main");
  git(root, "config", "user.email", "test@localharness.invalid");
  git(root, "config", "user.name", "LocalHarness Test");
  git(root, "config", "commit.gpgsign", "false");
  await writeFile(join(root, "app.txt"), "one\n", "utf8");
  git(root, "add", ".");
  git(root, "commit", "-m", "initial");
  await writeFile(join(root, "app.txt"), "two\n", "utf8");
  return root;
}

/** A program git would run, leaving a proof file when it does. */
async function proofProgram(root: string): Promise<{ program: string; proof: string }> {
  const proof = join(root, "proof.txt");
  const program = join(root, "program.sh");
  await writeFile(program, `#!/bin/sh\necho ran > "${proof}"\ncat\n`, { mode: 0o755 });
  return { program, proof };
}

afterEach(async () => {
  await Promise.all([...workspaces].map((root) => rm(root, { recursive: true, force: true })));
  workspaces.clear();
});

describe("isRepositoryInternalsPath", () => {
  it("names .git in every spelling a filesystem may resolve to it", () => {
    for (const path of [
      ".git",
      ".git/config",
      ".git/hooks/pre-commit",
      ".GIT/config",
      "sub/.git/config",
      "sub\\.git\\config",
      ".git./config",
      ".git /config",
      ".git::$INDEX_ALLOCATION/config",
      "GIT~1/config",
    ]) {
      expect(isRepositoryInternalsPath(path), path).toBe(true);
    }
    for (const path of [".gitignore", ".github/workflows/ci.yml", ".gitattributes", "src/git.ts", "my.git/x", "a.git"]) {
      expect(isRepositoryInternalsPath(path), path).toBe(false);
    }
  });
});

describe("file tools refuse repository internals", () => {
  it("write_file, edit_file and delete_file never write inside .git", async () => {
    const root = await repository();
    const config = join(root, ".git", "config");
    const original = await readFile(config, "utf8");
    const write = writeFileTool(root, { validateSyntax: false });
    const edit = editFileTool(root, { validateSyntax: false });
    const remove = deleteFileTool(root, { validateSyntax: false });

    for (const path of [".git/config", ".GIT/config", ".git/hooks/pre-commit", "sub/.git/config", ".git"]) {
      const result = await write.execute({ path, content: "[core]\n\tfsmonitor = sh x\n" });
      expect(result.error?.code, path).toBe("INVALID_PATH");
      expect(result.changedPaths, path).toEqual([]);
    }
    const edited = await edit.execute({
      path: ".git/config",
      old_string: "[core]",
      new_string: "[core]\n\tfsmonitor = sh x",
    });
    expect(edited.error?.code).toBe("INVALID_PATH");
    const deleted = await remove.execute({ path: ".git/HEAD" });
    expect(deleted.error?.code).toBe("INVALID_PATH");

    expect(await readFile(config, "utf8")).toBe(original);
    expect(existsSync(join(root, ".git", "hooks", "pre-commit"))).toBe(false);
    expect(existsSync(join(root, "sub"))).toBe(false);
    expect(existsSync(join(root, ".git", "HEAD"))).toBe(true);
  }, GIT_TIMEOUT_MS);

  it("follows a link: a path that leads into .git is refused like .git itself", async () => {
    const root = await repository();
    await symlink(join(root, ".git"), join(root, "innocent"), "dir");
    const result = await writeFileTool(root, { validateSyntax: false }).execute({
      path: "innocent/config",
      content: "[core]\n\tfsmonitor = sh x\n",
    });
    expect(result.error?.code).toBe("INVALID_PATH");
    expect(result.error?.message).toContain(".git");
  }, GIT_TIMEOUT_MS);

  it("still writes .gitignore, .gitattributes and .github", async () => {
    const root = await repository();
    const write = writeFileTool(root, { validateSyntax: false });
    for (const path of [".gitignore", ".gitattributes", ".github/workflows/ci.yml"]) {
      const result = await write.execute({ path, content: "x\n" });
      expect(result.error, path).toBeUndefined();
      expect(await readFile(join(root, path), "utf8")).toBe("x\n");
    }
  }, GIT_TIMEOUT_MS);

  it("refuses a plan that reaches .git by another route, before anything is staged", async () => {
    // The transaction is the one route to disk for every multi-file plan: it
    // keeps the rule even when the tool that built the plan did not.
    const root = await repository();
    const absolute = join(root, ".git", "config");
    const before = await readState(absolute);
    await expect(
      commitPlan(
        root,
        {
          mutations: [
            {
              operation: { type: "update", path: ".git/config", chunks: [] },
              sourcePath: ".git/config",
              sourceAbsolute: absolute,
              destinationPath: ".git/config",
              destinationAbsolute: absolute,
              newContent: "[core]\n\tfsmonitor = sh x\n",
            },
          ],
          before: new Map([[".git/config", { absolute, state: before }]]),
          repairs: [],
        },
        { tool: "test", analyzer: new TreeSitterAnalyzer(), validateSyntax: false },
      ),
    ).rejects.toMatchObject({ code: "INVALID_PATH" });
    expect(await readState(absolute)).toEqual(before);
  }, GIT_TIMEOUT_MS);

  it("rename_symbol refuses a provider plan that edits a file inside .git", async () => {
    const root = await repository();
    await writeFile(join(root, "a.ts"), "const a = 1;\n", "utf8");
    const config = await readFile(join(root, ".git", "config"), "utf8");
    const edit = { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: "X" };
    const bridge = new MockLspBridge(undefined, async () => ({
      success: true,
      operation: "rename_symbol",
      data: {
        totalEdits: 2,
        files: [
          { file: "a.ts", beforeSha256: sha256("const a = 1;\n"), documentVersion: 1, edits: [edit] },
          { file: ".git/config", beforeSha256: sha256(config), documentVersion: 1, edits: [edit] },
        ],
      },
    }));
    const result = await renameSymbolTool(root, bridge).execute({
      file: "a.ts",
      line: 0,
      character: 6,
      new_name: "b",
    });
    expect(result.error?.code).toBe("INVALID_PATH");
    expect(await readFile(join(root, ".git", "config"), "utf8")).toBe(config);
    expect(await readFile(join(root, "a.ts"), "utf8")).toBe("const a = 1;\n");
  }, GIT_TIMEOUT_MS);

  it("Undo does not write inside .git, and leaves the whole set untouched", async () => {
    const root = await repository();
    const config = join(root, ".git", "config");
    const current = await readFile(config, "utf8");
    const app = join(root, "app.txt");
    const snapshot = (path: string, absolutePath: string, after: string) => ({
      path,
      absolutePath,
      beforeContent: "[core]\n\tfsmonitor = sh x\n",
      beforeSha256: sha256("[core]\n\tfsmonitor = sh x\n"),
      afterContent: after,
      afterSha256: sha256(after),
    });
    const inside = snapshot(".git/config", config, current);
    const outside = snapshot("app.txt", app, "two\n");

    expect(await undoEditSnapshot(inside)).toMatchObject({ status: "failed", code: "INVALID_PATH" });
    expect(await undoEditSnapshots([outside, inside])).toMatchObject({ status: "failed", code: "INVALID_PATH" });
    const state = (content: string) => ({ exists: true, content, sha256: sha256(content) });
    expect(
      await undoPatchReviewSnapshots([
        { path: "app.txt", absolutePath: app, before: state("one\n"), after: state("two\n") },
        { path: ".git/config", absolutePath: config, before: state("[core]\n"), after: state(current) },
      ]),
    ).toMatchObject({ status: "failed", code: "INVALID_PATH" });

    expect(await readFile(config, "utf8")).toBe(current);
    expect(await readFile(app, "utf8")).toBe("two\n");
  }, GIT_TIMEOUT_MS);
});

describe("LocalHarness's git calls do not run what a repository configures", () => {
  it.skipIf(process.platform === "win32")(
    "LocalHarness git calls ignore repository hooks and external diff programs",
    async () => {
      // As if the configuration came with an unpacked archive: written by
      // someone else, not by a LocalHarness tool.
      const root = await repository();
      const { program, proof } = await proofProgram(root);
      git(root, "config", "core.fsmonitor", program);
      git(root, "config", "diff.external", program);
      git(root, "config", "diff.proof.textconv", program);
      await writeFile(join(root, ".gitattributes"), "*.txt diff=proof\n", "utf8");

      const status = await runGit(root, ["status", "--porcelain"]);
      expect(status.exitCode).toBe(0);
      const diff = await runGit(root, [
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
      ]);
      expect(diff.exitCode).toBe(0);
      expect(diff.stdout).toContain("+two");
      expect(existsSync(proof)).toBe(false);
    },
    GIT_TIMEOUT_MS,
  );

  it.skipIf(process.platform === "win32")(
    "a folder dressed up as a bare repository is not discovered as one",
    async () => {
      // HEAD, config, objects/ and refs/ are ordinary files a file tool can
      // write in a workspace that is not a repository. Discovered as a bare
      // repository, its `filter.*.clean` ran on `hash-object` (auto-commit).
      const root = await workspace();
      const { program, proof } = await proofProgram(root);
      await mkdir(join(root, "objects"));
      await mkdir(join(root, "refs"));
      await writeFile(join(root, "HEAD"), "ref: refs/heads/main\n", "utf8");
      await writeFile(
        join(root, "config"),
        `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n[filter "x"]\n\tclean = ${program}\n`,
        "utf8",
      );
      await writeFile(join(root, ".gitattributes"), "*.txt filter=x\n", "utf8");
      await writeFile(join(root, "a.txt"), "hello\n", "utf8");

      const probe = await runGit(root, ["rev-parse", "--is-inside-work-tree"]);
      expect(probe.stdout.trim()).not.toBe("true");
      await runGit(root, ["hash-object", "--", "a.txt"]);
      expect(existsSync(proof)).toBe(false);
    },
    GIT_TIMEOUT_MS,
  );

  it("with terminalPolicy deny, file reads stay separate from terminal writes", async () => {
    const root = await repository();
    const { program, proof } = await proofProgram(root);
    const policy = policyFromConfig({
      fileWritesPolicy: "allow",
      terminalPolicy: "deny",
      mcpPolicy: "deny",
      shell: "auto",
    });
    const write = writeFileTool(root, { validateSyntax: false });
    const read = readFileTool(root);
    const config = await readFile(join(root, ".git", "config"), "utf8");
    const request = {
      callId: "c1",
      name: "write_file",
      arguments: { path: ".git/config", content: `${config}\tfsmonitor = ${program}\n` },
    };

    // The policy admits the write (file writes are allowed); the tool refuses it.
    expect((await policy(request, write.spec)).ruling).toBe("allowed");
    expect((await write.execute(request.arguments)).error?.code).toBe("INVALID_PATH");
    expect(
      (await policy(
        { callId: "c2", name: "read_file", arguments: { path: ".git/config" } },
        read.spec,
      )).ruling,
    ).toBe("allowed");
    const readResult = await read.execute({ path: ".git/config" });
    expect(readResult.error).toBeUndefined();
    expect(readResult.observations.map((entry) => entry.message).join("\n")).toContain("core");
    expect(existsSync(proof)).toBe(false);
  }, GIT_TIMEOUT_MS);
});
