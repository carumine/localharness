import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { gitBlameTool, gitDiffTool, gitLogTool, gitStatusTool } from "../src/git/tools.js";

// These are integration tests: every case creates a real repository and
// launches several Git processes. A cold Windows runner cannot promise the
// generic five-second unit-test budget, especially while workspaces run in
// parallel. The behavioral assertions remain event/output based.
const GIT_INTEGRATION_TIMEOUT_MS = 30_000;
const workspaces = new Set<string>();

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "pipe" });
}

/** A real repo with one commit and one uncommitted modification. */
async function repoFixture(): Promise<string> {
  const workspace = await mkdtemp(join(tmpdir(), "localharness-git-"));
  workspaces.add(workspace);
  git(workspace, "init", "--initial-branch=main");
  git(workspace, "config", "user.email", "test@localharness.invalid");
  git(workspace, "config", "user.name", "LocalHarness Test");
  git(workspace, "config", "commit.gpgsign", "false");
  await writeFile(join(workspace, "app.ts"), "export const version = 1;\n", "utf8");
  git(workspace, "add", ".");
  git(workspace, "commit", "-m", "feat: initial version");
  await writeFile(join(workspace, "app.ts"), "export const version = 2;\n", "utf8");
  return workspace;
}

afterEach(async () => {
  await Promise.all(
    [...workspaces].map((workspace) => rm(workspace, { recursive: true, force: true })),
  );
  workspaces.clear();
});

describe("git tools", () => {
  it("reports branch and modified entries in git_status and verifies", async () => {
    const workspace = await repoFixture();
    const tool = gitStatusTool(workspace);
    const raw = await tool.execute({});
    expect(raw.error).toBeUndefined();
    const result = JSON.parse(raw.observations[0]!.message);
    expect(result.branch).toBe("main");
    expect(result.clean).toBe(false);
    expect(result.entries).toEqual([{ status: " M", path: "app.ts" }]);
    expect((await tool.verify!({}, raw)).status).toBe("success");
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("shows the working-tree diff and scopes by path", async () => {
    const workspace = await repoFixture();
    const raw = await gitDiffTool(workspace).execute({ path: "app.ts" });
    expect(raw.error).toBeUndefined();
    const diff = raw.observations[0]!.message;
    expect(diff).toContain("-export const version = 1;");
    expect(diff).toContain("+export const version = 2;");
    const other = await gitDiffTool(workspace).execute({ path: "missing.ts" });
    expect(other.observations[0]!.message).toBe("(no differences)");
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("diffs the staged index only when staged=true", async () => {
    const workspace = await repoFixture();
    const unstaged = await gitDiffTool(workspace).execute({ staged: true });
    expect(unstaged.observations[0]!.message).toBe("(no differences)");
    git(workspace, "add", "app.ts");
    const staged = await gitDiffTool(workspace).execute({ staged: true });
    expect(staged.observations[0]!.message).toContain("+export const version = 2;");
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("lists commits with hash, author, ISO date and subject", async () => {
    const workspace = await repoFixture();
    const raw = await gitLogTool(workspace).execute({ max_count: 5 });
    expect(raw.error).toBeUndefined();
    const result = JSON.parse(raw.observations[0]!.message);
    expect(result.count).toBe(1);
    expect(result.commits[0]).toMatchObject({
      author: "LocalHarness Test",
      subject: "feat: initial version",
    });
    expect(result.commits[0].hash).toMatch(/^[0-9a-f]{40}$/);
    expect(result.commits[0].date).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("rejects refs and paths that could smuggle git options", async () => {
    const workspace = await repoFixture();
    const optionRef = await gitDiffTool(workspace).execute({ ref: "--output=/tmp/x" });
    expect(optionRef.error?.code).toBe("INVALID_ARGS");
    const optionPath = await gitLogTool(workspace).execute({ path: "--all" });
    expect(optionPath.error?.code).toBe("INVALID_ARGS");
    const escapedPath = await gitDiffTool(workspace).execute({ path: "../outside" });
    expect(escapedPath.error?.code).toBe("PATH_OUTSIDE_WORKSPACE");
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("groups blame lines into per-commit ranges with subjects", async () => {
    const workspace = await repoFixture();
    // Second commit changes only line 1: blame must show two distinct ranges.
    await writeFile(
      join(workspace, "multi.ts"),
      "const a = 1;\nconst b = 2;\nconst c = 3;\n",
      "utf8",
    );
    git(workspace, "add", "multi.ts");
    git(workspace, "commit", "-m", "feat: add multi");
    await writeFile(
      join(workspace, "multi.ts"),
      "const a = 99;\nconst b = 2;\nconst c = 3;\n",
      "utf8",
    );
    git(workspace, "add", "multi.ts");
    git(workspace, "commit", "-m", "fix: bump a");
    const tool = gitBlameTool(workspace);
    const raw = await tool.execute({ path: "multi.ts" });
    expect(raw.error).toBeUndefined();
    const result = JSON.parse(raw.observations[0]!.message);
    expect(result.ranges).toHaveLength(2);
    expect(result.ranges[0]).toMatchObject({
      startLine: 1,
      endLine: 1,
      summary: "fix: bump a",
      author: "LocalHarness Test",
    });
    expect(result.ranges[1]).toMatchObject({
      startLine: 2,
      endLine: 3,
      summary: "feat: add multi",
    });
    expect(result.ranges[0].hash).toMatch(/^[0-9a-f]{12}$/);
    expect((await tool.verify!({ path: "multi.ts" }, raw)).status).toBe("success");
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("blames a line range and rejects option-shaped paths", async () => {
    const workspace = await repoFixture();
    git(workspace, "add", "app.ts");
    git(workspace, "commit", "-m", "chore: sync");
    const scoped = await gitBlameTool(workspace).execute({
      path: "app.ts",
      start_line: 1,
      end_line: 1,
    });
    expect(scoped.error).toBeUndefined();
    const result = JSON.parse(scoped.observations[0]!.message);
    expect(result.ranges).toHaveLength(1);
    const optionPath = await gitBlameTool(workspace).execute({ path: "--all" });
    expect(optionPath.error?.code).toBe("INVALID_ARGS");
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("fails cleanly outside a repository, including verify", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "localharness-nogit-"));
    workspaces.add(workspace);
    const tool = gitStatusTool(workspace);
    const raw = await tool.execute({});
    expect(raw.error?.code).toBe("GIT_NO_REPOSITORY");
    expect((await tool.verify!({}, raw)).status).toBe("failure");
  }, GIT_INTEGRATION_TIMEOUT_MS);
});

// A run opened on c:\Workspace, a folder whose projects are each
// their own repository. git_status answered GIT_NO_REPOSITORY and that was
// that.
describe("git tools in a workspace that holds several repositories", () => {
  /** A plain folder with two checkouts in it, one of them a level deeper. */
  async function folderOfRepositories(): Promise<string> {
    const workspace = await mkdtemp(join(tmpdir(), "localharness-multigit-"));
    workspaces.add(workspace);
    for (const [name, file] of [
      ["web-frontend", "main.ts"],
      [join("libs", "shared-ui"), "index.ts"],
    ] as const) {
      const root = join(workspace, name);
      await mkdir(root, { recursive: true });
      git(root, "init", "--initial-branch=main");
      git(root, "config", "user.email", "test@localharness.invalid");
      git(root, "config", "user.name", "LocalHarness Test");
      git(root, "config", "commit.gpgsign", "false");
      await writeFile(join(root, file), "export const version = 1;\n", "utf8");
      git(root, "add", ".");
      git(root, "commit", "-m", `feat: ${file}`);
    }
    await writeFile(join(workspace, "web-frontend", "main.ts"), "export const version = 2;\n", "utf8");
    await writeFile(join(workspace, "notes.txt"), "outside every repository\n", "utf8");
    return workspace;
  }

  it("reports the status of each one, with workspace-relative paths", async () => {
    const workspace = await folderOfRepositories();
    const tool = gitStatusTool(workspace);
    const raw = await tool.execute({});

    expect(raw.error).toBeUndefined();
    const result = JSON.parse(raw.observations.at(-1)!.message);
    expect(result.repositories).toEqual([
      expect.objectContaining({ repository: "libs/shared-ui", branch: "main", clean: true, entries: [] }),
      expect.objectContaining({
        repository: "web-frontend",
        branch: "main",
        clean: false,
        entries: [{ status: " M", path: "web-frontend/main.ts" }],
      }),
    ]);
    expect((await tool.verify!({}, raw)).status).toBe("success");
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("bounds the entries of each repository and keeps the full count", async () => {
    const workspace = await folderOfRepositories();
    for (let i = 0; i < 30; i++) {
      await writeFile(join(workspace, "web-frontend", `new-${i}.ts`), "export {};\n", "utf8");
    }
    const raw = await gitStatusTool(workspace).execute({});
    expect(raw.error).toBeUndefined();
    const busy = JSON.parse(raw.observations.at(-1)!.message).repositories
      .find((r: { repository: string }) => r.repository === "web-frontend");
    expect(busy.entries).toHaveLength(25);
    expect(busy.changed).toBe(31);
    expect(busy.truncated).toBe(true);
    expect(raw.observations[0]!.message).toContain("at most 25 entries");
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("answers a path-scoped question in the repository that owns the path", async () => {
    const workspace = await folderOfRepositories();

    const diff = await gitDiffTool(workspace).execute({ path: "web-frontend/main.ts" });
    expect(diff.error).toBeUndefined();
    expect(diff.observations[0]!.message).toContain("+export const version = 2;");
    expect((await gitDiffTool(workspace).verify!({}, diff)).status).toBe("success");

    const log = await gitLogTool(workspace).execute({ path: "libs/shared-ui" });
    expect(JSON.parse(log.observations[0]!.message).commits[0].subject).toBe("feat: index.ts");

    const blame = await gitBlameTool(workspace).execute({ path: "libs/shared-ui/index.ts" });
    expect(blame.error).toBeUndefined();
    // The path stays the one the model gave, not the repository's own.
    expect(JSON.parse(blame.observations[0]!.message).file).toBe("libs/shared-ui/index.ts");
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("asks for a path instead of guessing which repository was meant", async () => {
    const workspace = await folderOfRepositories();

    const unscoped = await gitLogTool(workspace).execute({});
    expect(unscoped.error?.code).toBe("GIT_AMBIGUOUS_REPOSITORY");
    expect(unscoped.error?.message).toContain("libs/shared-ui, web-frontend");
    expect(unscoped.error?.message).toContain('Pass "path"');

    const outside = await gitDiffTool(workspace).execute({ path: "notes.txt" });
    expect(outside.error?.code).toBe("GIT_AMBIGUOUS_REPOSITORY");
    expect(outside.error?.message).toContain("is in none of the repositories");
  }, GIT_INTEGRATION_TIMEOUT_MS);
});
