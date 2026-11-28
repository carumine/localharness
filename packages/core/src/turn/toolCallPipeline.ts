/**
 * Host-owned lifecycle for model-proposed tool calls.
 *
 * One pipeline converts untrusted provider arguments into transcript truth,
 * charges the loop budget, resolves policy, executes the admitted adapter,
 * verifies its postcondition and lets the host review the verified outcome.
 * Keeping the whole boundary together makes its ordering explicit without
 * coupling it to generation, recovery or completion decisions.
 */

import type {
  ChatMessage,
  PolicyDecision,
  StopReason,
  ToolAdapter,
  ToolCall,
  ToolCallRequest,
  ToolOutcome,
  WorkspaceWarning,
} from "@localharness/protocol";
import { CANCELLED_CODE } from "@localharness/protocol";
import type { BudgetRefusal, LoopBudget } from "../budget.js";
import type {
  SelfCorrectionPreparation,
  SelfCorrectionResult,
} from "../selfCorrection.js";
import { outcomeForModel } from "./messages.js";
import { projectObservations } from "./observationProjection.js";
import { failedOutcome, hostError } from "./outcomes.js";
import { capToolMessage, toolResultCapBytes } from "./resultCap.js";
import type { OrchestratorOptions, PolicyFn } from "./options.js";
import { parseToolArguments } from "./toolCalls.js";

type ToolCallPipelineOptions = Pick<
  OrchestratorOptions,
  | "beforeExecute"
  | "confirm"
  | "getContextSize"
  | "normalizeArguments"
  | "observationProjection"
  | "policy"
  | "reviewOutcome"
  | "selfCorrection"
  | "toolResultContextShare"
  | "transcript"
>;

export interface HandledToolCall {
  stop: { reason: StopReason; detail: string } | null;
  outcome?: ToolOutcome;
  request: ToolCallRequest;
  /**
   * The arguments could not be read at all — broken or truncated JSON — so no
   * tool saw the call. A tool that read its arguments and refused them also
   * answers INVALID_ARGS, and is not this.
   */
  unreadable?: true;
  /** Detector findings about a change that survived verification. */
  warnings?: readonly WorkspaceWarning[];
}

/** The first failure is quoted, not replayed: enough of it to act on. */
const MAX_QUOTED_FAILURE_CHARS = 2_000;

/**
 * What the model is told when it re-sends a call that already failed. The
 * original error leads, because it is the only part that says what to change;
 * a bare "identical call" was read as the tool being broken.
 */
function repeatedFailureMessage(name: string, refusal: BudgetRefusal): string {
  const original = refusal.original;
  const quoted =
    original === undefined
      ? "It failed the first time."
      : `It failed with ${original.code}: ` +
        (original.message.length > MAX_QUOTED_FAILURE_CHARS
          ? `${original.message.slice(0, MAX_QUOTED_FAILURE_CHARS)}…`
          : original.message);
  return (
    `not executed: this is the exact ${name} call that already failed, and no file has ` +
    `changed and no command has run since, so running it again would fail the same way ` +
    `(repetition ${refusal.repeats}). ${quoted}\n` +
    "Send a call that differs in what that error names — other arguments, or first change " +
    "the file or state it depends on. If nothing can be changed, say what is blocking you " +
    "instead of repeating the call."
  );
}

const defaultPolicy: PolicyFn = (_request, spec) =>
  spec?.readonly
    ? { ruling: "allowed", reason: "readonly tool" }
    : { ruling: "needs_confirmation", reason: "mutating tool" };

export class ToolCallPipeline {
  constructor(
    private readonly options: ToolCallPipelineOptions,
    private readonly budget: LoopBudget,
    private readonly toolsByName: ReadonlyMap<string, ToolAdapter>,
    private readonly history: ChatMessage[],
  ) {}

  /**
   * Convert one untrusted model tool call into transcript truth. Parsing and
   * narrowly scoped normalization happen before the proposal is recorded;
   * budget is charged before dispatch; unknown tools and malformed arguments
   * become ordinary failed outcomes that the model can see and reason about.
   */
  async handle(
    callId: string,
    name: string,
    rawArguments: string,
    signal?: AbortSignal,
  ): Promise<HandledToolCall> {
    const { transcript } = this.options;

    const parsed = parseToolArguments(rawArguments);
    let args = parsed.arguments;
    let parseError = parsed.error;
    if (!parseError && this.options.normalizeArguments) {
      try {
        args = await this.options.normalizeArguments(name, args);
      } catch (error) {
        parseError = `arguments could not be normalized safely: ${String(error)}`;
      }
    }

    const request: ToolCallRequest = { callId, name, arguments: args };
    transcript.append({ type: "tool_call_proposed", request });

    // Budget runs before policy/execution and counts malformed and unknown
    // calls too. Unknown tools are charged conservatively as mutating.
    const spec = this.toolsByName.get(name)?.spec;
    const violation = this.budget.checkBeforeCall(
      name,
      JSON.stringify(args),
      spec?.readonly === true,
      // A terminal, an MCP server, the network: their answer is not a function
      // of the workspace, so a failed one is run again rather than refused.
      spec?.category !== undefined,
    );
    if (violation !== null && "refusal" in violation) {
      // Answered, not executed, and the turn goes on: the model is told what
      // the first attempt was told, which is the one thing that can make the
      // next call a different one.
      const outcome = failedOutcome(
        "REPEATED_FAILED_CALL",
        repeatedFailureMessage(name, violation),
      );
      transcript.append({ type: "tool_call_finished", callId, outcome });
      this.history.push({
        role: "tool",
        tool_call_id: callId,
        content: outcomeForModel(outcome),
      });
      return { stop: this.budget.recordOutcome(false), outcome, request };
    }
    if (violation) {
      this.finishWithoutExecution(callId, "BUDGET_STOPPED", violation.detail);
      return { stop: violation, request };
    }

    const adapter = this.toolsByName.get(name);
    const execution = parseError
      ? { outcome: failedOutcome("INVALID_ARGS", parseError) }
      : !adapter
        ? { outcome: failedOutcome("UNKNOWN_TOOL", `no tool named "${name}"`) }
        : await this.decideAndExecute(request, adapter, signal);
    const { outcome, diagnostics, warnings } = execution;

    // The transcript records the complete outcome first, so the compaction
    // below can only ever narrow what the PROVIDER sees; the audit log and a
    // human reading it keep every byte the tool produced.
    transcript.append({ type: "tool_call_finished", callId, outcome });
    const projection = projectObservations(
      outcome,
      name,
      this.options.observationProjection,
    );
    if (projection) {
      transcript.append({
        type: "observation_projected",
        callId,
        tool: name,
        sources: [...projection.sources],
        budgetBytes:
          this.options.observationProjection?.budgetsByTool[name] ?? 0,
        originalBytes: projection.originalBytes,
        projectedBytes: projection.projectedBytes,
        reclaimedBytes: projection.reclaimedBytes,
        elidedLines: projection.elidedLines,
      });
    }
    // Last, and for every tool and status: no single result may take more
    // than its share of the window (see resultCap.ts). The projection above
    // is a per-tool choice of the profile; this is the bound nobody chose.
    const content = outcomeForModel(outcome, projection);
    const capBytes = toolResultCapBytes(
      this.options.getContextSize?.(),
      this.options.toolResultContextShare,
    );
    const capped =
      capBytes === undefined ? undefined : capToolMessage(content, capBytes, name);
    if (capped && capBytes !== undefined) {
      transcript.append({
        type: "tool_result_capped",
        callId,
        tool: name,
        reason: "context_share",
        capBytes,
        originalBytes: capped.originalBytes,
        cappedBytes: capped.cappedBytes,
      });
    }
    this.history.push({
      role: "tool",
      tool_call_id: callId,
      content: capped?.content ?? content,
    });
    if (diagnostics) {
      transcript.append({
        type: "change_diagnostics",
        callId,
        ...diagnostics,
      });
      if (diagnostics.message) {
        this.history.push({ role: "user", content: diagnostics.message });
      }
    }

    return {
      stop: this.budget.recordOutcome(
        outcome.status === "succeeded",
        outcome.status === "succeeded" && outcome.changedPaths.length > 0,
        {
          pathsChanged: outcome.changedPaths.length > 0,
          ...(outcome.status === "succeeded"
            ? {}
            : { failure: { code: outcome.error.code, message: outcome.error.message } }),
        },
      ),
      outcome,
      request,
      ...(parseError ? { unreadable: true as const } : {}),
      ...(warnings ? { warnings } : {}),
    };
  }

  /**
   * Close a pressure-stopped batch without leaving unanswered provider calls.
   * Cost pressure may finish readonly calls; context pressure executes none.
   */
  async settleUnderPressure(
    calls: readonly ToolCall[],
    reason: StopReason,
    signal?: AbortSignal,
  ): Promise<void> {
    if (reason !== "budget_cost") {
      this.cancelRemaining(calls, reason);
      return;
    }
    for (const call of calls) {
      const readonly =
        this.toolsByName.get(call.function.name)?.spec.readonly === true;
      if (!readonly) {
        this.cancelRemaining([call], reason);
        continue;
      }
      // The turn already ends for pressure, so a nested stop cannot replace
      // that authoritative reason.
      await this.handle(
        call.id,
        call.function.name,
        call.function.arguments,
        signal,
      );
    }
  }

  /** Close provider siblings that the host will never dispatch. */
  cancelRemaining(calls: readonly ToolCall[], reason: StopReason): void {
    for (const call of calls) {
      const { arguments: args } = parseToolArguments(call.function.arguments);
      this.options.transcript.append({
        type: "tool_call_proposed",
        request: { callId: call.id, name: call.function.name, arguments: args },
      });
      this.finishWithoutExecution(
        call.id,
        "TURN_STOPPED",
        `not executed: the host stopped the turn (${reason})`,
      );
    }
  }

  /** Execute the admitted adapter, verify reality and apply host review. */
  private async decideAndExecute(
    request: ToolCallRequest,
    adapter: ToolAdapter,
    signal?: AbortSignal,
  ): Promise<{
    outcome: ToolOutcome;
    diagnostics?: SelfCorrectionResult;
    warnings?: readonly WorkspaceWarning[];
  }> {
    const decision = await this.admit(request, adapter);
    if (decision.ruling === "denied") {
      return {
        outcome: {
          status: "cancelled",
          observations: [],
          changedPaths: [],
          error: hostError("POLICY_DENIED", decision.reason),
        },
      };
    }

    let diagnosticPreparation: SelfCorrectionPreparation | undefined;
    if (this.options.selfCorrection) {
      try {
        diagnosticPreparation = await this.options.selfCorrection.prepare(
          request,
          adapter.spec,
        );
      } catch {
        // Semantic checking is additive and cannot block mechanical safety.
      }
    }

    let prepared: unknown;
    if (this.options.beforeExecute) {
      try {
        prepared = await this.options.beforeExecute(request, adapter.spec);
      } catch (error) {
        return {
          outcome: failedOutcome(
            "PREPARE_FAILED",
            `could not prepare reversible execution: ${String(error)}`,
          ),
        };
      }
    }

    this.options.transcript.append({
      type: "tool_call_started",
      callId: request.callId,
    });
    const raw = await adapter.execute(request.arguments, { signal });

    let outcome: ToolOutcome;
    if (raw.error) {
      outcome = {
        status: raw.error.code === CANCELLED_CODE ? "cancelled" : "failed",
        observations: raw.observations,
        changedPaths: raw.changedPaths,
        ...(raw.changedPathsOrigin === undefined ? {} : { changedPathsOrigin: raw.changedPathsOrigin }),
        error: raw.error,
      };
    } else {
      const verification = await adapter.verify(request.arguments, raw);
      outcome =
        verification.status === "success"
          ? {
              status: "succeeded",
              observations: raw.observations,
              changedPaths: raw.changedPaths,
        ...(raw.changedPathsOrigin === undefined ? {} : { changedPathsOrigin: raw.changedPathsOrigin }),
              verification,
            }
          : {
              status: "failed",
              observations: raw.observations,
              changedPaths: raw.changedPaths,
        ...(raw.changedPathsOrigin === undefined ? {} : { changedPathsOrigin: raw.changedPathsOrigin }),
              error: hostError("VERIFY_FAILED", verification.details),
            };
    }

    let finalOutcome = outcome;
    if (this.options.reviewOutcome) {
      try {
        finalOutcome = await this.options.reviewOutcome(
          request,
          adapter.spec,
          outcome,
          prepared,
          raw,
        );
      } catch (error) {
        finalOutcome = {
          status: "failed",
          observations: raw.observations,
          changedPaths: raw.changedPaths,
        ...(raw.changedPathsOrigin === undefined ? {} : { changedPathsOrigin: raw.changedPathsOrigin }),
          error: hostError(
            "REVIEW_FAILED",
            `post-execution review failed: ${String(error)}`,
          ),
        };
      }
    }

    let diagnostics: SelfCorrectionResult | undefined;
    if (this.options.selfCorrection) {
      try {
        diagnostics = await this.options.selfCorrection.inspect(
          request,
          adapter.spec,
          finalOutcome,
          diagnosticPreparation,
        );
      } catch (error) {
        diagnostics = {
          status: "unavailable",
          files: [],
          diagnostics: [],
          detail: `diagnostic check failed: ${String(error)}`,
          maxAttempts: 0,
        };
      }
    }

    const warnings =
      finalOutcome.status === "succeeded" ? raw.warnings : undefined;
    return {
      outcome: finalOutcome,
      ...(diagnostics ? { diagnostics } : {}),
      ...(warnings?.length ? { warnings } : {}),
    };
  }

  /** Resolve policy and optional human confirmation before any side effect. */
  private async admit(
    request: ToolCallRequest,
    adapter: ToolAdapter,
  ): Promise<PolicyDecision> {
    const { transcript, policy = defaultPolicy, confirm } = this.options;
    let decision = await policy(request, adapter.spec);
    if (decision.ruling === "needs_confirmation") {
      const approved = confirm ? await confirm(request, adapter.spec) : false;
      decision = approved
        ? { ruling: "allowed", reason: `${decision.reason}; user confirmed` }
        : { ruling: "denied", reason: `${decision.reason}; user declined` };
    }
    transcript.append({
      type: "tool_call_policy",
      callId: request.callId,
      decision,
    });
    return decision;
  }

  /** Record an outcome for a proposed call that execution will never start. */
  private finishWithoutExecution(
    callId: string,
    code: string,
    message: string,
  ): void {
    const outcome: ToolOutcome = {
      status: "cancelled",
      observations: [],
      changedPaths: [],
      error: { code, message },
    };
    this.options.transcript.append({
      type: "tool_call_finished",
      callId,
      outcome,
    });
    this.history.push({
      role: "tool",
      tool_call_id: callId,
      content: outcomeForModel(outcome),
    });
  }
}
