/**
 * Inline Accept/Undo review of verified file mutations. The orchestrator has
 * already executed and mechanically verified the edit; this layer suspends the
 * tool loop until the user decides, then translates that decision into a
 * truthful final ToolOutcome.
 *
 * Two rules shape everything here: a review that disappears without an answer
 * counts as Undo (vanishing UI is not consent), and an Undo is only reported as
 * such once restoration itself verifies — otherwise the model would believe the
 * workspace rolled back when newer content was actually protected.
 */

import * as vscode from "vscode";
import {
  capturePatchReviewSnapshots,
  finalizeEditSnapshots,
  finalizePatchReviewSnapshots,
  undoEditSnapshots,
  undoPatchReviewSnapshots,
  validateEditSnapshots,
  validatePatchReviewSnapshots,
  type EditSnapshot,
  type EditSnapshotBefore,
  type PatchReviewSnapshot,
  type UndoEditResult,
  type ValidateEditResult,
} from "@localharness/tools-node";
import type {
  RawExecution,
  ToolCallRequest,
  ToolOutcome,
} from "@localharness/protocol";

/** Mutations reviewed inline (Accept/Undo with diff) instead of a modal. */
export const REVIEWED_FILE_TOOLS: ReadonlySet<string> = new Set([
  "edit_file",
  "write_file",
  "delete_file",
  "rename_symbol",
]);

/**
 * The tools that name one file in `path` and may create or remove it. They are
 * reviewed with the same snapshots as a patch, which can hold a path that did
 * not exist or no longer does.
 */
const SINGLE_FILE_TOOLS: ReadonlySet<string> = new Set(["edit_file", "write_file", "delete_file"]);

type ReviewDecision = "accept" | "undo";

/** What is under review, before a decision handler is attached to it. */
type ReviewSubject =
  | { kind: "edit"; snapshots: EditSnapshot[] }
  | { kind: "patch"; snapshots: PatchReviewSnapshot[] };

type PendingReview = ReviewSubject & {
  resolve: (decision: ReviewDecision) => void;
};

/** A verified outcome awaiting review is always a succeeded one. */
type SucceededOutcome = Extract<ToolOutcome, { status: "succeeded" }>;

export class ReviewCoordinator {
  private readonly pending = new Map<string, PendingReview>();

  constructor(
    private readonly workspaceRoot: string,
    private readonly post: (message: unknown) => void,
  ) {}

  /**
   * beforeExecute hook: capture the complete pre-write state of the path the
   * call names, so Undo has something to restore.
   */
  async prepare(request: ToolCallRequest): Promise<unknown> {
    if (SINGLE_FILE_TOOLS.has(request.name)) {
      // A missing or malformed path is the adapter's to refuse, by name; it
      // writes nothing, so there is nothing to snapshot either.
      const path = request.arguments.path;
      return typeof path === "string" && path.trim() !== ""
        ? capturePatchReviewSnapshots(this.workspaceRoot, [path])
        : undefined;
    }
    return undefined;
  }

  /**
   * reviewOutcome hook for a succeeded mutation by a reviewed tool. Missing
   * snapshots fail the outcome rather than silently keeping an unreviewable
   * change.
   */
  async review(
    request: ToolCallRequest,
    outcome: SucceededOutcome,
    prepared: unknown,
    raw: RawExecution,
  ): Promise<ToolOutcome> {
    if (SINGLE_FILE_TOOLS.has(request.name)) {
      if (!Array.isArray(prepared) || prepared.length === 0) {
        return missingSnapshots(
          outcome,
          `no complete reversible snapshots were captured for ${request.name}`,
        );
      }
      const snapshots = await finalizePatchReviewSnapshots(prepared);
      const decision = await this.request(request.callId, {
        kind: "patch",
        snapshots,
      }, outcome.verification);
      if (decision === "accept") {
        return accepted(outcome, await validatePatchReviewSnapshots(snapshots));
      }
      const label = snapshotLabel(snapshots, "paths");
      return undone(outcome, await undoPatchReviewSnapshots(snapshots), {
        observation: `user undid ${request.name} for ${label}; pre-patch state restored`,
        error: `user undid ${request.name} for ${label}; no change kept`,
      });
    }

    // rename_symbol reports its own baselines through the private raw evidence.
    const baselines =
      prepared ??
      (request.name === "rename_symbol"
        ? raw.verificationHint?.reviewSnapshots
        : undefined);
    if (!Array.isArray(baselines) || baselines.length === 0) {
      return missingSnapshots(
        outcome,
        `no reversible snapshots were captured for ${request.name}`,
      );
    }
    const snapshots = await finalizeEditSnapshots(
      baselines as EditSnapshotBefore[],
    );
    const decision = await this.request(request.callId, {
      kind: "edit",
      snapshots,
    }, outcome.verification);
    if (decision === "accept") {
      return accepted(outcome, await validateEditSnapshots(snapshots));
    }
    const label = snapshotLabel(snapshots, "files");
    return undone(outcome, await undoEditSnapshots(snapshots), {
      observation: `user undid the edit to ${label}; pre-edit hash restored`,
      error: `user undid the edit to ${label}; no change kept`,
    });
  }

  /**
   * Resolve a review from a webview decision. Unknown or stale ids are ignored
   * because only the host-created pending map grants authority to accept or
   * undo a concrete verified edit.
   */
  decide(reviewId: string, decision: ReviewDecision): void {
    const pending = this.pending.get(reviewId);
    if (!pending) return;
    this.pending.delete(reviewId);
    pending.resolve(decision);
    this.post({ type: "review_resolved", reviewId, decision });
  }

  /** Fail safe: every unanswered review becomes an Undo. */
  cancelAll(): void {
    for (const [reviewId, pending] of this.pending) {
      pending.resolve("undo");
      this.post({ type: "review_resolved", reviewId, decision: "undo" });
    }
    this.pending.clear();
  }

  /**
   * Open VS Code's native diff for the immutable before/after snapshot. The
   * temporary documents are presentation artifacts only; editing them cannot
   * mutate the workspace or alter the outcome awaiting review. For a multi-file
   * transaction `path` selects which file to show; an unknown path is ignored
   * because only host-captured snapshots may be displayed.
   */
  async showDiff(reviewId: string, path?: string): Promise<void> {
    const pending = this.pending.get(reviewId);
    if (!pending) return;
    const shown = reviewedDiff(pending, path);
    if (!shown) return;

    let language: string | undefined;
    try {
      language = (
        await vscode.workspace.openTextDocument(
          vscode.Uri.file(shown.absolutePath),
        )
      ).languageId;
    } catch {
      language = undefined;
    }
    const open = (content: string): Thenable<vscode.TextDocument> =>
      vscode.workspace.openTextDocument({
        content,
        ...(language ? { language } : {}),
      });
    const before = await open(shown.before);
    const after = await open(shown.after);
    await vscode.commands.executeCommand(
      "vscode.diff",
      before.uri,
      after.uri,
      `LocalHarness: ${shown.path} (before ↔ proposed)`,
      { preview: true },
    );
  }

  /**
   * Suspend the tool loop until the user makes an explicit inline decision.
   * The promise is keyed by tool call id, tying UI controls to the exact edit
   * outcome rather than to whichever file happens to be active later. One card
   * reviews the whole set: a multi-file transaction was written
   * all-or-nothing and is accepted or undone the same way.
   */
  private request(
    reviewId: string,
    subject: ReviewSubject,
    verification: SucceededOutcome["verification"],
  ): Promise<ReviewDecision> {
    return new Promise((resolve) => {
      this.pending.set(reviewId, { ...subject, resolve });
      this.post({
        type: "review_requested",
        reviewId,
        files: reviewedFiles(subject),
        transactional: true,
        verification,
      });
    });
  }
}

/** Per-path byte counts for the review card. */
function reviewedFiles(
  review: ReviewSubject,
): Array<{ path: string; beforeBytes: number; afterBytes: number }> {
  if (review.kind === "patch") {
    return review.snapshots.map((snapshot) => ({
      path: snapshot.path,
      beforeBytes: Buffer.byteLength(snapshot.before.content, "utf8"),
      afterBytes: Buffer.byteLength(snapshot.after.content, "utf8"),
    }));
  }
  return review.snapshots.map((snapshot) => ({
    path: snapshot.path,
    beforeBytes: Buffer.byteLength(snapshot.beforeContent, "utf8"),
    afterBytes: Buffer.byteLength(snapshot.afterContent, "utf8"),
  }));
}

/** The one reviewed path to display, with its before/after text. */
function reviewedDiff(
  pending: PendingReview,
  path?: string,
): { path: string; absolutePath: string; before: string; after: string } | undefined {
  if (pending.kind === "patch") {
    const snapshot = pickSnapshot(pending.snapshots, path);
    return (
      snapshot && {
        path: snapshot.path,
        absolutePath: snapshot.absolutePath,
        before: snapshot.before.content,
        after: snapshot.after.content,
      }
    );
  }
  const snapshot = pickSnapshot(pending.snapshots, path);
  return (
    snapshot && {
      path: snapshot.path,
      absolutePath: snapshot.absolutePath,
      before: snapshot.beforeContent,
      after: snapshot.afterContent,
    }
  );
}

function pickSnapshot<T extends { path: string }>(
  snapshots: readonly T[],
  path?: string,
): T | undefined {
  return path === undefined
    ? snapshots[0]
    : snapshots.find((candidate) => candidate.path === path);
}

function snapshotLabel(
  snapshots: readonly { path: string }[],
  noun: string,
): string {
  const paths = snapshots.map((snapshot) => snapshot.path);
  return paths.length === 1
    ? paths[0]!
    : `${paths.length} ${noun} (${paths.join(", ")})`;
}

/** Accept keeps the change only while the reviewed after-state still holds. */
function accepted(
  outcome: SucceededOutcome,
  validation: ValidateEditResult,
): ToolOutcome {
  if (validation.status === "current") return outcome;
  return {
    status: "failed",
    observations: outcome.observations,
    changedPaths: outcome.changedPaths,
    error: { code: validation.code, message: validation.message },
  };
}

/**
 * Undo is reported as cancelled only when the pre-edit state is verifiably
 * back; a conflict or write failure surfaces as a failure with the restorer's
 * own reason, and the changed paths stay on the record.
 */
function undone(
  outcome: SucceededOutcome,
  undo: UndoEditResult,
  restored: { observation: string; error: string },
): ToolOutcome {
  const observations = [
    ...outcome.observations,
    {
      timestamp: new Date().toISOString(),
      source: "system" as const,
      message: undo.status === "restored" ? restored.observation : undo.message,
    },
  ];
  if (undo.status === "restored") {
    return {
      status: "cancelled",
      observations,
      changedPaths: [],
      error: { code: "USER_UNDONE", message: restored.error },
    };
  }
  return {
    status: "failed",
    observations,
    changedPaths: outcome.changedPaths,
    error: { code: undo.code, message: undo.message },
  };
}

function missingSnapshots(
  outcome: SucceededOutcome,
  message: string,
): ToolOutcome {
  return {
    status: "failed",
    observations: outcome.observations,
    changedPaths: outcome.changedPaths,
    error: { code: "REVIEW_PREPARE_MISSING", message },
  };
}
