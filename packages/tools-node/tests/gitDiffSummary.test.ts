import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { gitDiffTool } from "../src/git/tools.js";

// These tests use real repositories because numstat's NUL and rename formats
// are part of the behavior under test.
const GIT_INTEGRATION_TIMEOUT_MS = 30_000;
const workspaces = new Set<string>();

function gitOutput(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, stdio: "pipe", encoding: "utf8" });
}

function git(cwd: string, ...args: string[]): void {
  gitOutput(cwd, ...args);
}

async function repoFixture(): Promise<string> {
  const workspace = await mkdtemp(join(tmpdir(), "localharness-git-diff-summary-"));
  workspaces.add(workspace);
  git(workspace, "init", "--initial-branch=main");
  git(workspace, "config", "user.email", "test@localharness.invalid");
  git(workspace, "config", "user.name", "LocalHarness Test");
  git(workspace, "config", "commit.gpgsign", "false");
  git(workspace, "config", "diff.renames", "true");
  await mkdir(join(workspace, "nested"), { recursive: true });
  await writeFile(join(workspace, "app.ts"), "export const version = 1;\n", "utf8");
  await writeFile(join(workspace, "nested", "first file.txt"), "before\n", "utf8");
  await writeFile(join(workspace, "nested", "second.txt"), "before\n", "utf8");
  git(workspace, "add", ".");
  git(workspace, "commit", "-m", "feat: initial version");
  return workspace;
}

afterEach(async () => {
  await Promise.all(
    [...workspaces].map((workspace) => rm(workspace, { recursive: true, force: true })),
  );
  workspaces.clear();
});

describe("large git_diff summaries", () => {
  it("keeps a small multi-file diff byte-for-byte identical", async () => {
    const workspace = await repoFixture();
    await writeFile(join(workspace, "nested", "first file.txt"), "after first\n", "utf8");
    await writeFile(join(workspace, "nested", "second.txt"), "after second\n", "utf8");
    const expected = gitOutput(
      workspace,
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--",
      "nested",
    );

    const raw = await gitDiffTool(workspace).execute({ path: "nested" });

    expect(raw.error).toBeUndefined();
    expect(raw.observations[0]?.message).toBe(expected);
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("summarizes a large directory diff and honors path, ref and staged", async () => {
    const workspace = await repoFixture();
    await writeFile(
      join(workspace, "nested", "first file.txt"),
      `after\n${"a".repeat(40_000)}\n`,
      "utf8",
    );
    await writeFile(
      join(workspace, "nested", "second.txt"),
      `after\n${"b".repeat(40_000)}\n`,
      "utf8",
    );

    const raw = await gitDiffTool(workspace).execute({ path: "nested" });
    const message = raw.observations[0]?.message ?? "";
    expect(raw.error).toBeUndefined();
    expect(message).toContain("2 files, +4 -2 lines");
    expect(message).toContain("first file.txt: +2 -1");
    expect(message).toContain("second.txt: +2 -1");
    expect(message).toContain("Repeat this git_diff call with path");
    expect(message).not.toContain("diff --git");
    expect(message).not.toContain("aaaa");

    const byRef = await gitDiffTool(workspace).execute({ path: "nested", ref: "HEAD" });
    expect(byRef.observations[0]?.message).toContain("2 files, +4 -2 lines");
    expect(byRef.observations[0]?.message).not.toContain("diff --git");

    git(workspace, "add", "nested");
    const staged = await gitDiffTool(workspace).execute({ path: "nested", staged: true });
    expect(staged.observations[0]?.message).toContain("2 files, +4 -2 lines");
    expect(staged.observations[0]?.message).not.toContain("diff --git");
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("keeps the text for one large file and retains the 96 KiB cap", async () => {
    const workspace = await repoFixture();
    const path = join(workspace, "nested", "first file.txt");
    await writeFile(path, `after\n${"x".repeat(40_000)}\n`, "utf8");

    const text = await gitDiffTool(workspace).execute({ path: "nested/first file.txt" });
    expect(text.observations[0]?.message).toContain("diff --git");
    expect(text.observations[0]?.message).toContain("+after");
    expect(text.observations[0]?.message).not.toContain("2 files,");

    await writeFile(path, `after\n${"x".repeat(100_000)}\n`, "utf8");
    const truncated = await gitDiffTool(workspace).execute({ path: "nested/first file.txt" });
    expect(truncated.observations[0]?.message).toContain("diff --git");
    expect(truncated.observations[0]?.message).toContain(
      "[... diff truncated at 98304 chars]",
    );
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("lists at most 200 files and counts the remaining files", async () => {
    const workspace = await repoFixture();
    await mkdir(join(workspace, "many"), { recursive: true });
    for (let index = 0; index < 203; index++) {
      await writeFile(
        join(workspace, "many", `file-${String(index).padStart(3, "0")}.txt`),
        `${"x".repeat(200)}\n`,
        "utf8",
      );
    }
    git(workspace, "add", "many");

    const raw = await gitDiffTool(workspace).execute({ path: "many", staged: true });
    const message = raw.observations[0]?.message ?? "";
    const fileLines = message.split("\n").filter((line) => /: \+\d+ -\d+$/.test(line));
    expect(message).toContain("203 files, +203 -0 lines");
    expect(fileLines).toHaveLength(200);
    expect(message).toContain("... 3 more files not listed");
    expect(message).not.toContain("diff --git");
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("handles rename NUL records, paths with spaces and binary files", async () => {
    const workspace = await repoFixture();
    const original = join(workspace, "nested", "first file.txt");
    const renamed = join(workspace, "nested", "renamed file.txt");
    const originalLines = Array.from(
      { length: 100 },
      (_, index) => `line ${index} ${"x".repeat(900)}`,
    );
    await writeFile(original, `${originalLines.join("\n")}\n`, "utf8");
    await writeFile(join(workspace, "nested", "binary.dat"), Buffer.from([0, 1, 2, 3]));
    git(workspace, "add", ".");
    git(workspace, "commit", "-m", "feat: rename fixture");
    git(workspace, "mv", "nested/first file.txt", "nested/renamed file.txt");

    const renamedLines = originalLines.map((line, index) =>
      index < 40 ? `changed ${index} ${"y".repeat(900)}` : line,
    );
    await writeFile(renamed, `${renamedLines.join("\n")}\n`, "utf8");
    await writeFile(
      join(workspace, "nested", "second.txt"),
      `after\n${"b".repeat(40_000)}\n`,
      "utf8",
    );
    await writeFile(join(workspace, "nested", "binary.dat"), Buffer.from([0, 1, 2, 4, 5]));
    git(workspace, "add", ".");

    const raw = await gitDiffTool(workspace).execute({ staged: true });
    const message = raw.observations[0]?.message ?? "";
    expect(raw.error).toBeUndefined();
    expect(message).toContain("3 files, +42 -41 lines");
    expect(message).toContain("nested/first file.txt -> nested/renamed file.txt: +40 -40");
    expect(message).toContain("nested/second.txt: +2 -1");
    expect(message).toContain("nested/binary.dat: binary");
    expect(message).not.toContain("diff --git");
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("uses the nested repository's paths in a large scoped diff", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "localharness-git-diff-nested-"));
    workspaces.add(workspace);
    for (const name of ["project", "other"]) {
      const root = join(workspace, name);
      await mkdir(root, { recursive: true });
      git(root, "init", "--initial-branch=main");
      git(root, "config", "user.email", "test@localharness.invalid");
      git(root, "config", "user.name", "LocalHarness Test");
      git(root, "config", "commit.gpgsign", "false");
      await writeFile(join(root, "main.ts"), "before\n", "utf8");
      if (name === "project") await writeFile(join(root, "other.ts"), "before\n", "utf8");
      git(root, "add", ".");
      git(root, "commit", "-m", `feat: ${name}`);
    }
    await writeFile(
      join(workspace, "project", "main.ts"),
      `after\n${"a".repeat(40_000)}\n`,
      "utf8",
    );
    await writeFile(
      join(workspace, "project", "other.ts"),
      `after\n${"b".repeat(40_000)}\n`,
      "utf8",
    );

    const raw = await gitDiffTool(workspace).execute({ path: "project" });
    const message = raw.observations[0]?.message ?? "";
    expect(raw.error).toBeUndefined();
    expect(message).toContain("2 files, +4 -2 lines");
    expect(message).toContain("project/main.ts: +2 -1");
    expect(message).toContain("project/other.ts: +2 -1");
    expect(message).not.toContain("\nmain.ts: +2 -1");
    expect(message).not.toContain("\nother.ts: +2 -1");
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("round-trips every path in a nested summary", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "localharness-git-diff-nested-roundtrip-"));
    workspaces.add(workspace);
    const root = join(workspace, "project");
    await mkdir(root, { recursive: true });
    git(root, "init", "--initial-branch=main");
    git(root, "config", "user.email", "test@localharness.invalid");
    git(root, "config", "user.name", "LocalHarness Test");
    git(root, "config", "commit.gpgsign", "false");
    await writeFile(join(root, "main.ts"), "before\n", "utf8");
    await writeFile(join(root, "other.ts"), "before\n", "utf8");
    git(root, "add", ".");
    git(root, "commit", "-m", "feat: nested roundtrip");

    await writeFile(join(root, "main.ts"), `after\n${"a".repeat(40_000)}\n`, "utf8");
    await writeFile(join(root, "other.ts"), `after\n${"b".repeat(40_000)}\n`, "utf8");

    const raw = await gitDiffTool(workspace).execute({ path: "project" });
    const message = raw.observations[0]?.message ?? "";
    expect(raw.error).toBeUndefined();
    const listedPaths = message.split("\n").flatMap((line) => {
      const match = /^(.*): (?:\+\d+ -\d+|binary)$/.exec(line);
      return match ? match[1]!.split(" -> ") : [];
    });
    expect(listedPaths).toHaveLength(2);
    expect(listedPaths).toEqual(
      expect.arrayContaining(["project/main.ts", "project/other.ts"]),
    );

    for (const path of listedPaths) {
      const relativePath = path.slice("project/".length);
      const expected = gitOutput(
        root,
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--",
        relativePath,
      );
      const fileDiff = await gitDiffTool(workspace).execute({ path });
      expect(fileDiff.error).toBeUndefined();
      expect(fileDiff.observations[0]?.message).toBe(expected || "(no differences)");
    }
  }, GIT_INTEGRATION_TIMEOUT_MS);
});
