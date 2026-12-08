/** Provider round-trip and adoption of one complete assistant response. */

import type {
  ChatMessage,
  GenerationMetrics,
  SystemPromptSourceBytes,
  ToolCall,
  ToolDefinition,
} from "@localharness/protocol";
import {
  placeReminder,
  withPlacedReminders,
  type PlacedReminder,
} from "../tailReminder.js";
import { recordReasoning } from "../reasoningRecord.js";
import { accountGenerationContext } from "./contextLedger.js";
import {
  ContextEpochController,
  type ContextEpochCheckpoint,
} from "./contextEpoch.js";
import {
  DEFAULT_MAX_TOOL_CALLS_PER_GENERATION,
  dedupeToolCalls,
  limitToolCalls,
} from "./duplicateCalls.js";
import type { OrchestratorOptions } from "./options.js";
import type { SessionCost } from "./sessionCost.js";
import { providerSafeToolCalls } from "./toolCalls.js";

type ProviderExchangeOptions = Pick<
  OrchestratorOptions,
  | "generate"
  | "contextEpoch"
  | "maxToolCallsPerGeneration"
  | "prepareProviderMessages"
  | "systemPromptSourceBytes"
  | "transcript"
  | "transcriptReasoning"
>;

export interface ProviderExchangeInput {
  tools: readonly ToolDefinition[];
  turnGeneration: number;
  tailReminder?: string;
  sessionCost: SessionCost;
  /**
   * A ceiling on this generation's calls lower than the session's, when the
   * turn has reason to take results one at a time (see turnExecution.ts).
   */
  maxToolCalls?: number;
  signal?: AbortSignal;
}

export interface ProviderExchangeResult {
  generation: number;
  finishReason: string;
  metrics?: GenerationMetrics;
  toolCalls: readonly ToolCall[];
  assistantText?: string;
}

/**
 * Own provider-facing context construction and the canonical adoption order.
 * Transport errors are deliberately returned as thrown errors: recovery and
 * stop semantics belong to the per-turn execution loop.
 */
export class ProviderExchange {
  private generation = 0;
  private readonly contextEpoch: ContextEpochController;
  private readonly reminders: PlacedReminder[] = [];
  private systemPromptSources: SystemPromptSourceBytes | undefined;

  constructor(
    private readonly options: ProviderExchangeOptions,
    private readonly history: ChatMessage[],
  ) {
    this.contextEpoch = new ContextEpochController(options.contextEpoch);
    this.systemPromptSources = options.systemPromptSourceBytes;
  }

  /** The history was replaced by a context handoff; drop index-based state. */
  historyReplaced(): void {
    this.contextEpoch.historyReplaced();
    this.reminders.length = 0;
  }

  /** A handoff composed the system prompt again: account for its new blocks. */
  systemPromptReplaced(sourceBytes: SystemPromptSourceBytes | undefined): void {
    this.systemPromptSources = sourceBytes;
  }

  /** Advance the provider projection after a verified safe checkpoint. */
  checkpointContextEpoch(
    input: Omit<ContextEpochCheckpoint, "generation">,
  ): boolean {
    const event = this.contextEpoch.checkpoint(
      { ...input, generation: this.generation },
      this.history,
    );
    if (!event) return false;
    this.options.transcript.append(event);
    return true;
  }

  async generate(input: ProviderExchangeInput): Promise<ProviderExchangeResult> {
    const epochHistory = this.contextEpoch.project(this.history);
    const providerHistory = this.options.prepareProviderMessages
      ? this.options.prepareProviderMessages(epochHistory)
      : epochHistory;
    const tools = [...input.tools];
    this.generation += 1;
    const generation = this.generation;
    placeReminder(
      this.reminders,
      input.tailReminder,
      providerHistory.length,
      generation,
    );
    const { messages, reminders } = withPlacedReminders(
      providerHistory,
      this.reminders,
    );
    this.options.transcript.append(
      accountGenerationContext({
        messages,
        tools,
        historyMessageCount: this.history.length,
        providerHistoryMessageCount: providerHistory.length,
        transientMessages: reminders,
        generation,
        turnGeneration: input.turnGeneration,
        transcriptBytesBefore: this.options.transcript.byteLength(),
        systemPromptSources: this.systemPromptSources,
      }),
    );
    input.sessionCost.bumpGeneration();

    const result = await this.options.generate(messages, tools, input.signal);
    const message = result.message;
    const deduped = dedupeToolCalls(message.tool_calls ?? []);
    const limited = limitToolCalls(
      deduped.calls,
      input.maxToolCalls ??
        this.options.maxToolCallsPerGeneration ??
        DEFAULT_MAX_TOOL_CALLS_PER_GENERATION,
    );
    const historyCalls = providerSafeToolCalls(limited.calls);
    this.history.push(
      deduped.report || limited.report || historyCalls.sanitized
        ? { ...message, tool_calls: [...historyCalls.calls] }
        : message,
    );

    // The reasoning record comes first, as the reasoning came first in the
    // stream. It is written from the result, after the message entered the
    // history unchanged: recording never alters what the model is sent next.
    const reasoningPolicy = this.options.transcriptReasoning;
    const reasoning = result.reasoning ?? message.reasoning_content;
    if (reasoningPolicy && reasoning) {
      this.options.transcript.append({
        type: "assistant_reasoning",
        generation,
        ...recordReasoning(reasoning, reasoningPolicy),
      });
    }
    const assistantText =
      typeof message.content === "string" && message.content
        ? message.content
        : undefined;
    if (assistantText) {
      this.options.transcript.append({
        type: "assistant_text",
        text: assistantText,
      });
    }
    if (result.metrics) {
      this.options.transcript.append({
        type: "generation_metrics",
        generation,
        metrics: result.metrics,
      });
    }
    if (deduped.report) {
      this.options.transcript.append({
        type: "tool_calls_deduplicated",
        ...deduped.report,
      });
    }
    if (limited.report) {
      this.options.transcript.append({
        type: "tool_calls_truncated",
        ...limited.report,
      });
    }
    input.sessionCost.add(result.metrics);

    return {
      generation,
      finishReason: result.finishReason,
      ...(result.metrics ? { metrics: result.metrics } : {}),
      toolCalls: limited.calls,
      ...(assistantText ? { assistantText } : {}),
    };
  }
}
