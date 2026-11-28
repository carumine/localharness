/**
 * Context-window pressure, read off the provider's own usage numbers.
 *
 * The host warns the model as the window fills and stops the turn before the
 * next generation would overflow n_ctx — past that point llama-server truncates
 * or rejects in ways the model cannot see.
 *
 * History compaction (eliding old tool outputs, digesting the oldest span) was
 * removed. It fired in 16 of 106 recorded runs and 13 of those
 * were the one task that never passes, whose failure mode is exactly what
 * elision would produce: a patch anchored on remembered content instead of
 * observed content, rejected for context mismatch, retried. It had no dedicated
 * unit tests, and the project keeps only what is known to work.
 */

import type { GenerationMetrics } from "@localharness/protocol";

export const CONTEXT_STOP_RATIO = 0.95;


/**
 * Occupancy implied by the last generation, or undefined when there is no
 * evidence to act on (n_ctx was never probed, or the server reported no usage).
 */
export function contextUsage(
  metrics: GenerationMetrics | undefined,
  contextSize: number | undefined,
): { used: number; percent: number } | undefined {
  const promptTokens = metrics?.promptTokens;
  if (!contextSize || contextSize <= 0 || promptTokens === undefined) {
    return undefined;
  }
  const used = promptTokens + (metrics?.completionTokens ?? 0);
  return { used, percent: Math.round((used / contextSize) * 100) };
}

/*
 * CONTEXT_WARN_RATIO and CONTEXT_WARN_MIN_TOKENS were REMOVED together with
 * the context warning they governed. The second was
 * 1,000,000 tokens, a value no window in use reaches: a threshold disguised as
 * a switch, declaring a behaviour that never happened. CONTEXT_STOP_RATIO
 * remains, and it really does stop the turn.
 */
