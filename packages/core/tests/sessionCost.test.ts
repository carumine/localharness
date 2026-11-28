import { describe, expect, it } from "vitest";
import { SessionCost } from "../src/turn/sessionCost.js";

const usage = (promptTokens: number, completionTokens?: number) =>
  ({ promptTokens, completionTokens }) as never;

describe("SessionCost — session aggregation", () => {
  it("starts empty", () => {
    const sc = new SessionCost();
    expect(sc.spent).toBe(0);
    expect(sc.outputSpent).toBe(0);
    expect(sc.totalTokens).toBe(0);
    expect(sc.turnCount).toBe(0);
    expect(sc.generationCount).toBe(0);
  });

  it("accumulates prompt and completion tokens", () => {
    const sc = new SessionCost();
    sc.add(usage(1000, 500));
    sc.add(usage(2000, 800));
    expect(sc.spent).toBe(3000);
    expect(sc.outputSpent).toBe(1300);
    expect(sc.totalTokens).toBe(4300);
  });

  it("ignores metrics that are missing or have no promptTokens", () => {
    const sc = new SessionCost();
    sc.add(undefined);
    sc.add({} as never);
    sc.add({ promptTokens: 100, completionTokens: 50 } as never);
    expect(sc.spent).toBe(100);
    expect(sc.outputSpent).toBe(50);
  });

  it("counts turns and generations", () => {
    const sc = new SessionCost();
    sc.beginTurn();
    sc.bumpGeneration();
    sc.bumpGeneration();
    sc.beginTurn();
    sc.bumpGeneration();
    expect(sc.turnCount).toBe(2);
    expect(sc.generationCount).toBe(3);
  });

  it("snapshot returns the current state", () => {
    const sc = new SessionCost();
    sc.beginTurn();
    sc.bumpGeneration();
    sc.add(usage(100, 50));
    const snap = sc.snapshot();
    expect(snap.spent).toBe(100);
    expect(snap.outputSpent).toBe(50);
    expect(snap.totalTokens).toBe(150);
    expect(snap.turnCount).toBe(1);
    expect(snap.generationCount).toBe(1);
  });
});

describe("SessionCost — occupancy is not the cumulative bill", () => {
  const metrics = (m: Record<string, number>) => m as never;

  it("reports no occupancy before any generation reported usage", () => {
    const sc = new SessionCost();
    expect(sc.contextTokens).toBeUndefined();
    expect(sc.snapshot().contextTokens).toBeUndefined();
    sc.add(undefined);
    sc.add({} as never);
    expect(sc.snapshot().contextTokens).toBeUndefined();
  });

  it("keeps occupancy at the LAST generation while the bill accumulates", () => {
    const sc = new SessionCost();
    sc.add(usage(10_000, 500));
    sc.add(usage(11_000, 400));
    sc.add(usage(12_000, 300));
    // The bill is the sum of three prompts; the window only ever held the last.
    expect(sc.spent).toBe(33_000);
    expect(sc.contextTokens).toBe(12_300);
  });

  it("occupancy is prompt + completion, the sum the context guard stops on", () => {
    const sc = new SessionCost();
    sc.add(usage(8_000, 192));
    expect(sc.snapshot().contextTokens).toBe(8_192);
  });

  it("a generation without prompt tokens leaves the last level standing", () => {
    const sc = new SessionCost();
    sc.add(usage(5_000, 100));
    sc.add(metrics({ completionTokens: 40 }));
    expect(sc.contextTokens).toBe(5_100);
  });

  it("accumulates the cache split and leaves it absent when unreported", () => {
    const sc = new SessionCost();
    sc.add(usage(1_000, 10));
    expect(sc.snapshot().cachedPrompt).toBeUndefined();
    expect(sc.snapshot().processedPrompt).toBeUndefined();

    sc.add(metrics({
      promptTokens: 2_000,
      completionTokens: 20,
      cachedPromptTokens: 1_900,
      processedPromptTokens: 100,
    }));
    sc.add(metrics({
      promptTokens: 3_000,
      completionTokens: 30,
      cachedPromptTokens: 2_950,
      processedPromptTokens: 50,
    }));
    const snap = sc.snapshot();
    expect(snap.cachedPrompt).toBe(4_850);
    expect(snap.processedPrompt).toBe(150);
    // The two halves account for the prompts that reported them, and say
    // nothing about the first generation, which reported neither.
    expect((snap.cachedPrompt ?? 0) + (snap.processedPrompt ?? 0)).toBe(5_000);
  });

  // The occupancy line and the context guard read the same two numbers, so they
  // have to read them the same way. contextUsage stops only on an ABSENT
  // promptTokens; this used to stop on a zero as well, which is where the two
  // could disagree about a window nobody had filled.
  it("takes a reported zero prompt at face value, as the context guard does", () => {
    const sc = new SessionCost();
    sc.add(usage(4_000, 120));
    sc.add(usage(0, 8));
    expect(sc.contextTokens).toBe(8);
    expect(sc.spent).toBe(4_000);
    expect(sc.outputSpent).toBe(128);
  });

  it("still leaves the last level standing when promptTokens is absent", () => {
    const sc = new SessionCost();
    sc.add(usage(4_000, 120));
    sc.add(metrics({ completionTokens: 8 }));
    expect(sc.contextTokens).toBe(4_120);
  });

  it("records a reported zero reuse, which is not the same as absent", () => {
    const sc = new SessionCost();
    sc.add(metrics({ promptTokens: 700, completionTokens: 7, cachedPromptTokens: 0 }));
    expect(sc.snapshot().cachedPrompt).toBe(0);
    expect(sc.snapshot().processedPrompt).toBeUndefined();
  });
});
