/**
 * Metrics assembly: server-reported timings win, wall-clock fills the gaps.
 */

import { describe, expect, it } from "vitest";
import { computeMetrics } from "../src/metrics.js";

describe("computeMetrics", () => {
  it("reads reported ik/OpenAI prefix reuse without deriving it from prompt totals", () => {
    const metrics = computeMetrics(
      { prompt_tokens: 500, completion_tokens: 10, total_tokens: 510,
        prompt_tokens_details: { cached_tokens: 480 } },
      { prompt_n: 20 }, { startMs: 0, endMs: 1000 },
    );
    expect(metrics.cachedPromptTokens).toBe(480);
    expect(metrics.processedPromptTokens).toBe(20);
  });

  it("preserves an explicit zero cache count", () => {
    const metrics = computeMetrics(
      { prompt_tokens: 500, completion_tokens: 10, total_tokens: 510,
        prompt_tokens_details: { cached_tokens: 0 } },
      undefined, { startMs: 0, endMs: 1000 },
    );
    expect(metrics.cachedPromptTokens).toBe(0);
    expect(metrics.processedPromptTokens).toBeUndefined();
  });

  it("prefers native cache timing when both formats are present", () => {
    const metrics = computeMetrics(
      { prompt_tokens: 500, completion_tokens: 10, total_tokens: 510,
        prompt_tokens_details: { cached_tokens: 480 } },
      { cache_n: 470, prompt_n: 30 }, { startMs: 0, endMs: 1000 },
    );
    expect(metrics.cachedPromptTokens).toBe(470);
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid reported cache count %s", (cached) => {
      const metrics = computeMetrics(
        { prompt_tokens: 500, completion_tokens: 10, total_tokens: 510,
          prompt_tokens_details: { cached_tokens: cached } },
        undefined, { startMs: 0, endMs: 1000 },
      );
      expect(metrics.cachedPromptTokens).toBeUndefined();
    },
  );
  it("prefers server timings for speed and usage for token counts", () => {
    const metrics = computeMetrics(
      { prompt_tokens: 500, completion_tokens: 100, total_tokens: 600 },
      {
        prompt_ms: 500,
        predicted_ms: 2_500,
        predicted_per_second: 34.5,
        prompt_per_second: 900,
      },
      { startMs: 1_000, firstTokenAtMs: 1_400, endMs: 4_000 },
    );
    expect(metrics.promptTokens).toBe(500);
    expect(metrics.completionTokens).toBe(100);
    expect(metrics.totalTokens).toBe(600);
    expect(metrics.cachedPromptTokens).toBeUndefined();
    expect(metrics.processedPromptTokens).toBeUndefined();
    expect(metrics.tokensPerSecond).toBe(34.5);
    expect(metrics.promptTokensPerSecond).toBe(900);
    expect(metrics.firstTokenMs).toBe(400);
    expect(metrics.elapsedMs).toBe(3_000);
    expect(metrics.modelTimeMs).toBe(3_000);
  });

  it("keeps model time unknown when the server clock is partial", () => {
    const metrics = computeMetrics(
      { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      { prompt_ms: 20 },
      { startMs: 0, endMs: 100 },
    );
    expect(metrics.elapsedMs).toBe(100);
    expect(metrics.modelTimeMs).toBeUndefined();
  });

  it("falls back to wall-clock decode speed when timings are missing", () => {
    const metrics = computeMetrics(
      { prompt_tokens: 10, completion_tokens: 50, total_tokens: 60 },
      undefined,
      { startMs: 0, firstTokenAtMs: 1_000, endMs: 3_000 },
    );
    // 50 tokens over the 2s decode window.
    expect(metrics.tokensPerSecond).toBe(25);
  });

  it("derives token counts from timings when usage is absent", () => {
    const metrics = computeMetrics(
      undefined,
      { cache_n: 150, prompt_n: 50, predicted_n: 40 },
      { startMs: 0, endMs: 1_000 },
    );
    expect(metrics.promptTokens).toBe(200);
    expect(metrics.cachedPromptTokens).toBe(150);
    expect(metrics.processedPromptTokens).toBe(50);
    expect(metrics.completionTokens).toBe(40);
    expect(metrics.totalTokens).toBe(240);
  });

  it("keeps cache reuse separate even when usage supplies prompt totals", () => {
    const metrics = computeMetrics(
      { prompt_tokens: 500, completion_tokens: 10, total_tokens: 510 },
      { cache_n: 480, prompt_n: 20 },
      { startMs: 0, endMs: 1_000 },
    );

    expect(metrics.promptTokens).toBe(500);
    expect(metrics.cachedPromptTokens).toBe(480);
    expect(metrics.processedPromptTokens).toBe(20);
  });

  it("leaves unknown fields undefined instead of inventing numbers", () => {
    const metrics = computeMetrics(undefined, undefined, {
      startMs: 0,
      endMs: 500,
    });
    expect(metrics.totalTokens).toBeUndefined();
    expect(metrics.tokensPerSecond).toBeUndefined();
    expect(metrics.elapsedMs).toBe(500);
  });
});
