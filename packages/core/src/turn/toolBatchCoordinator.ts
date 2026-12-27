/** Coordinate one provider-proposed batch after generation guards have run. */

import type {
  StopReason,
  ToolCall,
  ToolOutcome,
} from "@localharness/protocol";
import { MALFORMED_TOOL_CALL_RECOVERY } from "./continuation.js";
import type { RecoveryAllowance } from "./recovery.js";
import type { ToolCallPipeline } from "./toolCallPipeline.js";
import type { WarningGate } from "./warningGate.js";

export interface ToolBatchRecoveryDecision {
  kind: "recover";
  reason: "malformed_tool_call";
  attempt: number;
  message: string;
}

export type ToolBatchDecision =
  | { kind: "next_generation" }
  | ToolBatchRecoveryDecision
  | { kind: "stop"; reason: StopReason; detail: string };

/**
 * A successful call advances the revision only when it changed at least one
 * path. `run_command` build metadata is compiler output, not implementation
 * work; a failed call can report paths without advancing the revision.
 */
function advancesRevision(
  toolName: string,
  outcome: ToolOutcome | undefined,
): boolean {
  const changedPaths = (outcome?.changedPaths ?? [])
    .filter((entry) =>
      toolName === "run_command" ? !entry.path.endsWith(".tsbuildinfo") : true,
    )
    .map((entry) => entry.path);
  return outcome?.status === "succeeded" && changedPaths.length > 0;
}

export interface ToolBatchServices {
  pipeline: ToolCallPipeline;
  warnings: WarningGate;
  recovery: RecoveryAllowance;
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
    const { pipeline, recovery, warnings } = this.services;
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

      const revisionAdvanced = advancesRevision(
        handled.request.name,
        handled.outcome,
      );

      // A revision belongs to the mutation that caused it. Every later
      // verified mutation re-runs detectors because it may repair the defect.
      if (revisionAdvanced) warnings.advanceRevision();
      if (handled.warnings?.length) warnings.open(handled.warnings, call.id);
      if (revisionAdvanced) await warnings.recheck();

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

    return { kind: "next_generation" };
  }
}
