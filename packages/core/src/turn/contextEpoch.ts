/** Deterministic reasoning-only epochs for the provider-bound history. */

import type {
  ChatMessage,
  ContextEpochEvent,
  GenerationMetrics,
} from "@localharness/protocol";
import { utf8Bytes } from "../bytes.js";
import { CONTEXT_STOP_RATIO, contextUsage } from "./context.js";
import type { ContextEpochPolicy } from "./options.js";

export const CONTEXT_EPOCH_MIN_TRIGGER_RATIO = 0.9;
const DEFAULT_MINIMUM_GENERATION = 2;
// Rewriting an old prefix invalidates the provider's reusable KV suffix. The
// GPU A/Bs showed that early or repeated epochs pay a large re-prefill cost.
// Sixty-four keeps this an emergency capacity valve, not a periodic rewrite.
const DEFAULT_MINIMUM_GENERATION_GAP = 64;

export interface ContextEpochCheckpoint {
  generation: number;
  metrics?: GenerationMetrics;
  contextSize?: number;
  safe: boolean;
}

function providerBytes(history: readonly ChatMessage[]): number {
  return utf8Bytes(JSON.stringify(history));
}

function projectHistory(
  history: readonly ChatMessage[],
  reasoningCutoff: number,
): ChatMessage[] {
  if (reasoningCutoff === 0) return [...history];
  return history.map((message, index) => {
    if (index >= reasoningCutoff || message.reasoning_content === undefined) {
      return message;
    }
    const { reasoning_content: _reasoning, ...projected } = message;
    return projected;
  });
}

/**
 * Own only provider projection state. Canonical messages remain append-only;
 * an epoch removes historical reasoning only when the session is close to the
 * hard context stop and the exact provider-view reclaim is worth a KV reset.
 */
export class ContextEpochController {
  private epoch = 0;
  private reasoningCutoff = 0;
  private lastEpochGeneration: number | undefined;

  constructor(private readonly policy: ContextEpochPolicy | undefined) {
    if (!policy) return;
    if (
      policy.triggerRatio < CONTEXT_EPOCH_MIN_TRIGGER_RATIO ||
      policy.triggerRatio >= CONTEXT_STOP_RATIO
    ) {
      throw new Error(
        `contextEpoch.triggerRatio must be >= ${CONTEXT_EPOCH_MIN_TRIGGER_RATIO} and < ${CONTEXT_STOP_RATIO}`,
      );
    }
    if (
      !Number.isInteger(policy.minimumReclaimBytes) ||
      policy.minimumReclaimBytes < 1
    ) {
      throw new Error(
        "contextEpoch.minimumReclaimBytes must be a positive integer",
      );
    }
    for (const [name, value] of [
      ["minimumGeneration", policy.minimumGeneration],
      ["minimumGenerationGap", policy.minimumGenerationGap],
    ] as const) {
      if (value !== undefined && (!Number.isInteger(value) || value < 1)) {
        throw new Error(`contextEpoch.${name} must be a positive integer`);
      }
    }
  }

  /**
   * Forget the cutoff after the history was replaced by a handoff: it indexes
   * messages that no longer exist, and applied to the new history it would
   * strip reasoning from messages no epoch ever covered.
   */
  historyReplaced(): void {
    this.reasoningCutoff = 0;
    this.lastEpochGeneration = undefined;
  }

  /** Return a detached provider view without mutating canonical history. */
  project(history: readonly ChatMessage[]): ChatMessage[] {
    return projectHistory(history, this.reasoningCutoff);
  }

  /** Advance only at an evidence-backed emergency checkpoint. */
  checkpoint(
    input: ContextEpochCheckpoint,
    history: readonly ChatMessage[],
  ): Omit<ContextEpochEvent, "seq" | "timestamp"> | undefined {
    const policy = this.policy;
    if (!policy || !input.safe) return undefined;
    const minimumGeneration =
      policy.minimumGeneration ?? DEFAULT_MINIMUM_GENERATION;
    if (input.generation < minimumGeneration) return undefined;
    const minimumGap =
      policy.minimumGenerationGap ?? DEFAULT_MINIMUM_GENERATION_GAP;
    if (
      this.lastEpochGeneration !== undefined &&
      input.generation - this.lastEpochGeneration < minimumGap
    ) {
      return undefined;
    }
    const usage = contextUsage(input.metrics, input.contextSize);
    if (
      !usage ||
      !input.contextSize ||
      usage.used < input.contextSize * policy.triggerRatio
    ) {
      return undefined;
    }

    let reasoningMessagesRemoved = 0;
    let reasoningBytesRemoved = 0;
    for (let index = this.reasoningCutoff; index < history.length; index += 1) {
      const reasoning = history[index]?.reasoning_content;
      if (reasoning === undefined) continue;
      reasoningMessagesRemoved += 1;
      reasoningBytesRemoved += utf8Bytes(reasoning);
    }
    if (reasoningMessagesRemoved === 0) return undefined;

    const beforeBytes = providerBytes(this.project(history));
    const nextReasoningCutoff = history.length;
    const reclaimedContextBytes =
      beforeBytes - providerBytes(projectHistory(history, nextReasoningCutoff));
    if (reclaimedContextBytes < policy.minimumReclaimBytes) return undefined;

    this.epoch += 1;
    this.reasoningCutoff = nextReasoningCutoff;
    this.lastEpochGeneration = input.generation;
    return {
      type: "context_epoch",
      epoch: this.epoch,
      generation: input.generation,
      reason: "context_pressure",
      reasoningCutoffMessageCount: this.reasoningCutoff,
      reasoningMessagesRemoved,
      reasoningBytesRemoved,
      reclaimedContextBytes,
      minimumReclaimBytes: policy.minimumReclaimBytes,
      promptTokens: input.metrics?.promptTokens ?? 0,
      completionTokens: input.metrics?.completionTokens ?? 0,
      contextSize: input.contextSize,
      usedTokens: usage.used,
      triggerRatio: policy.triggerRatio,
    };
  }
}
