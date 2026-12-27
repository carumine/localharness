/**
 * Host-side commit of verified mutations — the undo path of the hosts that
 * have no Accept/Undo review (CLI, Web).
 *
 * After a tool's postcondition is verified against the real workspace, the
 * host commits exactly the declared changed paths on a DEDICATED branch. The
 * user's branch, index and working tree are never touched: the commit is
 * assembled in a throwaway index file (GIT_INDEX_FILE) and published with
 * update-ref. The CLI can then restore the parent state through `/undo`
 * without changing the user's branch, index or HEAD.
 *
 * A commit failure can never demote the mutation itself: the change was
 * already verified before the bookkeeping started. Failures and skips are
 * reported in the verification details, where both the human and the model
 * read them, and nowhere else.
 */

import { chmod, mkdir, mkdtemp, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { PathChange, ToolAdapter } from "@localharness/protocol";
import { isRepositoryInternalsPath, resolveWithinWorkspace } from "../common.js";
import { runGit, type GitOutput } from "./runGit.js";

/**
 * The dedicated branch carrying one commit per verified mutation. Chosen, not
 * copied: it names the product and the guarantee, and it can never collide
 * with a user branch because git refuses the `localharness/` namespace only if
 * the user already owns it — in which case the commit honestly fails.
 */
export const AUTO_COMMIT_BRANCH = "localharness/auto";

const AUTO_REF = `refs/heads/${AUTO_COMMIT_BRANCH}`;
/** Identity used only when the machine has no git identity of its own. */
const HOST_IDENT = {
  GIT_AUTHOR_NAME: "LocalHarness",
  GIT_AUTHOR_EMAIL: "localharness@localhost",
  GIT_COMMITTER_NAME: "LocalHarness",
  GIT_COMMITTER_EMAIL: "localharness@localhost",
};

export type AutoCommitOutcome =
  | { committed: true; branch: string; commit: string }
  | { committed: false; kind: "skipped" | "failed"; reason: string };

export type UndoAutoCommitOutcome =
  | { status: "restored"; commit: string; paths: string[] }
  | { status: "empty" | "conflict" | "failed"; reason: string };

interface GitTreeState {
  exists: boolean;
  content: string;
  hash?: string;
  mode?: string;
}

/**
 * Commit one verified mutation. Never throws: any problem becomes a
 * `committed: false` outcome the caller reports, because the mutation this
 * bookkeeping follows was already verified on its own.
 */
export async function commitVerifiedMutation(
  workspaceRoot: string,
  changes: readonly PathChange[],
  toolName: string,
): Promise<AutoCommitOutcome> {
  if (changes.length === 0) {
    return {
      committed: false,
      kind: "skipped",
      reason: "the mutation declares no changed paths",
    };
  }
  try {
    return await attemptCommit(workspaceRoot, changes, toolName);
  } catch (error) {
    return {
      committed: false,
      kind: "failed",
      reason: String(error).split(/\r?\n/, 1)[0] ?? String(error),
    };
  }
}

/**
 * Restore the parent state of the latest host commit and move localharness/auto
 * back by one commit. Every affected path must still match the committed
 * after-state; newer user edits turn the request into a conflict, never an
 * overwrite. Publication of the ref is compare-and-swap, and a failed ref
 * update rolls the files forward to their captured after-state.
 */
export async function undoLastVerifiedMutation(
  workspaceRoot: string,
): Promise<UndoAutoCommitOutcome> {
  try {
    const tipResult = await runGit(workspaceRoot, [
      "rev-parse",
      "--verify",
      "--quiet",
      AUTO_REF,
    ]);
    const tip = tipResult.stdout.trim();
    if (tipResult.exitCode !== 0 || tip === "") {
      return { status: "empty", reason: "no LocalHarness change to undo" };
    }
    const message = await runGit(workspaceRoot, ["show", "-s", "--format=%B", tip]);
    if (
      message.exitCode !== 0 ||
      !message.stdout.trim().startsWith("localharness: verified ") ||
      !message.stdout.includes("Committed by the host after postcondition verification")
    ) {
      return { status: "empty", reason: "no LocalHarness change to undo" };
    }

    const parentResult = await runGit(workspaceRoot, [
      "rev-parse",
      "--verify",
      "--quiet",
      `${tip}^`,
    ]);
    const parent = parentResult.exitCode === 0 ? parentResult.stdout.trim() : undefined;
    const changed = await runGit(workspaceRoot, [
      "diff-tree",
      "--root",
      "--no-commit-id",
      "--name-only",
      "-r",
      "-z",
      tip,
    ]);
    if (changed.exitCode !== 0) return undoGitFailure("diff-tree", changed);
    const prefixResult = await runGit(workspaceRoot, ["rev-parse", "--show-prefix"]);
    if (prefixResult.exitCode !== 0) return undoGitFailure("rev-parse --show-prefix", prefixResult);
    const prefix = prefixResult.stdout.trim().replaceAll("\\", "/");
    const repositoryPaths = changed.stdout.split("\0").filter((path) => path !== "");
    const paths: string[] = [];
    for (const repositoryPath of repositoryPaths) {
      if (prefix !== "" && !repositoryPath.startsWith(prefix)) {
        return {
          status: "conflict",
          reason: `the last LocalHarness change concerns ${repositoryPath}, outside the current workspace`,
        };
      }
      const path = repositoryPath.slice(prefix.length);
      if (path === "") {
        return { status: "failed", reason: "the last host commit contains an invalid path" };
      }
      // An Undo writes like a file tool and keeps its rule: never inside `.git`.
      if (isRepositoryInternalsPath(path)) {
        return {
          status: "failed",
          reason: `${path} is inside a .git directory: undo does not write repository internals`,
        };
      }
      paths.push(path);
    }
    if (paths.length === 0) {
      return { status: "failed", reason: "l'ultimo commit host non contiene percorsi" };
    }

    const snapshots: Array<{
      path: string;
      repositoryPath: string;
      absolutePath: string;
      before: GitTreeState;
      after: GitTreeState;
    }> = [];
    for (let index = 0; index < paths.length; index++) {
      const path = paths[index]!;
      const repositoryPath = repositoryPaths[index]!;
      const absolutePath = resolveWithinWorkspace(workspaceRoot, path);
      const after = await readTreeState(workspaceRoot, tip, repositoryPath);
      if (!(await workingTreeMatches(workspaceRoot, absolutePath, path, after))) {
        return {
          status: "conflict",
          reason: `${path} changed after the verified edit; undo not applied`,
        };
      }
      snapshots.push({
        path,
        repositoryPath,
        absolutePath,
        before: parent
          ? await readTreeState(workspaceRoot, parent, repositoryPath)
          : { exists: false, content: "" },
        after,
      });
    }

    const restored = await writeStates(snapshots, "before");
    if (!restored.ok) {
      const rollback = await writeStates(snapshots, "after");
      return {
        status: "failed",
        reason: rollback.ok
          ? `${restored.reason}; the after-state has been restored`
          : `${restored.reason}; rollback incompleto: ${rollback.reason}`,
      };
    }
    for (const snapshot of snapshots) {
      if (!(await workingTreeMatches(
        workspaceRoot,
        snapshot.absolutePath,
        snapshot.path,
        snapshot.before,
      ))) {
        await writeStates(snapshots, "after");
        return {
          status: "failed",
          reason: `${snapshot.path} does not match the previous state after the undo`,
        };
      }
    }

    const update = parent
      ? await runGit(workspaceRoot, ["update-ref", AUTO_REF, parent, tip])
      : await runGit(workspaceRoot, ["update-ref", "-d", AUTO_REF, tip]);
    if (update.exitCode !== 0) {
      const rollback = await writeStates(snapshots, "after");
      return {
        status: "failed",
        reason: rollback.ok
          ? "the localharness/auto branch changed; undo withdrawn"
          : `the localharness/auto branch changed and the rollback is incomplete: ${rollback.reason}`,
      };
    }
    return { status: "restored", commit: tip, paths };
  } catch (error) {
    return { status: "failed", reason: String(error).split(/\r?\n/, 1)[0] ?? String(error) };
  }
}

async function readTreeState(
  workspaceRoot: string,
  commit: string,
  repositoryPath: string,
): Promise<GitTreeState> {
  const literalPathspec = `:(top,literal)${repositoryPath}`;
  const listed = await runGit(workspaceRoot, ["ls-tree", "-z", commit, "--", literalPathspec]);
  if (listed.exitCode !== 0) throw new Error(`git ls-tree failed for ${repositoryPath}`);
  if (listed.stdout === "") return { exists: false, content: "" };
  const tab = listed.stdout.indexOf("\t");
  const fields = listed.stdout.slice(0, tab).split(" ");
  const mode = fields[0];
  const kind = fields[1];
  const hash = fields[2];
  if (tab < 0 || kind !== "blob" || !mode || !hash) {
    throw new Error(`unsupported git tree entry for ${repositoryPath}`);
  }
  const blob = await runGit(workspaceRoot, ["cat-file", "blob", hash]);
  if (blob.exitCode !== 0) throw new Error(`git cat-file failed for ${repositoryPath}`);
  return { exists: true, content: blob.stdout, hash, mode };
}

async function workingTreeMatches(
  workspaceRoot: string,
  absolutePath: string,
  path: string,
  expected: GitTreeState,
): Promise<boolean> {
  if (!expected.exists) return !(await pathExists(absolutePath));
  if (!(await pathExists(absolutePath))) return false;
  const hashed = await runGit(workspaceRoot, ["hash-object", "--", path]);
  return hashed.exitCode === 0 && hashed.stdout.trim() === expected.hash;
}

async function writeStates(
  snapshots: ReadonlyArray<{
    path: string;
    repositoryPath: string;
    absolutePath: string;
    before: GitTreeState;
    after: GitTreeState;
  }>,
  side: "before" | "after",
): Promise<{ ok: true } | { ok: false; reason: string }> {
  try {
    for (const snapshot of snapshots) {
      const state = snapshot[side];
      if (!state.exists) {
        if (await pathExists(snapshot.absolutePath)) await unlink(snapshot.absolutePath);
        continue;
      }
      await mkdir(dirname(snapshot.absolutePath), { recursive: true });
      await writeFile(snapshot.absolutePath, state.content, "utf8");
      if (state.mode && process.platform !== "win32") {
        await chmod(snapshot.absolutePath, Number.parseInt(state.mode, 8) & 0o777);
      }
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: String(error).split(/\r?\n/, 1)[0] ?? String(error) };
  }
}

function undoGitFailure(operation: string, output: GitOutput): UndoAutoCommitOutcome {
  const detail = output.stderr.trim().split(/\r?\n/, 1)[0] ?? "";
  return {
    status: "failed",
    reason: `${operation}: ${detail || `git exited with code ${output.exitCode}`}`,
  };
}

async function attemptCommit(
  workspaceRoot: string,
  changes: readonly PathChange[],
  toolName: string,
): Promise<AutoCommitOutcome> {
  const probe = await runGit(workspaceRoot, ["rev-parse", "--is-inside-work-tree"]);
  if (probe.exitCode !== 0 || probe.stdout.trim() !== "true") {
    return {
      committed: false,
      kind: "skipped",
      reason: "workspace is not inside a git work tree",
    };
  }
  // Parent: the dedicated branch's tip when it exists, else the user's HEAD,
  // else nothing (unborn repository). Growing from HEAD means the first
  // auto-commit starts where the user's own history currently is.
  let parent: string | undefined;
  const branchTip = await runGit(workspaceRoot, [
    "rev-parse",
    "--verify",
    "--quiet",
    AUTO_REF,
  ]);
  if (branchTip.exitCode === 0 && branchTip.stdout.trim() !== "") {
    parent = branchTip.stdout.trim();
  } else {
    const head = await runGit(workspaceRoot, ["rev-parse", "--verify", "--quiet", "HEAD"]);
    if (head.exitCode === 0 && head.stdout.trim() !== "") {
      parent = head.stdout.trim();
    }
  }

  // A throwaway index: read-tree/update-index/write-tree run against this
  // file and never against the user's, so staged work in progress survives
  // every auto-commit untouched.
  const indexDirectory = await mkdtemp(join(tmpdir(), "localharness-gitidx-"));
  const indexFile = join(indexDirectory, "index");
  // runGit already supplies the filtered inherited environment. Keep this
  // override narrow or a spread of process.env would bypass that boundary.
  const gitEnv = { GIT_INDEX_FILE: indexFile };
  try {
    if (parent !== undefined) {
      const readTree = await runGit(workspaceRoot, ["read-tree", parent], undefined, gitEnv);
      if (readTree.exitCode !== 0) return gitFailed("read-tree", readTree);
    }
    // Stage by disk state, which is the state verification just certified:
    // a path the mutation deleted no longer exists and must leave the tree,
    // everything else is taken from disk. Existence — not the declared
    // operation — decides, so a rename's two entries need no special case.
    const present: string[] = [];
    const absent: string[] = [];
    for (const change of changes) {
      const relative = change.path.replaceAll("\\", "/");
      if (await pathExists(join(workspaceRoot, change.path))) present.push(relative);
      else absent.push(relative);
    }
    if (present.length > 0) {
      const add = await runGit(
        workspaceRoot,
        ["update-index", "--add", "--", ...present],
        undefined,
        gitEnv,
      );
      if (add.exitCode !== 0) return gitFailed("update-index --add", add);
    }
    if (absent.length > 0) {
      const remove = await runGit(
        workspaceRoot,
        ["update-index", "--force-remove", "--", ...absent],
        undefined,
        gitEnv,
      );
      if (remove.exitCode !== 0) return gitFailed("update-index --force-remove", remove);
    }
    const writeTree = await runGit(workspaceRoot, ["write-tree"], undefined, gitEnv);
    if (writeTree.exitCode !== 0) return gitFailed("write-tree", writeTree);
    const tree = writeTree.stdout.trim();

    // Postcondition BEFORE publication: the staged tree must match the
    // verified disk state blob for blob, or the commit would certify content
    // nobody checked — the exact shape of claim this product exists to rule
    // out.
    for (const path of present) {
      const listed = await runGit(workspaceRoot, ["ls-tree", tree, "--", path]);
      const blob = listed.exitCode === 0 ? listed.stdout.split(/\s+/)[2] : undefined;
      const actual = await runGit(workspaceRoot, ["hash-object", "--", path]);
      if (actual.exitCode !== 0 || blob === undefined || blob !== actual.stdout.trim()) {
        return {
          committed: false,
          kind: "failed",
          reason: `staged content for ${path} does not match the verified file`,
        };
      }
    }
    for (const path of absent) {
      const listed = await runGit(workspaceRoot, ["ls-tree", tree, "--", path]);
      if (listed.exitCode === 0 && listed.stdout.trim() !== "") {
        return {
          committed: false,
          kind: "failed",
          reason: `${path} was deleted by the mutation but is still in the staged tree`,
        };
      }
    }

    const message = commitMessage(toolName, changes);
    const commitArgs = [
      "commit-tree",
      tree,
      ...(parent !== undefined ? ["-p", parent] : []),
      "-m",
      message,
    ];
    let commitTree = await runGit(workspaceRoot, commitArgs);
    if (commitTree.exitCode !== 0 && /ident|user\.(name|email)|GIT_(AUTHOR|COMMITTER)/i.test(commitTree.stderr)) {
      // No git identity on this machine: the commit is host bookkeeping, so
      // it falls back to a host ident instead of breaking the undo path.
      commitTree = await runGit(workspaceRoot, commitArgs, undefined, HOST_IDENT);
    }
    if (commitTree.exitCode !== 0) return gitFailed("commit-tree", commitTree);
    const commit = commitTree.stdout.trim();

    const updateRef = await runGit(workspaceRoot, ["update-ref", AUTO_REF, commit]);
    if (updateRef.exitCode !== 0) return gitFailed("update-ref", updateRef);

    // Postcondition AFTER publication: the ref must point at exactly the
    // commit whose content was verified above — rev-parse before and after,
    // as the design promises.
    const reread = await runGit(workspaceRoot, ["rev-parse", "--verify", AUTO_REF]);
    if (reread.exitCode !== 0 || reread.stdout.trim() !== commit) {
      return {
        committed: false,
        kind: "failed",
        reason: `${AUTO_REF} does not point at the new commit after update-ref`,
      };
    }
    return { committed: true, branch: AUTO_COMMIT_BRANCH, commit };
  } finally {
    await rm(indexDirectory, { recursive: true, force: true });
  }
}

/**
 * Tools whose verified mutations the host commits. Deliberately narrow:
 * edit_file, write_file, delete_file and rename_symbol declare their changed
 * paths and have them hash-verified. run_command's effects cannot be attributed to paths, and
 * committing after a shell run would certify content the host never
 * inspected — the "constant that lies" this project removes on principle.
 */
const AUTO_COMMIT_TOOLS = new Set([
  "edit_file",
  "write_file",
  "delete_file",
  "rename_symbol",
]);

/** Whether a tool's verified mutations are eligible for a host commit. */
export function autoCommitAppliesTo(toolName: string): boolean {
  return AUTO_COMMIT_TOOLS.has(toolName);
}

/**
 * Wrap a mutating adapter so a successful verification is followed by the
 * host commit of the declared changed paths. The commit's fate is appended to
 * the verification details — the one line both the human and the model read —
 * so the undo path is never a silent claim.
 *
 * commitNoticeMemory is owned by the host session and keyed by workspaceRoot.
 * Pass the same map to every wrapped writer and to later compositions in that
 * session; the default keeps a one-off wrapper independent.
 */
export function withVerifiedMutationCommit(
  adapter: ToolAdapter,
  workspaceRoot: string,
  commitNoticeMemory: Map<string, string> = new Map(),
): ToolAdapter {
  const innerVerify = adapter.verify;
  if (!innerVerify) return adapter;
  return {
    ...adapter,
    verify: async (args, raw) => {
      const verification = await innerVerify(args, raw);
      if (verification.status !== "success") return verification;
      const outcome = await commitVerifiedMutation(
        workspaceRoot,
        raw.changedPaths,
        adapter.spec.name,
      );
      return {
        ...verification,
        details: `${verification.details}${commitSuffix(outcome, workspaceRoot, commitNoticeMemory)}`,
      };
    },
  };
}

function commitSuffix(
  outcome: AutoCommitOutcome,
  workspaceRoot: string,
  commitNoticeMemory: Map<string, string>,
): string {
  if (outcome.committed) {
    // A successful commit is a new starting point: the next failure must be
    // reported even when it has the same reason as the previous one.
    commitNoticeMemory.delete(workspaceRoot);
    const short = outcome.commit.slice(0, 7);
    return `; host commit ${short} on ${outcome.branch} (undo: /undo)`;
  }
  if (commitNoticeMemory.get(workspaceRoot) === outcome.reason) return "";
  commitNoticeMemory.set(workspaceRoot, outcome.reason);
  const suffix = outcome.kind === "skipped"
    ? `; no host commit: ${outcome.reason}`
    : `; host commit FAILED: ${outcome.reason}`;
  return `${suffix}; later changes with the same reason will not repeat this notice`;
}

/** Host-authored, deterministic: no extra generation is spent to name the
 * commit, and the message states exactly what verification certified. */
function commitMessage(toolName: string, changes: readonly PathChange[]): string {
  const lines = changes.map((change) => `${change.operation} ${change.path}`);
  return (
    `localharness: verified ${toolName} mutation (${changes.length} path(s))\n\n` +
    `${lines.join("\n")}\n\n` +
    "Committed by the host after postcondition verification; undo with LocalHarness /undo or Git."
  );
}

function gitFailed(operation: string, output: GitOutput): AutoCommitOutcome {
  const detail = output.stderr.trim().split(/\r?\n/, 1)[0] ?? "";
  return {
    committed: false,
    kind: "failed",
    reason: `${operation}: ${detail || `git exited with code ${output.exitCode}`}`,
  };
}

async function pathExists(absolutePath: string): Promise<boolean> {
  try {
    await stat(absolutePath);
    return true;
  } catch {
    return false;
  }
}
