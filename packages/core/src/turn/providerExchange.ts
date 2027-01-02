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
  DEFAULT_MAX_TOOL_CALLS_PER_GENERATION,
  dedupeToolCalls,
  limitToolCalls,
} from "./duplicateCalls.js";
import {
  isCopiedReasoningAnswer,
  REASONING_COPY_HISTORY_GENERATIONS,
} from "./copiedReasoning.js";
import type { OrchestratorOptions } from "./options.js";
import type { SessionCost } from "./sessionCost.js";
import { providerSafeToolCalls } from "./toolCalls.js";

type ProviderExchangeOptions = Pick<
  OrchestratorOptions,
  | "generate"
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
  /** True when the visible answer was discarded as copied reasoning. */
  copiedReasoning?: boolean;
}

/**
 * Own provider-facing context construction and the canonical adoption order.
 * Transport errors are deliberately returned as thrown errors: recovery and
 * stop semantics belong to the per-turn execution loop.
 */
export class ProviderExchange {
  private generation = 0;
  private readonly reminders: PlacedReminder[] = [];
  private recentReasoning: (string | undefined)[] = [];
  private systemPromptSources: SystemPromptSourceBytes | undefined;

  constructor(
    private readonly options: ProviderExchangeOptions,
    private readonly history: ChatMessage[],
  ) {
    this.systemPromptSources = options.systemPromptSourceBytes;
  }

  /** Start a human turn with no reasoning from an earlier turn. */
  beginTurn(): void {
    this.recentReasoning.length = 0;
  }

  /** The history was replaced by a context handoff; drop index-based reminders. */
  resetReminders(): void {
    this.reminders.length = 0;
  }

  /** A handoff composed the system prompt again: account for its new blocks. */
  systemPromptReplaced(sourceBytes: SystemPromptSourceBytes | undefined): void {
    this.systemPromptSources = sourceBytes;
  }

  async generate(input: ProviderExchangeInput): Promise<ProviderExchangeResult> {
    const providerHistory = this.options.prepareProviderMessages
      ? this.options.prepareProviderMessages(this.history)
      : this.history;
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
    const reasoning = result.reasoning ?? message.reasoning_content;
    const assistantText =
      typeof message.content === "string" && message.content
        ? message.content
        : undefined;
    const copiedReasoning = isCopiedReasoningAnswer({
      answer: assistantText,
      reasoning,
      previousReasoning: this.recentReasoning,
      hasToolCalls: (message.tool_calls?.length ?? 0) > 0,
    });

    // Keep one reasoning slot per completed generation, including generations
    // without readable reasoning. A discarded answer still participates in
    // the next check, but its visible text never enters canonical history.
    this.recentReasoning.push(reasoning);
    if (this.recentReasoning.length > REASONING_COPY_HISTORY_GENERATIONS) {
      this.recentReasoning.shift();
    }
    if (!copiedReasoning) {
      this.history.push(
        deduped.report || limited.report || historyCalls.sanitized
          ? { ...message, tool_calls: [...historyCalls.calls] }
          : message,
      );
    }

    // The reasoning record comes first, as the reasoning came first in the
    // stream. For a discarded answer it remains audit-only: replay ignores
    // reasoning and no assistant_text event is emitted for the copied text.
    const reasoningPolicy = this.options.transcriptReasoning;
    if (reasoningPolicy && reasoning) {
      this.options.transcript.append({
        type: "assistant_reasoning",
        generation,
        ...recordReasoning(reasoning, reasoningPolicy),
      });
    }
    if (assistantText && !copiedReasoning) {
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
      ...(assistantText && !copiedReasoning ? { assistantText } : {}),
      ...(copiedReasoning ? { copiedReasoning: true } : {}),
    };
  }
}
