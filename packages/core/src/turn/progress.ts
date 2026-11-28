/** Pure accounting for progress in one turn. */

import type { ToolOutcome } from "@localharness/protocol";
import type { OrchestratorOptions } from "./options.js";

type ProgressOptions = Pick<
  OrchestratorOptions,
  | "forceToolFreeFinalAfterPostMutationNudges"
  | "maxPostMutationNoChangeCallsBeforeProgressNudge"
  | "maxReadOnlyCallsBeforeProgressNudge"
>;

export interface ProgressCheckpoint {
  inspectionLoop: boolean;
  postMutationLoop: boolean;
}

export interface RecordedToolProgress {
  /** A mechanically verified workspace mutation happened. */
  mutated: boolean;
  /** Meaningful paths changed by the call, whether or not the call succeeded. */
  changedPaths: readonly string[];
}

/**
 * Track only facts derived from tool outcomes. Recovery allowances and host
 * continuations remain outside this component: it cannot decide to retry,
 * stop or append transcript events.
 */
export class TurnProgressTracker {
  private readOnlyCallsSinceProgress = 0;
  private workspaceChangedThisTurn = false;
  private postMutationNoChangeCalls = 0;
  private postMutationProgressNudges = 0;
  private toolFreeFinalGeneration = false;

  constructor(private readonly options: ProgressOptions) {}

  get toolsEnabled(): boolean {
    return !this.toolFreeFinalGeneration;
  }

  record(
    toolName: string,
    readonly: boolean,
    outcome: ToolOutcome | undefined,
  ): RecordedToolProgress {
    // TypeScript incremental metadata is a build side effect, not evidence
    // that the implementation advanced. Keep the filtered paths as evidence:
    // stagnation must also know when a failed call left workspace changes that
    // have not yet been reconciled by a verified mutation.
    const changedPaths = (outcome?.changedPaths ?? [])
      .filter((entry) =>
        toolName === "run_command" ? !entry.path.endsWith(".tsbuildinfo") : true,
      )
      .map((entry) => entry.path);
    const changed = changedPaths.length > 0;
    const succeeded = outcome?.status === "succeeded";
    const mutated = succeeded && changed;

    // A failed tool may still have changed reality. Preserve the historical
    // conservative rule: any reported path invalidates "no mutation yet".
    if (changed) {
      this.workspaceChangedThisTurn = true;
      this.postMutationNoChangeCalls = 0;
    }

    if (succeeded) {
      if (readonly) this.readOnlyCallsSinceProgress += 1;
      else this.readOnlyCallsSinceProgress = 0;
      if (this.workspaceChangedThisTurn && !changed) {
        this.postMutationNoChangeCalls += 1;
      }
    }

    return { mutated, changedPaths };
  }

  /** Report a threshold hit without consuming it or spending recovery. */
  pendingCheckpoint(): ProgressCheckpoint | undefined {
    const inspectionThreshold =
      this.options.maxReadOnlyCallsBeforeProgressNudge ?? 0;
    const postMutationThreshold =
      this.options.maxPostMutationNoChangeCallsBeforeProgressNudge ?? 0;
    const inspectionLoop =
      inspectionThreshold > 0 &&
      this.readOnlyCallsSinceProgress >= inspectionThreshold;
    const postMutationLoop =
      postMutationThreshold > 0 &&
      this.postMutationNoChangeCalls >= postMutationThreshold;
    return inspectionLoop || postMutationLoop
      ? { inspectionLoop, postMutationLoop }
      : undefined;
  }

  /** Consume a checkpoint only after the orchestrator grants an allowance. */
  consumeCheckpoint(checkpoint: ProgressCheckpoint): {
    forceToolFree: boolean;
  } {
    this.readOnlyCallsSinceProgress = 0;
    this.postMutationNoChangeCalls = 0;
    if (checkpoint.postMutationLoop) this.postMutationProgressNudges += 1;
    const forceAfter =
      this.options.forceToolFreeFinalAfterPostMutationNudges ?? 0;
    const forceToolFree =
      checkpoint.postMutationLoop &&
      forceAfter > 0 &&
      this.postMutationProgressNudges >= forceAfter;
    if (forceToolFree) this.toolFreeFinalGeneration = true;
    return { forceToolFree };
  }
}
