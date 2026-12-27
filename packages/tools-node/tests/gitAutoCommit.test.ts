import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PathChange, ToolAdapter } from "@localharness/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { editFileTool, writeFileTool } from "../src/editing/fileEdits.js";
import {
  AUTO_COMMIT_BRANCH,
  autoCommitAppliesTo,
  commitVerifiedMutation,
  undoLastVerifiedMutation,
  withVerifiedMutationCommit,
} from "../src/git/autoCommit.js";

// Integration tests: every case creates a real repository and launches
// several Git processes, so the budget follows gitTools.test.ts.
const GIT_INTEGRATION_TIMEOUT_MS = 30_000;
const workspaces = new Set<string>();

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, stdio: "pipe", encoding: "utf8" }).trim();
}

/** A real repo with one commit; app.ts is the file the mutations touch. */
async function repoFixture(): Promise<string> {
  const workspace = await mkdtemp(join(tmpdir(), "localharness-autocommit-"));
  workspaces.add(workspace);
  git(workspace, "init", "--initial-branch=main");
  git(workspace, "config", "user.email", "test@localharness.invalid");
  git(workspace, "config", "user.name", "LocalHarness Test");
  git(workspace, "config", "commit.gpgsign", "false");
  await writeFile(join(workspace, "app.ts"), "export const version = 1;\n", "utf8");
  await writeFile(join(workspace, "util.ts"), "export const util = 1;\n", "utf8");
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

const change = (path: string, operation: PathChange["operation"]): PathChange => ({
  path,
  expectedKind: "file",
  operation,
});

describe("commitVerifiedMutation", () => {
  it(
    "commits the verified change on the dedicated branch, leaving the user's branch, index and HEAD untouched",
    async () => {
      const workspace = await repoFixture();
      const headBefore = git(workspace, "rev-parse", "HEAD");
      // The user has staged work of their own; it must survive verbatim.
      await writeFile(join(workspace, "util.ts"), "export const util = 2;\n", "utf8");
      git(workspace, "add", "util.ts");
      // The verified mutation: app.ts now carries new content on disk.
      await writeFile(join(workspace, "app.ts"), "export const version = 2;\n", "utf8");

      const outcome = await commitVerifiedMutation(
        workspace,
        [change("app.ts", "update")],
        "edit_file",
      );

      expect(outcome).toMatchObject({ committed: true, branch: AUTO_COMMIT_BRANCH });
      if (!outcome.committed) return;
      // The user's world did not move: same HEAD, same branch, same index.
      expect(git(workspace, "rev-parse", "HEAD")).toBe(headBefore);
      expect(git(workspace, "symbolic-ref", "--short", "HEAD")).toBe("main");
      expect(git(workspace, "diff", "--cached", "--name-only")).toBe("util.ts");
      // The dedicated branch carries exactly the verified content.
      const blob = git(workspace, "ls-tree", AUTO_COMMIT_BRANCH, "--", "app.ts")
        .split(/\s+/)[2];
      expect(blob).toBe(git(workspace, "hash-object", "app.ts"));
      // ...and not the user's staged util.ts change, which is not ours to commit.
      const utilBlob = git(workspace, "ls-tree", AUTO_COMMIT_BRANCH, "--", "util.ts")
        .split(/\s+/)[2];
      expect(utilBlob).not.toBe(git(workspace, "hash-object", "util.ts"));
      expect(git(workspace, "log", "-1", "--format=%s", AUTO_COMMIT_BRANCH)).toContain(
        "verified edit_file mutation",
      );
    },
    GIT_INTEGRATION_TIMEOUT_MS,
  );

  it(
    "chains the second mutation on the first, growing from the user's HEAD",
    async () => {
      const workspace = await repoFixture();
      const headBefore = git(workspace, "rev-parse", "HEAD");
      await writeFile(join(workspace, "app.ts"), "export const version = 2;\n", "utf8");
      const first = await commitVerifiedMutation(
        workspace,
        [change("app.ts", "update")],
        "edit_file",
      );
      await writeFile(join(workspace, "app.ts"), "export const version = 3;\n", "utf8");
      const second = await commitVerifiedMutation(
        workspace,
        [change("app.ts", "update")],
        "edit_file",
      );

      expect(first.committed && second.committed).toBe(true);
      // First commit starts from the user's HEAD; second parents the first.
      expect(git(workspace, "rev-parse", `${AUTO_COMMIT_BRANCH}~2`)).toBe(headBefore);
      if (first.committed) {
        expect(git(workspace, "rev-parse", `${AUTO_COMMIT_BRANCH}~1`)).toBe(first.commit);
      }
    },
    GIT_INTEGRATION_TIMEOUT_MS,
  );

  it(
    "removes a deleted path from the branch tree",
    async () => {
      const workspace = await repoFixture();
      await unlink(join(workspace, "util.ts"));
      const outcome = await commitVerifiedMutation(
        workspace,
        [change("util.ts", "delete")],
        "edit_file",
      );
      expect(outcome.committed).toBe(true);
      expect(git(workspace, "ls-tree", AUTO_COMMIT_BRANCH, "--", "util.ts")).toBe("");
      // The rest of the tree is inherited, not dropped.
      expect(git(workspace, "ls-tree", AUTO_COMMIT_BRANCH, "--", "app.ts")).not.toBe("");
    },
    GIT_INTEGRATION_TIMEOUT_MS,
  );

  it(
    "publishes a root commit when the repository has no commits yet",
    async () => {
      const workspace = await mkdtemp(join(tmpdir(), "localharness-autocommit-"));
      workspaces.add(workspace);
      git(workspace, "init", "--initial-branch=main");
      git(workspace, "config", "commit.gpgsign", "false");
      await writeFile(join(workspace, "app.ts"), "export const version = 1;\n", "utf8");
      const outcome = await commitVerifiedMutation(
        workspace,
        [change("app.ts", "create")],
        "edit_file",
      );
      expect(outcome.committed).toBe(true);
      expect(git(workspace, "rev-parse", AUTO_COMMIT_BRANCH)).toBe(
        outcome.committed ? outcome.commit : "",
      );
    },
    GIT_INTEGRATION_TIMEOUT_MS,
  );

  it("skips outside a git work tree instead of failing", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "localharness-autocommit-"));
    workspaces.add(workspace);
    await writeFile(join(workspace, "app.ts"), "x\n", "utf8");
    const outcome = await commitVerifiedMutation(
      workspace,
      [change("app.ts", "update")],
      "edit_file",
    );
    expect(outcome).toMatchObject({ committed: false, kind: "skipped" });
    expect(!outcome.committed && outcome.reason).toContain("git work tree");
  }, GIT_INTEGRATION_TIMEOUT_MS);

  it("skips a mutation that declares no changed paths", async () => {
    const workspace = await repoFixture();
    const outcome = await commitVerifiedMutation(workspace, [], "edit_file");
    expect(outcome).toMatchObject({ committed: false, kind: "skipped" });
  }, GIT_INTEGRATION_TIMEOUT_MS);
});

describe("autoCommitAppliesTo", () => {
  it("covers only the mutations whose paths are declared and hash-verified", () => {
    expect(autoCommitAppliesTo("edit_file")).toBe(true);
    expect(autoCommitAppliesTo("rename_symbol")).toBe(true);
    // Shell effects cannot be attributed to paths: committing them would
    // certify content the host never inspected.
    expect(autoCommitAppliesTo("run_command")).toBe(false);
    expect(autoCommitAppliesTo("read_file")).toBe(false);
  });
});

describe("undoLastVerifiedMutation", () => {
  it(
    "restores the previous bytes and moves the host branch back one commit",
    async () => {
      const workspace = await repoFixture();
      const originalHead = git(workspace, "rev-parse", "HEAD");
      await writeFile(join(workspace, "app.ts"), "export const version = 2;\n", "utf8");
      const committed = await commitVerifiedMutation(
        workspace,
        [change("app.ts", "update")],
        "edit_file",
      );

      const undone = await undoLastVerifiedMutation(workspace);

      expect(undone).toMatchObject({ status: "restored", paths: ["app.ts"] });
      expect(await readFile(join(workspace, "app.ts"), "utf8")).toBe(
        "export const version = 1;\n",
      );
      expect(git(workspace, "rev-parse", AUTO_COMMIT_BRANCH)).toBe(originalHead);
      expect(await undoLastVerifiedMutation(workspace)).toMatchObject({ status: "empty" });
      expect(committed.committed).toBe(true);
    },
    GIT_INTEGRATION_TIMEOUT_MS,
  );

  it(
    "refuses to overwrite a file changed after the verified mutation",
    async () => {
      const workspace = await repoFixture();
      await writeFile(join(workspace, "app.ts"), "export const version = 2;\n", "utf8");
      const committed = await commitVerifiedMutation(
        workspace,
        [change("app.ts", "update")],
        "edit_file",
      );
      await writeFile(join(workspace, "app.ts"), "user edit\n", "utf8");

      const undone = await undoLastVerifiedMutation(workspace);

      expect(undone).toMatchObject({ status: "conflict" });
      expect(await readFile(join(workspace, "app.ts"), "utf8")).toBe("user edit\n");
      expect(git(workspace, "rev-parse", AUTO_COMMIT_BRANCH)).toBe(
        committed.committed ? committed.commit : "",
      );
    },
    GIT_INTEGRATION_TIMEOUT_MS,
  );

  it(
    "removes a file that was created by the last host mutation",
    async () => {
      const workspace = await repoFixture();
      await writeFile(join(workspace, "created.ts"), "created\n", "utf8");
      await commitVerifiedMutation(
        workspace,
        [change("created.ts", "create")],
        "edit_file",
      );

      expect(await undoLastVerifiedMutation(workspace)).toMatchObject({ status: "restored" });
      await expect(stat(join(workspace, "created.ts"))).rejects.toThrow();
    },
    GIT_INTEGRATION_TIMEOUT_MS,
  );

  it(
    "restores paths relative to a workspace opened below the Git root",
    async () => {
      const repository = await repoFixture();
      const workspace = join(repository, "packages", "demo");
      await mkdir(workspace, { recursive: true });
      await writeFile(join(workspace, "app.ts"), "nested version 1\n", "utf8");
      git(repository, "add", ".");
      git(repository, "commit", "-m", "feat: nested workspace");
      await writeFile(join(workspace, "app.ts"), "nested version 2\n", "utf8");
      await commitVerifiedMutation(workspace, [change("app.ts", "update")], "edit_file");

      expect(await undoLastVerifiedMutation(workspace)).toMatchObject({
        status: "restored",
        paths: ["app.ts"],
      });
      expect(await readFile(join(workspace, "app.ts"), "utf8")).toBe("nested version 1\n");
    },
    GIT_INTEGRATION_TIMEOUT_MS,
  );
});

describe("withVerifiedMutationCommit", () => {
  async function verifyMutation(tool: ToolAdapter, args: Record<string, unknown>) {
    const raw = await tool.execute(args);
    expect(raw.error).toBeUndefined();
    return tool.verify!(args, raw);
  }

  it(
    "reports the host commit in the verification details after a real edit_file",
    async () => {
      const workspace = await repoFixture();
      const tool = withVerifiedMutationCommit(editFileTool(workspace), workspace);
      const raw = await tool.execute({
        path: "app.ts",
        old_string: "export const version = 1;",
        new_string: "export const version = 2;",
      });
      expect(raw.error).toBeUndefined();
      const verification = await tool.verify!({ path: "app.ts" }, raw);
      expect(verification.status).toBe("success");
      expect(verification.details).toContain("host commit");
      expect(verification.details).toContain(AUTO_COMMIT_BRANCH);
      expect(git(workspace, "rev-parse", "--verify", AUTO_COMMIT_BRANCH)).toHaveLength(40);
    },
    GIT_INTEGRATION_TIMEOUT_MS,
  );

  it(
    "keeps the verification successful and says so when there is no repository",
    async () => {
      const workspace = await mkdtemp(join(tmpdir(), "localharness-autocommit-"));
      workspaces.add(workspace);
      await writeFile(join(workspace, "app.ts"), "export const version = 1;\n", "utf8");
      const tool = withVerifiedMutationCommit(editFileTool(workspace), workspace);
      const raw = await tool.execute({
        path: "app.ts",
        old_string: "export const version = 1;",
        new_string: "export const version = 2;",
      });
      expect(raw.error).toBeUndefined();
      const verification = await tool.verify!({ path: "app.ts" }, raw);
      // The mutation stays verified; only the bookkeeping is reported absent.
      expect(verification.status).toBe("success");
      expect(verification.details).toContain("no host commit");
    },
    GIT_INTEGRATION_TIMEOUT_MS,
  );

  it(
    "shares a repeated skip notice across tools and isolates sessions",
    async () => {
      const workspace = await mkdtemp(join(tmpdir(), "localharness-autocommit-"));
      workspaces.add(workspace);
      for (const name of ["app.ts", "util.ts", "other.ts"]) {
        await writeFile(join(workspace, name), "before\n", "utf8");
      }
      const shared = new Map<string, string>();
      const otherSession = new Map<string, string>();
      const edit = withVerifiedMutationCommit(editFileTool(workspace), workspace, shared);
      const write = withVerifiedMutationCommit(writeFileTool(workspace), workspace, shared);
      const separate = withVerifiedMutationCommit(editFileTool(workspace), workspace, otherSession);

      const first = await verifyMutation(edit, {
        path: "app.ts",
        old_string: "before",
        new_string: "after",
      });
      expect(first.details).toContain("no host commit: workspace is not inside a git work tree");
      expect(first.details).toContain("later changes with the same reason");

      const second = await verifyMutation(write, { path: "util.ts", content: "after\n" });
      expect(second.details).not.toContain("no host commit");
      expect(second.details).not.toContain("host commit FAILED");

      const third = await verifyMutation(separate, {
        path: "other.ts",
        old_string: "before",
        new_string: "after",
      });
      expect(third.details).toContain("no host commit: workspace is not inside a git work tree");
    },
    GIT_INTEGRATION_TIMEOUT_MS,
  );

  it(
    "reports a different skip reason instead of suppressing it",
    async () => {
      const workspace = await mkdtemp(join(tmpdir(), "localharness-autocommit-"));
      workspaces.add(workspace);
      await writeFile(join(workspace, "app.ts"), "before\n", "utf8");
      const memory = new Map<string, string>();
      const write = withVerifiedMutationCommit(writeFileTool(workspace), workspace, memory);
      const edit = withVerifiedMutationCommit(editFileTool(workspace), workspace, memory);

      const noop = await verifyMutation(write, { path: "app.ts", content: "before\n" });
      expect(noop.details).toContain("no host commit: the mutation declares no changed paths");

      const changed = await verifyMutation(edit, {
        path: "app.ts",
        old_string: "before",
        new_string: "after",
      });
      expect(changed.details).toContain("no host commit: workspace is not inside a git work tree");
    },
    GIT_INTEGRATION_TIMEOUT_MS,
  );

  it(
    "reports a failure again after a successful commit",
    async () => {
      const workspace = await repoFixture();
      const obstruction = join(workspace, ".git", "refs", "heads", "localharness");
      await writeFile(obstruction, "not a directory\n", "utf8");
      const memory = new Map<string, string>();
      const edit = withVerifiedMutationCommit(editFileTool(workspace), workspace, memory);
      const write = withVerifiedMutationCommit(writeFileTool(workspace), workspace, memory);

      const first = await verifyMutation(edit, {
        path: "app.ts",
        old_string: "export const version = 1;",
        new_string: "export const version = 2;",
      });
      expect(first.details).toContain("host commit FAILED:");
      expect(first.details).toContain("later changes with the same reason");

      const second = await verifyMutation(write, {
        path: "app.ts",
        content: "export const version = 3;\n",
      });
      expect(second.details).not.toContain("host commit FAILED:");
      expect(second.details).not.toContain("no host commit:");

      await unlink(obstruction);
      const committed = await verifyMutation(edit, {
        path: "app.ts",
        old_string: "export const version = 3;",
        new_string: "export const version = 4;",
      });
      expect(committed.details).toContain("host commit ");
      expect(committed.details).toContain("undo: /undo");
      expect(committed.details).not.toContain("host commit FAILED:");

      git(workspace, "update-ref", "-d", `refs/heads/${AUTO_COMMIT_BRANCH}`);
      await rm(join(workspace, ".git", "refs", "heads", "localharness"), {
        recursive: true,
        force: true,
      });
      await writeFile(obstruction, "not a directory\n", "utf8");
      const failedAgain = await verifyMutation(edit, {
        path: "app.ts",
        old_string: "export const version = 4;",
        new_string: "export const version = 5;",
      });
      expect(failedAgain.details).toContain("host commit FAILED:");
      expect(failedAgain.details).toContain("later changes with the same reason");
    },
    GIT_INTEGRATION_TIMEOUT_MS,
  );
});
