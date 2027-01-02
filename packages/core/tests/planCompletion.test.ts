import { describe, expect, it } from "vitest";
import type { ChatMessage } from "@localharness/protocol";
import { TurnOrchestrator, type GenerateFn } from "../src/orchestrator.js";
import { Transcript } from "../src/transcript.js";

describe("an unfinished host plan", () => {
  it("asks once to continue when this turn updates the plan", async () => {
    const replies: ChatMessage[] = [
      {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: "plan-1",
            type: "function",
            function: {
              name: "update_plan",
              arguments: JSON.stringify({
                items: [{ id: "report", title: "Write the report", status: "in_progress" }],
              }),
            },
          },
        ],
      },
      { role: "assistant", content: "partial reasoning as an answer" },
      { role: "assistant", content: "final answer" },
    ];
    const sent: ChatMessage[][] = [];
    const generate: GenerateFn = async (messages) => {
      sent.push(structuredClone(messages));
      const message = replies.shift();
      if (!message) throw new Error("script exhausted");
      return { message, finishReason: message.tool_calls ? "tool_calls" : "stop" };
    };
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [],
      transcript,
    }).runTurn("go");

    expect(result.stopReason).toBe("completed");
    expect(sent).toHaveLength(3);
    expect(sent[2]?.at(-1)).toMatchObject({
      role: "user",
      content: expect.stringContaining("unfinished steps"),
    });
    expect(transcript.all().filter((event) => event.type === "turn_continuation")).toEqual([
      expect.objectContaining({ reason: "incomplete_plan", attempt: 1 }),
    ]);
  });

  it("does not ask to continue for a plan left by an earlier turn", async () => {
    let generations = 0;
    const generate: GenerateFn = async () => {
      generations += 1;
      return {
        message: { role: "assistant", content: "simple answer" },
        finishReason: "stop",
      };
    };
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [],
      transcript,
      initialPlan: {
        revision: 4,
        items: [{ id: "report", title: "Write the report", status: "in_progress" }],
      },
    }).runTurn("a simple question");

    expect(result.stopReason).toBe("completed");
    expect(result.finalText).toBe("simple answer");
    expect(generations).toBe(1);
    expect(transcript.all().some((event) => event.type === "turn_continuation")).toBe(false);
  });

  it("does not ask to continue when every step is done", async () => {
    const sent: ChatMessage[][] = [];
    const generate: GenerateFn = async (messages) => {
      sent.push(structuredClone(messages));
      return {
        message: { role: "assistant", content: "done" },
        finishReason: "stop",
      };
    };
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [],
      transcript,
      initialPlan: {
        revision: 2,
        items: [{ id: "report", title: "Write the report", status: "done" }],
      },
    }).runTurn("go");

    expect(result.stopReason).toBe("completed");
    expect(sent).toHaveLength(1);
    expect(transcript.all().some((event) => event.type === "turn_continuation")).toBe(false);
  });
});
