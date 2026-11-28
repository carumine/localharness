/**
 * Metrics assembly for one generation. Server-reported numbers win
 * (llama-server sends a `timings` object in the final stream chunk);
 * wall-clock measurements fill the gaps.
 */

import type { GenerationMetrics, MessageUsage } from "@localharness/protocol";

/** llama-server `timings` payload (loosely typed on purpose). */
export interface ServerTimings {
  /** Prompt tokens reused from the server cache (not included in prompt_n). */
  cache_n?: number;
  prompt_n?: number;
  prompt_ms?: number;
  prompt_per_second?: number;
  predicted_n?: number;
  predicted_ms?: number;
  predicted_per_second?: number;
}

export interface WallClock {
  startMs: number;
  /** Timestamp of the first streamed delta, if any arrived. */
  firstTokenAtMs?: number;
  endMs: number;
}

/**
 * Reconcile OpenAI usage, llama-server timings and local wall-clock samples.
 * Server token counts are preferred because they know cache reuse and template
 * expansion; wall time fills only missing performance fields. Keeping this
 * precedence explicit avoids presenting estimated numbers as server facts.
 */
export function computeMetrics(
  usage: MessageUsage | undefined,
  timings: ServerTimings | undefined,
  wall: WallClock,
): GenerationMetrics {
  const timedPromptTokens =
    timings?.prompt_n !== undefined
      ? timings.prompt_n + (timings.cache_n ?? 0)
      : undefined;
  const promptTokens = usage?.prompt_tokens ?? timedPromptTokens;
  const completionTokens = usage?.completion_tokens ?? timings?.predicted_n;
  const totalTokens =
    usage?.total_tokens ??
    (promptTokens !== undefined && completionTokens !== undefined
      ? promptTokens + completionTokens
      : undefined);
  const usageCachedTokens = usage?.prompt_tokens_details?.cached_tokens;
  const reportedCacheTokens = timings?.cache_n ?? usageCachedTokens;
  const cachedPromptTokens =
    typeof reportedCacheTokens === "number" &&
    Number.isSafeInteger(reportedCacheTokens) &&
    reportedCacheTokens >= 0
      ? reportedCacheTokens
      : undefined;
  const modelTimeMs =
    timings?.prompt_ms !== undefined && timings.predicted_ms !== undefined
      ? timings.prompt_ms + timings.predicted_ms
      : undefined;

  const elapsedMs = wall.endMs - wall.startMs;
  const firstTokenMs =
    wall.firstTokenAtMs !== undefined
      ? wall.firstTokenAtMs - wall.startMs
      : undefined;

  // Wall-clock decode speed: tokens produced since the first token arrived.
  const decodeWindowMs =
    wall.endMs - (wall.firstTokenAtMs ?? wall.startMs);
  const fallbackSpeed =
    completionTokens !== undefined && decodeWindowMs > 0
      ? (completionTokens / decodeWindowMs) * 1000
      : undefined;

  return {
    promptTokens,
    completionTokens,
    totalTokens,
    tokensPerSecond: timings?.predicted_per_second ?? fallbackSpeed,
    promptTokensPerSecond: timings?.prompt_per_second,
    firstTokenMs,
    elapsedMs,
    ...(modelTimeMs !== undefined ? { modelTimeMs } : {}),
    // Both fields report prefix reuse. Native tokens_cached can mean final
    // slot occupancy, so it must not be used as a fallback.
    ...(cachedPromptTokens !== undefined ? { cachedPromptTokens } : {}),
    ...(timings?.prompt_n !== undefined ? { processedPromptTokens: timings.prompt_n } : {}),
  };
}
