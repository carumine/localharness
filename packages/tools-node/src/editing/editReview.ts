/**
 * Safe snapshots for post-edit review. Undo is conditional on
 * the current file still matching the reviewed post-edit hash, so a newer
 * user or extension change is never overwritten.
 */

import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  isRepositoryInternalsPath,
  resolveRealWithinWorkspace,
  sha256,
  statKind,
  ToolArgumentError,
} from "../common.js";

export interface EditSnapshotBefore {
  path: string;
  absolutePath: string;
  beforeContent: string;
  beforeSha256: string;
}

export interface EditSnapshot extends EditSnapshotBefore {
  afterContent: string;
  afterSha256: string;
}

export type UndoEditResult =
  | { status: "restored" }
  | { status: "conflict" | "failed"; code: string; message: string };

export type ValidateEditResult =
  | { status: "current" }
  | { status: "conflict"; code: "REVIEW_CONFLICT"; message: string };

export interface PatchReviewState {
  exists: boolean;
  content: string;
  sha256: string;
}

export interface PatchReviewSnapshotBefore {
  path: string;
  absolutePath: string;
  before: PatchReviewState;
}

export interface PatchReviewSnapshot extends PatchReviewSnapshotBefore {
  after: PatchReviewState;
}

/**
 * Capture the complete pre-edit state before the adapter is allowed to write.
 * Both content and digest are retained: content enables restoration, while the
 * digest makes later comparisons explicit and cheap to describe in evidence.
 */
export async function captureEditSnapshot(
  workspaceRoot: string,
  path: string,
): Promise<EditSnapshotBefore> {
  const absolutePath = await resolveRealWithinWorkspace(workspaceRoot, path);
  const beforeContent = await readFile(absolutePath, "utf8");
  return {
    path,
    absolutePath,
    beforeContent,
    beforeSha256: sha256(beforeContent),
  };
}

/**
 * Complete a snapshot after mechanical verification has succeeded. The
 * resulting before/after pair is the immutable object reviewed by the user;
 * subsequent workspace changes are detected rather than folded into it.
 */
export async function finalizeEditSnapshot(
  snapshot: EditSnapshotBefore,
): Promise<EditSnapshot> {
  const afterContent = await readFile(snapshot.absolutePath, "utf8");
  return {
    ...snapshot,
    afterContent,
    afterSha256: sha256(afterContent),
  };
}

/**
 * Restore the pre-edit bytes only if the file still equals the reviewed
 * after-state. This compare-before-write rule protects edits made by the user
 * or another process while the review card was open, then a second read proves
 * that restoration itself reached the intended content.
 */
export async function undoEditSnapshot(
  snapshot: EditSnapshot,
): Promise<UndoEditResult> {
  const internals = repositoryInternalsRefusal([snapshot]);
  if (internals) return internals;
  try {
    const current = await readFile(snapshot.absolutePath, "utf8");
    if (sha256(current) !== snapshot.afterSha256) {
      return {
        status: "conflict",
        code: "UNDO_CONFLICT",
        message: `${snapshot.path} changed after the reviewed edit; undo was not applied`,
      };
    }

    await writeFile(snapshot.absolutePath, snapshot.beforeContent, "utf8");
    const restored = await readFile(snapshot.absolutePath, "utf8");
    if (sha256(restored) !== snapshot.beforeSha256) {
      return {
        status: "failed",
        code: "UNDO_VERIFY_FAILED",
        message: `${snapshot.path} did not match the pre-edit hash after undo`,
      };
    }
    return { status: "restored" };
  } catch (error) {
    return {
      status: "failed",
      code: "UNDO_FAILED",
      message: `could not restore ${snapshot.path}: ${String(error)}`,
    };
  }
}

/**
 * Capture pre-edit state for every file of a transaction.
 * A single unreadable path aborts the capture: reviewing a transaction whose
 * baseline is only partially known would make Undo a gamble.
 */
export async function captureEditSnapshots(
  workspaceRoot: string,
  paths: readonly string[],
): Promise<EditSnapshotBefore[]> {
  const snapshots: EditSnapshotBefore[] = [];
  for (const path of paths) {
    snapshots.push(await captureEditSnapshot(workspaceRoot, path));
  }
  return snapshots;
}

/** Finalize every snapshot of a reviewed transaction (see finalizeEditSnapshot). */
export async function finalizeEditSnapshots(
  snapshots: readonly EditSnapshotBefore[],
): Promise<EditSnapshot[]> {
  const finalized: EditSnapshot[] = [];
  for (const snapshot of snapshots) {
    finalized.push(await finalizeEditSnapshot(snapshot));
  }
  return finalized;
}

/**
 * Undo a reviewed multi-file transaction with the same all-or-nothing rule
 * the tool used to write it. Phase 1 requires EVERY file to still match its
 * reviewed after-state — one conflicting file (a newer user edit) protects
 * the whole set, preserving transactional review semantics. Phase 2
 * then restores file by file; a mid-flight failure is reported with the
 * exact progress instead of pretending the rollback completed.
 */
export async function undoEditSnapshots(
  snapshots: readonly EditSnapshot[],
): Promise<UndoEditResult> {
  const internals = repositoryInternalsRefusal(snapshots);
  if (internals) return internals;
  for (const snapshot of snapshots) {
    try {
      const current = await readFile(snapshot.absolutePath, "utf8");
      if (sha256(current) !== snapshot.afterSha256) {
        return {
          status: "conflict",
          code: "UNDO_CONFLICT",
          message: `${snapshot.path} changed after the reviewed transaction; undo was not applied to any file`,
        };
      }
    } catch (error) {
      return {
        status: "failed",
        code: "UNDO_FAILED",
        message: `could not read ${snapshot.path} before undo: ${String(error)}; no file was restored`,
      };
    }
  }
  let restored = 0;
  for (const snapshot of snapshots) {
    const result = await undoEditSnapshot(snapshot);
    if (result.status !== "restored") {
      return {
        status: "failed",
        code: "UNDO_INCOMPLETE",
        message: `restored ${restored}/${snapshots.length} file(s) before failing at ${snapshot.path}: ${result.message}`,
      };
    }
    restored += 1;
  }
  return { status: "restored" };
}

/** Accept a multi-file review only while every after-state is still current. */
export async function validateEditSnapshots(
  snapshots: readonly EditSnapshot[],
): Promise<ValidateEditResult> {
  for (const snapshot of snapshots) {
    const result = await validateEditSnapshot(snapshot);
    if (result.status !== "current") return result;
  }
  return { status: "current" };
}

/**
 * Accept a review only while the reviewed after-state is still current. Accept
 * records a decision; it must never bless a different file revision that
 * happened to occupy the same path later.
 */
export async function validateEditSnapshot(
  snapshot: EditSnapshot,
): Promise<ValidateEditResult> {
  try {
    const current = await readFile(snapshot.absolutePath, "utf8");
    return sha256(current) === snapshot.afterSha256
      ? { status: "current" }
      : {
          status: "conflict",
          code: "REVIEW_CONFLICT",
          message: `${snapshot.path} changed after the reviewed edit; accept was not recorded`,
        };
  } catch {
    return {
      status: "conflict",
      code: "REVIEW_CONFLICT",
      message: `${snapshot.path} is no longer readable; accept was not recorded`,
    };
  }
}

/**
 * Capture every path a file tool names, including paths that do not exist
 * yet. Creation and deletion therefore remain reviewable and reversible with
 * the same compare-before-write protection as ordinary edits.
 */
export async function capturePatchReviewSnapshots(
  workspaceRoot: string,
  paths: readonly string[],
): Promise<PatchReviewSnapshotBefore[]> {
  const snapshots: PatchReviewSnapshotBefore[] = [];
  for (const path of paths) {
    const absolutePath = await resolveRealWithinWorkspace(workspaceRoot, path);
    snapshots.push({
      path,
      absolutePath,
      before: await readPatchReviewState(absolutePath),
    });
  }
  return snapshots;
}

export async function finalizePatchReviewSnapshots(
  snapshots: readonly PatchReviewSnapshotBefore[],
): Promise<PatchReviewSnapshot[]> {
  const finalized: PatchReviewSnapshot[] = [];
  for (const snapshot of snapshots) {
    finalized.push({
      ...snapshot,
      after: await readPatchReviewState(snapshot.absolutePath),
    });
  }
  return finalized;
}

export async function validatePatchReviewSnapshots(
  snapshots: readonly PatchReviewSnapshot[],
): Promise<ValidateEditResult> {
  for (const snapshot of snapshots) {
    try {
      const current = await readPatchReviewState(snapshot.absolutePath);
      if (!samePatchReviewState(current, snapshot.after)) {
        return {
          status: "conflict",
          code: "REVIEW_CONFLICT",
          message: `${snapshot.path} changed after the reviewed patch; accept was not recorded`,
        };
      }
    } catch {
      return {
        status: "conflict",
        code: "REVIEW_CONFLICT",
        message: `${snapshot.path} is no longer safely readable; accept was not recorded`,
      };
    }
  }
  return { status: "current" };
}

/**
 * Restore the complete pre-patch state only while every path still matches
 * the reviewed after-state. A failed restore is followed by a best-effort
 * replay of the after-state so Undo does not silently leave a half transaction.
 */
export async function undoPatchReviewSnapshots(
  snapshots: readonly PatchReviewSnapshot[],
): Promise<UndoEditResult> {
  const internals = repositoryInternalsRefusal(snapshots);
  if (internals) return internals;
  const validation = await validatePatchReviewSnapshots(snapshots);
  if (validation.status !== "current") {
    return {
      status: "conflict",
      code: "UNDO_CONFLICT",
      message: validation.message.replace("accept was not recorded", "undo was not applied"),
    };
  }

  try {
    for (const snapshot of snapshots) {
      await writePatchReviewState(snapshot.absolutePath, snapshot.before);
    }
  } catch (error) {
    const rollbackErrors: string[] = [];
    for (const snapshot of snapshots) {
      try {
        await writePatchReviewState(snapshot.absolutePath, snapshot.after);
      } catch (rollbackError) {
        rollbackErrors.push(`${snapshot.path}: ${String(rollbackError)}`);
      }
    }
    return {
      status: "failed",
      code: rollbackErrors.length === 0 ? "UNDO_FAILED" : "UNDO_INCOMPLETE",
      message:
        `could not restore the pre-patch state: ${String(error)}` +
        (rollbackErrors.length === 0
          ? "; the reviewed after-state was restored"
          : `; after-state rollback incomplete: ${rollbackErrors.join("; ")}`),
    };
  }

  for (const snapshot of snapshots) {
    try {
      const current = await readPatchReviewState(snapshot.absolutePath);
      if (!samePatchReviewState(current, snapshot.before)) {
        return {
          status: "failed",
          code: "UNDO_VERIFY_FAILED",
          message: `${snapshot.path} did not match its pre-patch state after undo`,
        };
      }
    } catch (error) {
      return {
        status: "failed",
        code: "UNDO_VERIFY_FAILED",
        message: `could not verify ${snapshot.path} after undo: ${String(error)}`,
      };
    }
  }
  return { status: "restored" };
}

/**
 * An Undo writes files like any other file tool, so it keeps their rule: no
 * write inside a `.git` directory. Checked for the whole set before the first
 * write, so a refused path leaves every file as it was.
 */
function repositoryInternalsRefusal(
  snapshots: ReadonlyArray<{ path: string }>,
): UndoEditResult | undefined {
  const inside = snapshots.find((snapshot) => isRepositoryInternalsPath(snapshot.path));
  if (inside === undefined) return undefined;
  return {
    status: "failed",
    code: "INVALID_PATH",
    message: `${inside.path} is inside a .git directory: undo does not write repository internals; no file was restored`,
  };
}

async function readPatchReviewState(
  absolutePath: string,
): Promise<PatchReviewState> {
  const kind = await statKind(absolutePath);
  if (kind === "missing") {
    return { exists: false, content: "", sha256: sha256("") };
  }
  if (kind !== "file") {
    throw new ToolArgumentError(
      "INVALID_PATH_KIND",
      `patch review only supports files; found ${kind} at ${absolutePath}`,
    );
  }
  const content = await readFile(absolutePath, "utf8");
  return { exists: true, content, sha256: sha256(content) };
}

async function writePatchReviewState(
  absolutePath: string,
  state: PatchReviewState,
): Promise<void> {
  const currentKind = await statKind(absolutePath);
  if (!state.exists) {
    if (currentKind === "file") await unlink(absolutePath);
    else if (currentKind !== "missing") {
      throw new Error(`expected file or missing path, found ${currentKind}`);
    }
    return;
  }
  await mkdir(dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, state.content, "utf8");
}

function samePatchReviewState(
  left: PatchReviewState,
  right: PatchReviewState,
): boolean {
  return left.exists === right.exists && left.sha256 === right.sha256;
}
