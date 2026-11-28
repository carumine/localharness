/**
 * Tool-call markup written as plain text is not an answer: the call never ran.
 * In a benchmark task GLM answered with three
 * `<invoke name="read_file">` blocks as text and the turn was recorded as
 * completed with nothing done.
 */

import { describe, expect, it } from "vitest";
import type { ChatMessage } from "@localharness/protocol";
import { Transcript } from "../src/transcript.js";
import { TurnOrchestrator, type GenerateFn } from "../src/orchestrator.js";
import { TEXTUAL_TOOL_CALL, TEXTUAL_TOOL_CALL_RECOVERY } from "../src/turn/continuation.js";

const MARKUP = '<invoke name="read_file">\n<parameter name="path">chart/orders-api/templates/hpa.yaml</parameter>\n</invoke>';

function answers(texts: string[]): { generate: GenerateFn; sent: ChatMessage[][] } {
  const sent: ChatMessage[][] = [];
  const generate: GenerateFn = async (messages) => {
    sent.push([...messages]);
    return {
      message: { role: "assistant", content: texts.shift() ?? "" },
      finishReason: "stop",
      metrics: { promptTokens: 100, completionTokens: 10 },
    };
  };
  return { generate, sent };
}

const run = (texts: string[], maxMalformedToolCallRetries?: number) => {
  const { generate, sent } = answers(texts);
  const transcript = new Transcript();
  const turn = new TurnOrchestrator({
    generate,
    tools: [],
    transcript,
    ...(maxMalformedToolCallRetries === undefined ? {} : { maxMalformedToolCallRetries }),
  }).runTurn("harden the chart");
  return { turn, sent, transcript };
};

describe("tool-call markup as plain text", () => {
  it("recognizes the formats seen from local models, at the start of a line", () => {
    for (const text of [MARKUP, "Reading now.\n<tool_call>\n{\"name\":\"read_file\"}", "<function=read_file>{}</function>"]) {
      expect(TEXTUAL_TOOL_CALL.test(text), text).toBe(true);
    }
    expect(TEXTUAL_TOOL_CALL.test("The template uses an `<invoke name=\"x\">` tag in its docs.")).toBe(false);
  });

  it("gets a reminder within the malformed-call allowance, and the next answer is the result", async () => {
    const { turn, sent, transcript } = run([MARKUP, "Chart hardened; check-chart passes."], 3);
    const result = await turn;

    expect(result.stopReason).toBe("completed");
    expect(result.finalText).toBe("Chart hardened; check-chart passes.");
    expect(sent).toHaveLength(2);
    expect(sent[1]!.at(-1)).toEqual({ role: "user", content: TEXTUAL_TOOL_CALL_RECOVERY });
    expect(transcript.all().filter((e) => e.type === "turn_continuation")).toEqual([
      expect.objectContaining({ reason: "malformed_tool_call", attempt: 1 }),
    ]);
  });

  it("does not hold the turn open once the allowance is spent", async () => {
    const { turn, sent } = run([MARKUP, MARKUP, MARKUP], 1);
    const result = await turn;

    expect(result.stopReason).toBe("completed");
    expect(sent).toHaveLength(2);
  });

  it("with no allowance completes as before", async () => {
    const { turn, sent } = run([MARKUP]);
    expect((await turn).stopReason).toBe("completed");
    expect(sent).toHaveLength(1);
  });
});
