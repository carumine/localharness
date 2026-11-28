/**
 * The orchestrator half of the Stop semantics: an adapter that reports
 * CANCELLED did not fail, and the turn that contained it ends as cancelled.
 *
 * The distinction is not cosmetic. `failed` is the status the loop offers the
 * model a chance to recover from, and the one the repeated-failure budget
 * counts; spending either on the user's own decision would turn Stop into a
 * retry loop.
 */

import { CANCELLED_CODE } from "@localharness/protocol";
import type {
  ChatMessage,
  RawExecution,
  ToolAdapter,
  Verification,
} from "@localharness/protocol";
import { describe, expect, it } from "vitest";
import {
  TurnOrchestrator,
  type GenerateFn,
  type GenerateResult,
} from "../src/orchestrator.js";
import { Transcript } from "../src/transcript.js";

/**
 * A tool that aborts the turn from the inside, exactly as a real adapter does
 * when the user presses Stop while it is running.
 */
function stoppingAdapter(controller: AbortController): ToolAdapter {
  return {
    spec: {
      name: "slow_tool",
      description: "test tool",
      parameters: { type: "object", properties: {} },
      readonly: true,
    },
    async execute(): Promise<RawExecution> {
      controller.abort();
      return {
        observations: [
          { timestamp: "t", message: "cancelled by the user", source: "system" },
        ],
        changedPaths: [],
        error: {
          code: CANCELLED_CODE,
          message: "cancelled by the user during the workspace walk",
        },
      };
    },
    async verify(): Promise<Verification> {
      throw new Error("verify must not run for a cancelled execution");
    },
  };
}

function toolCallMessage(name: string): ChatMessage {
  return {
    role: "assistant",
    content: "",
    tool_calls: [
      { id: "c1", type: "function", function: { name, arguments: "{}" } },
    ],
  };
}

function scripted(script: ChatMessage[]): GenerateFn {
  return async (): Promise<GenerateResult> => {
    const message = script.shift();
    if (!message) throw new Error("script exhausted");
    return { message, finishReason: message.tool_calls ? "tool_calls" : "stop" };
  };
}

describe("a cancelled tool is not a failed tool", () => {
  it("records the outcome as cancelled and stops the turn", async () => {
    const controller = new AbortController();
    const transcript = new Transcript();
    const orchestrator = new TurnOrchestrator({
      generate: scripted([toolCallMessage("slow_tool")]),
      tools: [stoppingAdapter(controller)],
      transcript,
      systemMessage: "test",
    });

    const result = await orchestrator.runTurn("do the long thing", undefined, controller.signal);

    expect(result.stopReason).toBe("cancelled");
    const finished = transcript
      .all()
      .filter((event) => event.type === "tool_call_finished");
    expect(finished).toHaveLength(1);
    const outcome = (finished[0] as { outcome: { status: string; error?: { code: string } } })
      .outcome;
    expect(outcome.status).toBe("cancelled");
    expect(outcome.error?.code).toBe(CANCELLED_CODE);
  });

  it("leaves no tool call without an answer", async () => {
    const controller = new AbortController();
    const transcript = new Transcript();
    const orchestrator = new TurnOrchestrator({
      generate: scripted([toolCallMessage("slow_tool")]),
      tools: [stoppingAdapter(controller)],
      transcript,
      systemMessage: "test",
    });

    await orchestrator.runTurn("do the long thing", undefined, controller.signal);

    const proposed = transcript
      .all()
      .filter((event) => event.type === "tool_call_proposed").length;
    const finished = transcript
      .all()
      .filter((event) => event.type === "tool_call_finished").length;
    expect(finished).toBe(proposed);
  });
});
