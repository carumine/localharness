/**
 * What the cost guard does to the calls it catches mid-flight.
 *
 * The unit behaviour of the thresholds lives in cost.test.ts. This file is
 * about the turn: crossing the soft line must change nothing but the notice,
 * and crossing the hard line must not throw away work that cannot hurt. The
 * blunt version — cancel everything the moment the budget ran out — was
 * observed ending a review by discarding the very reads that were about to
 * explain the state, leaving the user to re-anchor the turn by hand.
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
import {
  TurnOrchestrator,
  type GenerateFn,
  type GenerateResult,
} from "../src/orchestrator.js";

const LIMITS = { warnTokens: 100, stopTokens: 200 };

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

/** Each generation reports `promptTokens`, so the turn cost is scripted. */
function generateWith(
  script: Array<{ message: ChatMessage; promptTokens: number }>,
): GenerateFn {
  return async (): Promise<GenerateResult> => {
    const next = script.shift();
    if (!next) throw new Error("script exhausted");
    return {
      message: next.message,
      finishReason: next.message.tool_calls ? "tool_calls" : "stop",
      metrics: { promptTokens: next.promptTokens },
    };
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

function harness(
  script: Array<{ message: ChatMessage; promptTokens: number }>,
  options: { contextSize?: number } = {},
): {
  orchestrator: TurnOrchestrator;
  events: TranscriptEvent[];
  ran: string[];
} {
  const events: TranscriptEvent[] = [];
  const ran: string[] = [];
  const orchestrator = new TurnOrchestrator({
    generate: generateWith(script),
    tools: [adapter("read_file", true, ran), adapter("edit_file", false, ran)],
    transcript: new Transcript((event) => events.push(event)),
    policy: () => ({ ruling: "allowed", reason: "test" }),
    turnCost: LIMITS,
    ...(options.contextSize === undefined
      ? {}
      : { getContextSize: () => options.contextSize }),
  });
  return { orchestrator, events, ran };
}

function outcomeCodes(events: TranscriptEvent[]): string[] {
  return events
    .filter((event) => event.type === "tool_call_finished")
    .map((event) =>
      "error" in event.outcome ? event.outcome.error.code : event.outcome.status,
    );
}

describe("soft threshold", () => {
  it("arms the wrap-up notice and cancels nothing", async () => {
    const { orchestrator, events, ran } = harness([
      { message: callsMessage(["edit_file"]), promptTokens: 150 },
      { message: { role: "assistant", content: "done" }, promptTokens: 10 },
    ]);

    const result = await orchestrator.runTurn("edit");

    expect(result.stopReason).toBe("completed");
    // Past the warn line, under the stop line: the edit still runs.
    expect(ran).toEqual(["edit_file"]);
    expect(outcomeCodes(events)).toEqual(["succeeded"]);
  });
});

describe("hard threshold", () => {
  it("lets a readonly call finish and cancels only what could mutate", async () => {
    const { orchestrator, events, ran } = harness([
      { message: callsMessage(["read_file", "edit_file"]), promptTokens: 250 },
    ]);

    const result = await orchestrator.runTurn("keep going");

    expect(result.stopReason).toBe("budget_cost");
    // Observing cannot damage the workspace, so the read completes and the
    // transcript ends on an answer rather than on a dangling proposal.
    expect(ran).toEqual(["read_file"]);
    expect(outcomeCodes(events)).toEqual(["succeeded", "TURN_STOPPED"]);
  });

  it("keeps the honest stop reason even though a call was allowed through", async () => {
    const { orchestrator, events } = harness([
      { message: callsMessage(["read_file"]), promptTokens: 250 },
    ]);

    const result = await orchestrator.runTurn("keep going");

    expect(result.stopReason).toBe("budget_cost");
    expect(result.detail).toContain("prompt tokens");
    const stopped = events.find((event) => event.type === "turn_stopped");
    expect(stopped).toMatchObject({ reason: "budget_cost" });
  });
});

describe("a full context window is a different problem", () => {
  it("runs nothing at all, because every outcome costs the room it lacks", async () => {
    // Finishing "just the reads" here would append their outcomes to a history
    // that is already too large, spending exactly the space the next turn needs
    // to resume.
    const { orchestrator, events, ran } = harness(
      [{ message: callsMessage(["read_file", "edit_file"]), promptTokens: 99 }],
      { contextSize: 100 },
    );

    const result = await orchestrator.runTurn("read everything");

    expect(result.stopReason).toBe("context_exhausted");
    expect(ran).toEqual([]);
    expect(outcomeCodes(events)).toEqual(["TURN_STOPPED", "TURN_STOPPED"]);
  });
});
