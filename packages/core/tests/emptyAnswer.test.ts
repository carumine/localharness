/**
 * A generation with neither visible text nor a tool call delivered nothing.
 * In a benchmark task Qwen closed a turn with 104 tokens of
 * reasoning only, after reading eight files and changing none, and the turn was
 * recorded as completed. The host now reminds the model, a bounded number of
 * times per turn, and only then records the turn as completed.
 */

import { describe, expect, it } from "vitest";
import type { ChatMessage } from "@localharness/protocol";
import { historyFromEvents } from "../src/replay.js";
import { Transcript } from "../src/transcript.js";
import { TurnOrchestrator, type GenerateFn } from "../src/orchestrator.js";
import { EMPTY_ANSWER_RECOVERY } from "../src/turn/continuation.js";

function answers(
  replies: { text: string; finishReason?: "stop" | "length" }[],
): { generate: GenerateFn; sent: ChatMessage[][] } {
  const sent: ChatMessage[][] = [];
  const generate: GenerateFn = async (messages) => {
    sent.push([...messages]);
    const next = replies.shift() ?? { text: "" };
    return {
      message: { role: "assistant", content: next.text },
      finishReason: next.finishReason ?? "stop",
      metrics: { promptTokens: 100, completionTokens: 10 },
    };
  };
  return { generate, sent };
}

function run(
  replies: { text: string; finishReason?: "stop" | "length" }[],
  options: { maxDegenerateOutputRetries?: number } = {},
) {
  const { generate, sent } = answers(replies);
  const transcript = new Transcript();
  const turn = new TurnOrchestrator({ generate, tools: [], transcript, ...options }).runTurn("fix the limiter");
  return { turn, sent, transcript };
}

const continuations = (transcript: Transcript) =>
  transcript.all().filter((event) => event.type === "turn_continuation");

describe("an empty answer", () => {
  it("is reminded once, and the answer after the reminder is the result", async () => {
    const { turn, sent, transcript } = run([{ text: "" }, { text: "Done: RateLimiter is atomic, tests pass." }]);
    const result = await turn;

    expect(result.stopReason).toBe("completed");
    expect(result.finalText).toBe("Done: RateLimiter is atomic, tests pass.");
    expect(sent).toHaveLength(2);
    expect(sent[1]!.at(-1)).toEqual({ role: "user", content: EMPTY_ANSWER_RECOVERY });
    // The empty assistant message is not sent back to the provider.
    expect(sent[1]!.filter((m) => m.role === "assistant")).toHaveLength(0);
    expect(continuations(transcript)).toEqual([
      expect.objectContaining({ reason: "empty_answer", attempt: 1 }),
    ]);
    // The resumed chat is the conversation the provider saw.
    expect(historyFromEvents(transcript.all())).toEqual([
      { role: "user", content: "fix the limiter" },
      { role: "user", content: EMPTY_ANSWER_RECOVERY },
      { role: "assistant", content: "Done: RateLimiter is atomic, tests pass." },
    ]);
  });

  it("does not hold the turn open: after the allowance it still completes, and says why", async () => {
    const { turn, sent, transcript } = run([{ text: "" }, { text: "" }, { text: "" }]);
    const result = await turn;

    expect(result.stopReason).toBe("completed");
    expect(result.detail).toContain("empty answer after 1 host reminder(s)");
    expect(sent).toHaveLength(2);
    expect(continuations(transcript)).toHaveLength(1);
  });

  it("uses maxDegenerateOutputRetries as the allowance, counted over the whole turn", async () => {
    const { turn, sent, transcript } = run([{ text: "" }, { text: " \n " }, { text: "" }, { text: "late" }], {
      maxDegenerateOutputRetries: 3,
    });
    const result = await turn;

    expect(result.stopReason).toBe("completed");
    expect(result.finalText).toBe("late");
    expect(sent).toHaveLength(4);
    expect(continuations(transcript).map((event) => event.attempt)).toEqual([1, 2, 3]);
  });

  it("with an allowance of zero completes at once, as before", async () => {
    const { turn, sent, transcript } = run([{ text: "" }], { maxDegenerateOutputRetries: 0 });
    const result = await turn;

    expect(result.stopReason).toBe("completed");
    expect(sent).toHaveLength(1);
    expect(continuations(transcript)).toHaveLength(0);
  });

  it("cut at the output limit stays output_truncated, with no reminder", async () => {
    const { turn, sent } = run([{ text: "", finishReason: "length" }]);
    const result = await turn;

    expect(result.stopReason).toBe("output_truncated");
    expect(sent).toHaveLength(1);
  });

  it("does not touch an answer that has text", async () => {
    const { turn, sent, transcript } = run([{ text: "All good." }]);
    const result = await turn;

    expect(result.stopReason).toBe("completed");
    expect(result.finalText).toBe("All good.");
    expect(sent).toHaveLength(1);
    expect(continuations(transcript)).toHaveLength(0);
  });
});
