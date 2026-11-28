/**
 * ToolAdapter.pendingNotice: what a tool says the answer may rest on without
 * the model having seen it, put in front of the model once before the turn is
 * recorded as completed.
 */

import { describe, expect, it } from "vitest";
import type { ChatMessage, RawExecution, ToolAdapter } from "@localharness/protocol";
import { historyFromEvents } from "../src/replay.js";
import { Transcript } from "../src/transcript.js";
import { TurnOrchestrator, type GenerateFn } from "../src/orchestrator.js";

const NOTICE =
  "[LocalHarness host: background processes whose output was never read]\n- proc-1, running: make test";

function processTool(notices: (string | undefined)[]): ToolAdapter {
  return {
    spec: {
      name: "start_process",
      description: "test start",
      parameters: { type: "object", properties: {} },
      readonly: false,
      category: "terminal",
    },
    async execute(): Promise<RawExecution> {
      return { observations: [], changedPaths: [] };
    },
    async verify() {
      return { status: "success", details: "ok" };
    },
    pendingNotice: () => notices.shift(),
  };
}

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

describe("a tool with something the model never saw", () => {
  it("is heard once before the turn completes, and the answer after it is the result", async () => {
    const { generate, sent } = answers(["34 passed, as verified.", "The baseline was not checked."]);
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [processTool([NOTICE])],
      transcript,
    }).runTurn("run the baseline and report");

    expect(result.stopReason).toBe("completed");
    expect(result.finalText).toBe("The baseline was not checked.");
    expect(sent).toHaveLength(2);
    expect(sent[1]!.at(-1)).toEqual({ role: "user", content: NOTICE });
    expect(transcript.all().filter((event) => event.type === "turn_continuation")).toEqual([
      expect.objectContaining({ reason: "pending_tool_notice", attempt: 1, message: NOTICE }),
    ]);
    // A resumed chat carries the notice like any other host continuation.
    expect(historyFromEvents(transcript.all())).toEqual([
      { role: "user", content: "run the baseline and report" },
      { role: "assistant", content: "34 passed, as verified." },
      { role: "user", content: NOTICE },
      { role: "assistant", content: "The baseline was not checked." },
    ]);
  });

  it("does not hold the turn open: one notice a turn, whatever the tool goes on saying", async () => {
    const { generate, sent } = answers(["first", "second", "third"]);
    const result = await new TurnOrchestrator({
      generate,
      tools: [processTool([NOTICE, NOTICE, NOTICE])],
      transcript: new Transcript(),
    }).runTurn("report");
    expect(result.stopReason).toBe("completed");
    expect(result.finalText).toBe("second");
    expect(sent).toHaveLength(2);
  });

  it("changes nothing for a tool with nothing to say, or one that throws", async () => {
    const silent = processTool([]);
    const broken: ToolAdapter = {
      ...processTool([]),
      spec: { ...silent.spec, name: "broken" },
      pendingNotice: () => {
        throw new Error("no state");
      },
    };
    const { generate, sent } = answers(["done"]);
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [silent, broken],
      transcript,
    }).runTurn("report");
    expect(result.stopReason).toBe("completed");
    expect(sent).toHaveLength(1);
    expect(transcript.all().some((event) => event.type === "turn_continuation")).toBe(false);
  });
});
