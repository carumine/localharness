/**
 * A full context window is a physical limit, not a spending budget. When the
 * next generation cannot fit, none of the proposed tool calls may run: their
 * outcomes would consume the room needed to resume the turn.
 */

import { describe, expect, it } from "vitest";
import type {
  ChatMessage,
  RawExecution,
  ToolAdapter,
  TranscriptEvent,
  Verification,
} from "@localharness/protocol";
import { Transcript } from "../src/transcript.js";
import { TurnOrchestrator } from "../src/orchestrator.js";

function adapter(name: string, readonly: boolean, ran: string[]): ToolAdapter {
  return {
    spec: { name, description: "", parameters: {}, readonly },
    async execute(): Promise<RawExecution> {
      ran.push(name);
      return {
        observations: [{ timestamp: "t", message: `${name} ran`, source: "stdout" }],
        changedPaths: readonly
          ? []
          : [{ path: "src/a.ts", expectedKind: "file", operation: "update" }],
      };
    },
    async verify(): Promise<Verification> {
      return { status: "success", details: "checked" };
    },
  };
}

function callsMessage(names: string[]): ChatMessage {
  return {
    role: "assistant",
    content: "",
    tool_calls: names.map((name, index) => ({
      id: `c${index}`,
      type: "function" as const,
      function: { name, arguments: "{}" },
    })),
  };
}

describe("a full context window", () => {
  it("runs none of the proposed calls", async () => {
    const events: TranscriptEvent[] = [];
    const ran: string[] = [];
    let scripted = true;
    const orchestrator = new TurnOrchestrator({
      generate: async () => {
        if (!scripted) throw new Error("script exhausted");
        scripted = false;
        return {
          message: callsMessage(["read_file", "edit_file"]),
          finishReason: "tool_calls",
          metrics: { promptTokens: 99 },
        };
      },
      tools: [adapter("read_file", true, ran), adapter("edit_file", false, ran)],
      transcript: new Transcript((event) => events.push(event)),
      policy: () => ({ ruling: "allowed", reason: "test" }),
      getContextSize: () => 100,
    });

    const result = await orchestrator.runTurn("read everything");

    expect(result.stopReason).toBe("context_exhausted");
    expect(ran).toEqual([]);
    const outcomes = events
      .filter((event) => event.type === "tool_call_finished")
      .map((event) => event.outcome);
    expect(outcomes).toHaveLength(2);
    expect(outcomes.every((outcome) => outcome.status === "cancelled")).toBe(true);
  });
});
