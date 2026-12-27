/**
 * Shared projection from the session transcript to RunEventV1.
 *
 * The interactive VS Code adapter and the headless CLI deliberately keep
 * their own rendering and approval UX. They must not keep their own event
 * semantics, though: this mapper is the single translation boundary.
 */

import type { TranscriptEvent } from "@localharness/protocol";
import type {
  RunEventBuffer,
  RunEventPayload,
  RunMentionSummary,
} from "@localharness/protocol";

export interface RunProjectionState {
  generation: number;
  currentGenerationId: string;
  /** Mention metadata for the next user message; consumed by the projection. */
  nextUserMessageMentions?: RunMentionSummary;
  /** True when a call was denied or an approval was refused. */
  policyDenied: boolean;
  /** Headless adapters fail closed when an asking policy cannot be approved. */
  failClosedApprovals: boolean;
  /** A completed tool reported failed verification; success is then impossible. */
  mutationVerificationFailed: boolean;
  /**
   * A tool that OBSERVES the changed paths failed, leaving some behind.
   *
   * Kept separate from `mutationVerificationFailed` because the two say
   * different things to whoever reads an exit code: 15 means "suspect the
   * workspace", 14 means "a tool failed". A red test that writes a temporary
   * file is the second, and reporting it as the first sends people looking for
   * damage that is not there.
   */
  toolFailedWithChanges: boolean;
  toolsByCall: Map<string, string>;
  pendingApprovals: Set<string>;
  startedCalls: Set<string>;
  /**
   * Provider call id → the id this run's contract uses.
   *
   * A provider is free to number its tool calls per response, and llama.cpp's
   * OpenAI-compatible server does exactly that: two generations each calling
   * one tool both say `call_0`. RunEventV1 needs ids unique across the whole
   * run — a second `call_0` reads as the same call proposed twice — so the
   * contract scopes the provider's id to the generation that produced it.
   * The mapping is recorded when the call is proposed and reused by every
   * later event about it, because the generation counter has usually moved on
   * by the time the call finishes.
   */
  contractCallIds: Map<string, string>;
}

export function createRunProjectionState(options: { failClosedApprovals?: boolean } = {}): RunProjectionState {
  return {
    generation: 0,
    currentGenerationId: "generation-1",
    policyDenied: false,
    failClosedApprovals: options.failClosedApprovals ?? false,
    mutationVerificationFailed: false,
    toolFailedWithChanges: false,
    toolsByCall: new Map(),
    pendingApprovals: new Set(),
    startedCalls: new Set(),
    contractCallIds: new Map(),
  };
}

function append<T extends Parameters<RunEventBuffer["append"]>[0]>(
  stream: RunEventBuffer,
  type: T,
  payload: RunEventPayload<T>,
): void {
  stream.append(type, payload);
}

/**
 * The id this run uses for a provider call. Recorded at proposal; every later
 * event about the same call looks it up rather than recomputing it, since the
 * generation counter has moved on by then. A lookup miss falls back to the
 * provider id, which is wrong-ish but never silently drops the event.
 */
function contractCallId(state: RunProjectionState, providerCallId: string): string {
  return state.contractCallIds.get(providerCallId) ?? providerCallId;
}

/** Project one internal transcript event; run_started/run_finished are host-owned. */
export function projectTranscriptEvent(
  event: TranscriptEvent,
  stream: RunEventBuffer,
  state: RunProjectionState,
): void {
  switch (event.type) {
    case "user_message": {
      const mentions = state.nextUserMessageMentions;
      state.nextUserMessageMentions = undefined;
      append(stream, "message", {
        role: "user",
        text: event.text,
        ...(mentions ? { mentions } : {}),
      });
      break;
    }
    case "assistant_text":
      append(stream, "message", {
        role: "assistant",
        text: event.text,
        generationId: state.currentGenerationId,
      });
      break;
    case "assistant_reasoning":
      // The event names its own generation, so the answer that follows it is
      // attributed to the same one (without it, an answer is written before
      // its generation's metrics and carries the previous id).
      state.generation = event.generation;
      state.currentGenerationId = `generation-${event.generation}`;
      append(stream, "reasoning", {
        generationId: state.currentGenerationId,
        generation: event.generation,
        text: event.text,
        originalBytes: event.originalBytes,
        truncated: event.truncated,
        redactions: event.redactions,
      });
      break;
    case "generation_metrics": {
      state.generation = event.generation ?? state.generation + 1;
      state.currentGenerationId = `generation-${state.generation}`;
      append(stream, "generation_metrics", {
        generationId: state.currentGenerationId,
        generation: state.generation,
        metrics: event.metrics,
      });
      break;
    }
    case "tool_call_proposed": {
      const callId = `${state.currentGenerationId}/${event.request.callId}`;
      state.contractCallIds.set(event.request.callId, callId);
      state.toolsByCall.set(callId, event.request.name);
      append(stream, "tool_proposed", {
        generationId: state.currentGenerationId,
        callId,
        tool: event.request.name,
        arguments: event.request.arguments,
      });
      break;
    }
    case "tool_call_policy": {
      const callId = contractCallId(state, event.callId);
      state.policyDenied ||= event.decision.ruling === "denied" ||
        (event.decision.ruling === "needs_confirmation" && state.failClosedApprovals);
      append(stream, "tool_policy", {
        callId,
        ruling:
          event.decision.ruling === "needs_confirmation"
            ? "ask"
            : event.decision.ruling === "allowed"
              ? "allowed"
              : "denied",
        reason: event.decision.reason,
      });
      if (event.decision.ruling === "needs_confirmation") {
        state.pendingApprovals.add(callId);
        append(stream, "approval_requested", {
          callId,
          tool: state.toolsByCall.get(callId) ?? "unknown",
        });
      }
      break;
    }
    case "tool_call_started": {
      const callId = contractCallId(state, event.callId);
      if (state.pendingApprovals.delete(callId)) {
        append(stream, "approval_resolved", { callId, decision: "approved" });
      }
      state.startedCalls.add(callId);
      append(stream, "tool_started", { callId });
      break;
    }
    case "tool_call_finished": {
      const callId = contractCallId(state, event.callId);
      if (!state.startedCalls.has(callId) && state.pendingApprovals.delete(callId)) {
        append(stream, "approval_resolved", {
          callId,
          decision: event.outcome.status === "cancelled" ? "cancelled" : "denied",
        });
      }
      append(stream, "tool_finished", {
        callId,
        outcome: event.outcome,
      });
      if (event.outcome.changedPaths.length === 0) break;
      const transactionId = `call-${callId}`;
      const paths = event.outcome.changedPaths.map((change) => change.path);
      append(stream, "mutation_applied", {
        callId,
        transactionId,
        paths,
      });
      append(stream, "mutation_verified", {
        callId,
        transactionId,
        status:
          event.outcome.status === "succeeded"
            ? event.outcome.verification.status
            : "failure",
        paths,
        detail:
          event.outcome.status === "succeeded"
            ? event.outcome.verification.details
            : event.outcome.error.message,
      });
      if (event.outcome.status !== "succeeded" || event.outcome.verification.status !== "success") {
        // Which failure this is — a fact about the workspace or a fact about
        // the command.
        //
        // A tool that DECLARES the paths (write_file, edit_file) and fails
        // may have left the workspace half-done: that is an unverified
        // mutation, exit 15, and the reader must suspect the files.
        //
        // A tool that OBSERVES them (run_command) promised nothing about them.
        // Its failure is the command exiting non-zero: exit 14, "tool or turn
        // failed". A red test writing a temporary file used to report exit 15
        // and send people looking for damage that was not there.
        if (event.outcome.changedPathsOrigin === "observed") {
          state.toolFailedWithChanges = true;
        } else {
          state.mutationVerificationFailed = true;
        }
      }
      break;
    }
    case "context_handoff":
      append(stream, "context_handoff", {
        handoff: event.handoff,
        reason: event.reason,
        style: event.style ?? "handoff",
        usedTokens: event.usedTokens,
        contextSize: event.contextSize,
        removedMessages: event.removedMessages,
        removedBytes: event.removedBytes,
        text: event.message,
      });
      break;
    default:
      // Context ledgers, warnings and UI-only plan events stay in the durable
      // session transcript but are not part of the minimal run contract yet.
      break;
  }
}
