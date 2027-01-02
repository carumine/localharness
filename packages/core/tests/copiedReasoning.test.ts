import { describe, expect, it } from "vitest";
import {
  isCopiedReasoningAnswer,
  MIN_COPIED_ANSWER_CHARS,
  REASONING_COPY_HISTORY_GENERATIONS,
  REASONING_COPY_MIN_GROUP_RATIO,
  REASONING_COPY_WORD_GROUP,
} from "../src/turn/copiedReasoning.js";

function text(prefix: string, count = 300): string {
  return Array.from({ length: count }, (_, index) => `${prefix}word${index}`).join(" ");
}

const REASONING = text("reason");

function codeBlock(): string {
  return [
    "```ts",
    ...Array.from({ length: 200 }, (_, index) => `const value${index} = ${index};`),
    "```",
  ].join("\n");
}

describe("copied reasoning detector", () => {
  it("uses the requested thresholds and recognizes an exact long copy", () => {
    expect(MIN_COPIED_ANSWER_CHARS).toBe(1_500);
    expect(REASONING_COPY_WORD_GROUP).toBe(12);
    expect(REASONING_COPY_MIN_GROUP_RATIO).toBe(0.6);
    expect(REASONING_COPY_HISTORY_GENERATIONS).toBe(12);
    expect(REASONING.length).toBeGreaterThan(MIN_COPIED_ANSWER_CHARS);
    expect(isCopiedReasoningAnswer({ answer: REASONING, reasoning: REASONING })).toBe(true);
  });

  it("checks the current reasoning and only the previous twelve generations", () => {
    const old = text("old");
    expect(isCopiedReasoningAnswer({ answer: old, previousReasoning: [old] })).toBe(true);

    const previousReasoning = [
      old,
      ...Array.from({ length: REASONING_COPY_HISTORY_GENERATIONS }, (_, index) => text(`other${index}`)),
    ];
    expect(isCopiedReasoningAnswer({ answer: old, previousReasoning })).toBe(false);
    expect(
      isCopiedReasoningAnswer({ answer: old, reasoning: text("current"), previousReasoning: [old] }),
    ).toBe(true);
  });

  it("does not reject a genuine answer that quotes a small phrase", () => {
    const answer = `${text("answer")} ${REASONING.split(" ").slice(0, 24).join(" ")}`;
    expect(isCopiedReasoningAnswer({ answer, reasoning: REASONING })).toBe(false);
  });

  it("does not reject original prose that quotes a large code block", () => {
    const code = codeBlock();
    const reasoningProse = text("reasoning", 40);
    const reasoning = `${code}\n${reasoningProse}`;
    const answer = `${code}\n${reasoningProse.split(" ").slice(0, 12).join(" ")}\n${text("original", 100)}`;

    // The code makes the whole-answer overlap high, while the prose is new.
    expect(isCopiedReasoningAnswer({ answer, reasoning })).toBe(false);
    expect(isCopiedReasoningAnswer({ answer: reasoning, reasoning })).toBe(true);
    expect(isCopiedReasoningAnswer({ answer: code, reasoning: code })).toBe(true);
  });

  it("passes short answers, tool-call answers, and answers without reasoning", () => {
    expect(isCopiedReasoningAnswer({ answer: "short", reasoning: REASONING })).toBe(false);
    expect(isCopiedReasoningAnswer({ answer: REASONING, reasoning: REASONING, hasToolCalls: true })).toBe(false);
    expect(isCopiedReasoningAnswer({ answer: REASONING })).toBe(false);
  });

  it("handles reasoning around fifty thousand characters", () => {
    const large = text("large", 5_000);
    expect(large.length).toBeGreaterThan(50_000);
    expect(isCopiedReasoningAnswer({ answer: large, reasoning: large })).toBe(true);
  });
});
