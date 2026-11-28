/** Coordinate one provider-proposed batch after generation guards have run. */

import type {
  StopReason,
  ToolAdapter,
  ToolCall,
} from "@localharness/protocol";
import {
  INSPECTION_PROGRESS_RECOVERY,
  MALFORMED_TOOL_CALL_RECOVERY,
  TOOL_FREE_FINAL_RECOVERY,
} from "./continuation.js";
import { toolCallIdentity } from "./duplicateCalls.js";
import type { TurnProgressTracker } from "./progress.js";
import type { RecoveryAllowance } from "./recovery.js";
import type { StagnationBudget } from "./stagnation.js";
import type { ToolCallPipeline } from "./toolCallPipeline.js";
import type { WarningGate } from "./warningGate.js";

export interface ToolBatchRecoveryDecision {
  kind: "recover";
  reason: "malformed_tool_call" | "inspection_progress";
  attempt: number;
  message: string;
}

export type ToolBatchDecision =
  | {
      kind: "next_generation";
      safeForContextEpoch: boolean;
    }
  | ToolBatchRecoveryDecision
  | { kind: "stop"; reason: StopReason; detail: string };

export interface ToolBatchServices {
  pipeline: ToolCallPipeline;
  toolsByName: ReadonlyMap<string, ToolAdapter>;
  progress: TurnProgressTracker;
  warnings: WarningGate;
  recovery: RecoveryAllowance;
  /** Turn-scoped anti-thrashing ceilings (P3); disabled unless configured. */
  stagnation: StagnationBudget;
}

/**
 * Execute a batch in provider order and reduce its observable effects to one
 * loop decision. The coordinator cannot append a recovery message or finish a
 * turn: those state-machine transitions remain in TurnExecution.
 */
export class ToolBatchCoordinator {
  constructor(private readonly services: ToolBatchServices) {}

  async run(
    toolCalls: readonly ToolCall[],
    signal?: AbortSignal,
  ): Promise<ToolBatchDecision> {
    const { pipeline, progress, recovery, stagnation, toolsByName, warnings } =
      this.services;
    let allOutcomesSucceeded = true;

    for (let index = 0; index < toolCalls.length; index++) {
      const call = toolCalls[index]!;
      if (signal?.aborted) {
        // The assistant message already carries these calls: close every
        // undispatched sibling so strict provider history remains balanced.
        pipeline.cancelRemaining(toolCalls.slice(index), "cancelled");
        return {
          kind: "stop",
          reason: "cancelled",
          detail: "user cancelled before tool execution",
        };
      }

      const handled = await pipeline.handle(
        call.id,
        call.function.name,
        call.function.arguments,
        signal,
      );

      // Only a call whose arguments could not be read. The test used to be the
      // INVALID_ARGS code, which a tool also answers when it read its arguments
      // and refused them: of 20 such failures on record, 16
      // came from a tool, each with its own exact reason — and each was
      // followed by "arguments were malformed or truncated, retry with the same
      // tool", with the rest of the batch cancelled. A tool's refusal is an
      // ordinary failed outcome: the model reads it and the batch goes on.
      if (handled.unreadable) {
        const attempt = recovery.take("malformed_tool_call");
        if (attempt !== undefined) {
          pipeline.cancelRemaining(
            toolCalls.slice(index + 1),
            "budget_repeated_failures",
          );
          return {
            kind: "recover",
            reason: "malformed_tool_call",
            attempt,
            message: MALFORMED_TOOL_CALL_RECOVERY,
          };
        }
      }

      const spec = toolsByName.get(handled.request.name)?.spec;
      if (handled.outcome?.status !== "succeeded") {
        allOutcomesSucceeded = false;
      }
      const recordedProgress = progress.record(
        handled.request.name,
        spec?.readonly === true,
        handled.outcome,
      );
      const { mutated, changedPaths } = recordedProgress;

      // A revision belongs to the mutation that caused it. Every later
      // verified mutation re-runs detectors because it may repair the defect.
      if (mutated) warnings.advanceRevision();
      if (handled.warnings?.length) warnings.open(handled.warnings, call.id);
      if (mutated) await warnings.recheck();

      // Only calls that were answered are counted. A call the loop budget
      // STOPPED the turn on has no outcome to observe, and charging it here
      // would let a stagnation ceiling report itself in place of the breaker
      // that really stopped the turn. A repetition of a failed call that the
      // budget merely refused to run does have one — the failure it repeats —
      // and is thrashing by definition, so it is charged.
      //
      // Checked before the recovery branches below: once a ceiling is crossed,
      // injecting another continuation would spend more tokens on the loop the
      // ceiling exists to end. Identity comes from the RAW provider arguments,
      // the same rendering the duplicate collapse uses.
      if (handled.outcome !== undefined && !handled.stop) {
        const thrashing = stagnation.recordCall(
          toolCallIdentity(call.function.name, call.function.arguments),
          handled.outcome.status,
          mutated,
          changedPaths,
        );
        if (thrashing) {
          pipeline.cancelRemaining(toolCalls.slice(index + 1), thrashing.reason);
          return { kind: "stop", ...thrashing };
        }
      }

      if (handled.stop) {
        // Identical-call recovery is intentionally absent: replay measurements
        // found no benefit and more read-only drift. The behavior is covered
        // by the coordinator regression tests. What the pipeline does with a
        // repeated FAILED call is a different thing — it answers the call
        // itself with the failure it already had, and injects no message.
        pipeline.cancelRemaining(
          toolCalls.slice(index + 1),
          handled.stop.reason,
        );
        return { kind: "stop", ...handled.stop };
      }
    }

    // The whole batch ran: this is the only point where "did this generation
    // advance anything?" can be answered. Recovery paths return earlier and
    // are bounded by their own allowances instead.
    const sterile = stagnation.endGeneration();
    if (sterile) return { kind: "stop", ...sterile };

    const checkpoint = progress.pendingCheckpoint();
    if (checkpoint) {
      const attempt = recovery.take("inspection_progress");
      if (attempt !== undefined) {
        const { forceToolFree } = progress.consumeCheckpoint(checkpoint);
        return {
          kind: "recover",
          reason: "inspection_progress",
          attempt,
          message: forceToolFree
            ? TOOL_FREE_FINAL_RECOVERY
            : INSPECTION_PROGRESS_RECOVERY,
        };
      }
    }

    const safeForContextEpoch =
      allOutcomesSucceeded && warnings.blocking().length === 0;
    return {
      kind: "next_generation",
      safeForContextEpoch,
    };
  }
}
