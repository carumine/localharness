import { describe, expect, it } from "vitest";
import { CANCELLED_CODE } from "@localharness/protocol";
import type {
  ChatMessage,
  ContextHandoffEvent,
  RawExecution,
  ToolAdapter,
  Verification,
} from "@localharness/protocol";
import {
  TurnOrchestrator,
  type DuringTurnMessage,
  type GenerateFn,
  type GenerateResult,
} from "../src/orchestrator.js";
import { historyFromEvents } from "../src/replay.js";
import { Transcript } from "../src/transcript.js";

function text(content: string): ChatMessage {
  return { role: "assistant", content };
}

function call(id = "c1"): ChatMessage {
  return {
    role: "assistant",
    content: "",
    tool_calls: [
      {
        id,
        type: "function",
        function: { name: "fake_tool", arguments: "{}" },
      },
    ],
  };
}

function result(message: ChatMessage, promptTokens = 1_000): GenerateResult {
  return {
    message,
    finishReason: message.tool_calls ? "tool_calls" : "stop",
    metrics: { promptTokens, completionTokens: 0 },
  };
}

function fakeTool(onExecute: () => void = () => undefined): ToolAdapter {
  return {
    spec: {
      name: "fake_tool",
      description: "test tool",
      parameters: { type: "object", properties: {} },
      readonly: true,
    },
    async execute(): Promise<RawExecution> {
      onExecute();
      return {
        observations: [{ timestamp: "t", message: "ran", source: "system" }],
        changedPaths: [],
      };
    },
    async verify(): Promise<Verification> {
      return { status: "success", details: "ok" };
    },
  };
}

function cancellingTool(
  controller: AbortController,
  onExecute: () => void = () => undefined,
): ToolAdapter {
  return {
    ...fakeTool(onExecute),
    async execute(): Promise<RawExecution> {
      onExecute();
      controller.abort();
      return {
        observations: [],
        changedPaths: [],
        error: { code: CANCELLED_CODE, message: "cancelled by test" },
      };
    },
  };
}

function recordedGenerate(
  handler: (index: number, messages: ChatMessage[]) => GenerateResult,
): { generate: GenerateFn; sent: ChatMessage[][] } {
  const sent: ChatMessage[][] = [];
  const generate: GenerateFn = async (messages) => {
    sent.push(structuredClone(messages));
    return handler(sent.length, messages);
  };
  return { generate, sent };
}

function handoffs(transcript: Transcript): ContextHandoffEvent[] {
  return transcript.all().filter((event): event is ContextHandoffEvent => event.type === "context_handoff");
}

describe("messages delivered during a turn", () => {
  it("puts a message after tool results in the next provider request", async () => {
    const pending: DuringTurnMessage[] = [];
    const { generate, sent } = recordedGenerate((index) =>
      index === 1 ? result(call()) : result(text("done")),
    );
    const transcript = new Transcript();
    const orchestrator = new TurnOrchestrator({
      generate,
      tools: [fakeTool(() => pending.push({ text: "while the tool ran" }))],
      transcript,
    });

    const outcome = await orchestrator.runTurn(
      "start",
      undefined,
      undefined,
      () => pending.splice(0),
    );

    expect(outcome.stopReason).toBe("completed");
    expect(sent).toHaveLength(2);
    expect(sent[1]!.at(-2)!.role).toBe("tool");
    expect(sent[1]!.at(-1)).toEqual({ role: "user", content: "while the tool ran" });
    expect(transcript.all()).toContainEqual(
      expect.objectContaining({ type: "user_message", text: "while the tool ran", duringTurn: true }),
    );
  });

  it("keeps two queued messages in their original order", async () => {
    const pending: DuringTurnMessage[] = [];
    const { generate, sent } = recordedGenerate((index) =>
      index === 1 ? result(call()) : result(text("done")),
    );
    const orchestrator = new TurnOrchestrator({
      generate,
      tools: [fakeTool(() => pending.push({ text: "first" }, { text: "second" }))],
      transcript: new Transcript(),
    });

    await orchestrator.runTurn("start", undefined, undefined, () => pending.splice(0));

    expect(sent[1]!.slice(-2)).toEqual([
      { role: "user", content: "first" },
      { role: "user", content: "second" },
    ]);
  });

  it("continues once when a message arrives with the final answer", async () => {
    const pending: DuringTurnMessage[] = [];
    const { generate, sent } = recordedGenerate((index) => {
      if (index === 1) {
        pending.push({ text: "follow up" });
        return result(text("first answer"));
      }
      return result(text("second answer"));
    });
    const transcript = new Transcript();
    const orchestrator = new TurnOrchestrator({ generate, tools: [], transcript });

    const outcome = await orchestrator.runTurn(
      "start",
      undefined,
      undefined,
      () => pending.splice(0),
    );

    expect(outcome.stopReason).toBe("completed");
    expect(outcome.finalText).toBe("second answer");
    expect(sent).toHaveLength(2);
    expect(sent[1]!.slice(-2)).toEqual([
      { role: "assistant", content: "first answer" },
      { role: "user", content: "follow up" },
    ]);
    expect(transcript.all().filter((event) => event.type === "turn_stopped")).toHaveLength(1);
  });

  it("also continues after an empty final answer", async () => {
    const pending: DuringTurnMessage[] = [];
    const { generate, sent } = recordedGenerate((index) => {
      if (index === 1) {
        pending.push({ text: "say something" });
        return result(text(""));
      }
      return result(text("done"));
    });
    const orchestrator = new TurnOrchestrator({
      generate,
      tools: [],
      transcript: new Transcript(),
      maxDegenerateOutputRetries: 1,
    });

    const outcome = await orchestrator.runTurn(
      "start",
      undefined,
      undefined,
      () => pending.splice(0),
    );

    expect(outcome.stopReason).toBe("completed");
    expect(outcome.finalText).toBe("done");
    expect(sent).toHaveLength(2);
    expect(sent[1]!.at(-1)).toEqual({ role: "user", content: "say something" });
  });

  it("leaves queued messages when empty-answer recovery is exhausted", async () => {
    const pending: DuringTurnMessage[] = [];
    const { generate, sent } = recordedGenerate((index) => {
      if (index === 1) pending.push({ text: "leave me queued" });
      return result(text(""));
    });
    const transcript = new Transcript();
    const orchestrator = new TurnOrchestrator({
      generate,
      tools: [],
      transcript,
      maxDegenerateOutputRetries: 0,
    });

    const outcome = await orchestrator.runTurn(
      "start",
      undefined,
      undefined,
      () => pending.splice(0),
    );

    expect(outcome.stopReason).toBe("interrupted");
    expect(sent).toHaveLength(1);
    expect(pending).toEqual([{ text: "leave me queued" }]);
    expect(transcript.all().some((event) => event.type === "user_message" && event.duringTurn)).toBe(false);
  });

  it("does not drain the queue after Stop", async () => {
    const controller = new AbortController();
    const pending: DuringTurnMessage[] = [];
    let drains = 0;
    const { generate } = recordedGenerate(() => result(call()));
    const transcript = new Transcript();
    const orchestrator = new TurnOrchestrator({
      generate,
      tools: [cancellingTool(controller, () => pending.push({ text: "leave me queued" }))],
      transcript,
    });

    const outcome = await orchestrator.runTurn(
      "start",
      undefined,
      controller.signal,
      () => {
        drains += 1;
        return pending.splice(0);
      },
    );

    expect(outcome.stopReason).toBe("cancelled");
    expect(drains).toBe(1);
    expect(pending).toEqual([{ text: "leave me queued" }]);
    expect(transcript.all().some((event) => event.type === "user_message" && event.duringTurn)).toBe(false);
  });

  it("keeps a message when a full window stops the turn and delivers it next time", async () => {
    const pending: DuringTurnMessage[] = [];
    let first = true;
    const { generate, sent } = recordedGenerate(() => {
      if (first) {
        first = false;
        pending.push({ text: "after the full window" });
        return result(call(), 61_000);
      }
      return result(text("next answer"), 1_000);
    });
    const orchestrator = new TurnOrchestrator({
      generate,
      tools: [fakeTool()],
      transcript: new Transcript(),
      getContextSize: () => 64_000,
    });
    const drain = () => pending.splice(0);

    const stopped = await orchestrator.runTurn("start", undefined, undefined, drain);
    expect(stopped.stopReason).toBe("context_exhausted");
    expect(pending).toEqual([{ text: "after the full window" }]);

    const next = await orchestrator.runTurn("next", undefined, undefined, drain);
    expect(next.stopReason).toBe("completed");
    expect(JSON.stringify(sent[1])).toContain("after the full window");
    expect(pending).toHaveLength(0);
  });

  it("collects an entered message in a later handoff and appends one arriving during handoff", async () => {
    const pending: DuringTurnMessage[] = [];
    const summary = "Goal: test the queue.\nDone: nothing yet.\nNext: finish the test.";
    const { generate, sent } = recordedGenerate((index) => {
      switch (index) {
        case 1:
          return result(call("c1"), 40_000);
        case 2:
          return result(call("c2"), 85_000);
        case 3:
          pending.push({ text: "during first handoff" });
          return result(text(summary), 85_000);
        case 4:
          return result(call("c4"), 10_000);
        case 5:
          return result(call("c5"), 85_000);
        case 6:
          pending.push({ text: "during second handoff" });
          return result(text(summary), 85_000);
        default:
          return result(text("done"), 1_000);
      }
    });
    const transcript = new Transcript();
    const orchestrator = new TurnOrchestrator({
      generate,
      tools: [fakeTool()],
      transcript,
      getContextSize: () => 100_000,
      contextHandoff: { triggerRatio: 0.8, style: "handoff" },
    });

    const outcome = await orchestrator.runTurn(
      "start",
      undefined,
      undefined,
      () => pending.splice(0),
    );

    expect(outcome.stopReason).toBe("completed");
    expect(handoffs(transcript)).toHaveLength(2);
    expect(JSON.stringify(sent[3])).toContain("during first handoff");
    expect(handoffs(transcript)[1]!.message).toContain("during first handoff");
    expect(JSON.stringify(sent[6])).toContain("during second handoff");
    expect(pending).toHaveLength(0);
  });

  it.each([
    { label: "text", images: undefined },
    { label: "images", images: ["data:image/png;base64,ZZZZ"] },
  ])("rebuilds the live history from the transcript with $label", async ({ images }) => {
    const pending: DuringTurnMessage[] = [];
    const { generate, sent } = recordedGenerate((index) =>
      index === 1 ? result(call()) : result(text("done")),
    );
    const transcript = new Transcript();
    const orchestrator = new TurnOrchestrator({
      generate,
      tools: [fakeTool(() => pending.push({ text: "look", images }))],
      transcript,
    });

    await orchestrator.runTurn("start", undefined, undefined, () => pending.splice(0));

    const live = [...sent[1]!, text("done")];
    expect(historyFromEvents(transcript.all())).toEqual(live);
  });

  it("restores the empty-answer allowance when a human message enters", async () => {
    const pending: DuringTurnMessage[] = [];
    const { generate, sent } = recordedGenerate((index) => {
      if (index === 2) pending.push({ text: "follow up" });
      if (index === 1 || index === 3) return result(text(""));
      return result(text(index === 4 ? "done" : "intermediate"));
    });
    const transcript = new Transcript();
    const orchestrator = new TurnOrchestrator({
      generate,
      tools: [],
      transcript,
      maxDegenerateOutputRetries: 1,
    });

    const outcome = await orchestrator.runTurn(
      "start",
      undefined,
      undefined,
      () => pending.splice(0),
    );

    expect(outcome.stopReason).toBe("completed");
    expect(outcome.finalText).toBe("done");
    expect(sent).toHaveLength(4);
    expect(transcript.all().filter((event) => event.type === "turn_continuation")).toHaveLength(2);
  });

  it("leaves requests unchanged when the host does not provide a drain function", async () => {
    const withoutDrain = recordedGenerate(() => result(text("done")));
    const withEmptyDrain = recordedGenerate(() => result(text("done")));
    const first = new TurnOrchestrator({
      generate: withoutDrain.generate,
      tools: [],
      transcript: new Transcript(),
    });
    const second = new TurnOrchestrator({
      generate: withEmptyDrain.generate,
      tools: [],
      transcript: new Transcript(),
    });

    await first.runTurn("same request");
    await second.runTurn("same request", undefined, undefined, () => []);

    expect(withEmptyDrain.sent).toEqual(withoutDrain.sent);
  });
});
