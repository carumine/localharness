import { describe, expect, it } from "vitest";
import { formatSessionCost } from "../src/sessionCost.js";

describe("formatSessionCost — shared formatter", () => {
  it("an empty session produces only 'session'", () => {
    expect(formatSessionCost({ spent: 0, outputSpent: 0, totalTokens: 0, turnCount: 0, generationCount: 0 })).toBe("session");
  });

  it("includes the bill and the window occupancy when both are known", () => {
    const snap = {
      spent: 37000,
      outputSpent: 4500,
      totalTokens: 41500,
      turnCount: 3,
      generationCount: 7,
      contextTokens: 18402,
    };
    const result = formatSessionCost(snap, 32768);
    expect(result).toContain("ctx 18,402/32,768 (56%)");
    expect(result).toContain("37,000 prompt");
    expect(result).toContain("4,500 output");
    expect(result).toContain("41,500 total");
    expect(result).toContain("3 turns");
    expect(result).toContain("7 gens");
  });

  it("omits the context when contextSize is undefined", () => {
    const snap = {
      spent: 1000,
      outputSpent: 500,
      totalTokens: 1500,
      turnCount: 1,
      generationCount: 1,
      contextTokens: 1500,
    };
    const result = formatSessionCost(snap, undefined);
    expect(result).toContain("ctx 1,500");
    expect(result).toContain("1,000 prompt");
    expect(result).not.toContain("/");
    expect(result).not.toContain("%");
  });

  it("singolare per turn e gen", () => {
    const snap = { spent: 100, outputSpent: 50, totalTokens: 150, turnCount: 1, generationCount: 1 };
    const result = formatSessionCost(snap);
    expect(result).toContain("1 turn");
    expect(result).toContain("1 gen");
  });

  it("plurale per turn e gen", () => {
    const snap = { spent: 100, outputSpent: 50, totalTokens: 150, turnCount: 5, generationCount: 12 };
    const result = formatSessionCost(snap);
    expect(result).toContain("5 turns");
    expect(result).toContain("12 gen");
  });
});

describe("formatSessionCost — the cumulative bill is never the context meter", () => {
  /** A long session in a small window: the bill dwarfs n_ctx, occupancy does not. */
  const longSession = {
    spent: 123456,
    outputSpent: 45678,
    totalTokens: 169134,
    turnCount: 3,
    generationCount: 7,
    contextTokens: 18402,
  };

  it("divides occupancy, not the bill, by n_ctx", () => {
    const result = formatSessionCost(longSession, 32768);
    expect(result).toContain("ctx 18,402/32,768 (56%)");
    // The old line read "123,456/32,768 ctx (376%)".
    expect(result).not.toContain("376%");
    expect(result).not.toContain("123,456/32,768");
  });

  it("labels the cumulative prompt tokens as a bill, not as context", () => {
    const result = formatSessionCost(longSession, 32768);
    expect(result).toContain("123,456 prompt");
    expect(result).not.toContain("123,456 ctx");
  });

  it("shows how much of the bill the server reused from its cache", () => {
    const result = formatSessionCost({ ...longSession, cachedPrompt: 101344 }, 32768);
    expect(result).toContain("123,456 prompt (101,344 reused)");
  });

  it("shows both halves of the account when the endpoint reports both", () => {
    const result = formatSessionCost(
      { ...longSession, cachedPrompt: 101344, processedPrompt: 22112 },
      32768,
    );
    expect(result).toContain("123,456 prompt (101,344 reused, 22,112 prefilled)");
  });

  // The halves count only the generations that reported them, the bill counts
  // all of them: a reader must not be able to reconstruct one from the other.
  it("prints a half on its own when only that half was reported", () => {
    expect(
      formatSessionCost({ ...longSession, processedPrompt: 22112 }, 32768),
    ).toContain("123,456 prompt (22,112 prefilled)");
    expect(
      formatSessionCost({ ...longSession, cachedPrompt: 101344 }, 32768),
    ).not.toContain("prefilled");
  });

  it("says nothing about reuse on an endpoint that does not report it", () => {
    const result = formatSessionCost(longSession, 32768);
    expect(result).not.toContain("reused");
    expect(result).not.toContain("prefilled");
    expect(result).toContain("123,456 prompt ·");
  });

  it("omits the meter entirely when no generation measured occupancy", () => {
    const { contextTokens: _unmeasured, ...noOccupancy } = longSession;
    const result = formatSessionCost(noOccupancy, 32768);
    expect(result).not.toContain("ctx");
    expect(result).not.toContain("%");
    expect(result).toContain("123,456 prompt");
  });
});
