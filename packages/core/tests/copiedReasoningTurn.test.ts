import { describe, expect, it } from "vitest";
import type {
  ChatMessage,
  RawExecution,
  ToolAdapter,
  Verification,
} from "@localharness/protocol";
import { historyFromEvents } from "../src/replay.js";
import { Transcript } from "../src/transcript.js";
import {
  TurnOrchestrator,
  type GenerateFn,
  type GenerateResult,
} from "../src/orchestrator.js";
import { COPIED_REASONING_RECOVERY } from "../src/turn/continuation.js";

function text(prefix: string, count = 300): string {
  return Array.from({ length: count }, (_, index) => `${prefix}word${index}`).join(" ");
}

const REASONING = text("reason");
const COPIED = REASONING;

function codeBlock(): string {
  return [
    "```ts",
    ...Array.from({ length: 200 }, (_, index) => `const value${index} = ${index};`),
    "```",
  ].join("\n");
}

function reply(message: ChatMessage): GenerateResult {
  return {
    message,
    finishReason: message.tool_calls ? "tool_calls" : "stop",
    metrics: { promptTokens: 100, completionTokens: 10 },
  };
}

function copiedReply(withReasoning = true): GenerateResult {
  return reply({
    role: "assistant",
    content: COPIED,
    ...(withReasoning ? { reasoning_content: REASONING } : {}),
  });
}

function toolCallReply(reasoning = "I should inspect the limiter."): GenerateResult {
  return reply({
    role: "assistant",
    content: "",
    reasoning_content: reasoning,
    tool_calls: [
      {
        id: "call_1",
        type: "function",
        function: { name: "fake_tool", arguments: "{}" },
      },
    ],
  });
}

function harness(replies: GenerateResult[], maxDegenerateOutputRetries?: number) {
  const sent: ChatMessage[][] = [];
  let index = 0;
  let executions = 0;
  const generate: GenerateFn = async (messages) => {
    sent.push(structuredClone(messages));
    const next = replies[index++];
    if (!next) throw new Error("script exhausted");
    return next;
  };
  const tool: ToolAdapter = {
    spec: {
      name: "fake_tool",
      description: "test tool",
      parameters: { type: "object", properties: {} },
      readonly: true,
    },
    async execute(): Promise<RawExecution> {
      executions += 1;
      return {
        observations: [{ timestamp: "t", message: "ran", source: "system" }],
        changedPaths: [],
      };
    },
    async verify(): Promise<Verification> {
      return { status: "success", details: "ok" };
    },
  };
  const transcript = new Transcript();
  const orchestrator = new TurnOrchestrator({
    generate,
    tools: [tool],
    transcript,
    policy: () => ({ ruling: "allowed", reason: "test" }),
    ...(maxDegenerateOutputRetries === undefined
      ? {}
      : { maxDegenerateOutputRetries }),
  });
  return {
    turn: orchestrator.runTurn("fix the limiter"),
    sent,
    transcript,
    executions: () => executions,
  };
}

function continuations(transcript: Transcript) {
  return transcript.all().filter((event) => event.type === "turn_continuation");
}

describe("copied reasoning turn recovery", () => {
  it("discards a copy and continues until work and a real answer are delivered", async () => {
    const { turn, sent, transcript, executions } = harness([
      toolCallReply(REASONING),
      copiedReply(false),
      toolCallReply(),
      reply({ role: "assistant", content: "Done: inspected and verified." }),
    ]);
    const result = await turn;

    expect(result.stopReason).toBe("completed");
    expect(result.finalText).toBe("Done: inspected and verified.");
    expect(executions()).toBe(2);
    expect(sent).toHaveLength(4);
    expect(sent[2]!.some((message) => message.role === "assistant" && message.content === COPIED)).toBe(false);
    expect(sent[2]!.at(-1)).toEqual({ role: "user", content: COPIED_REASONING_RECOVERY });
    expect(continuations(transcript)).toEqual([
      expect.objectContaining({
        reason: "empty_answer",
        attempt: 1,
        message: COPIED_REASONING_RECOVERY,
      }),
    ]);
    expect(transcript.all().some((event) => event.type === "assistant_text" && event.text === COPIED)).toBe(false);
    expect(historyFromEvents(transcript.all()).some((message) => message.content === COPIED)).toBe(false);
  });

  it("interrupts instead of completing after copied answers exhaust the shared allowance", async () => {
    const { turn, sent, transcript } = harness(
      [copiedReply(), copiedReply(), copiedReply()],
      2,
    );
    const result = await turn;

    expect(result.stopReason).toBe("interrupted");
    expect(result.finalText).toBeUndefined();
    expect(result.detail).toContain("copied reasoning after 2 host reminder(s)");
    expect(sent).toHaveLength(3);
    expect(continuations(transcript)).toHaveLength(2);
    for (const request of sent.slice(1)) {
      expect(request.some((message) => message.role === "assistant" && message.content === COPIED)).toBe(false);
    }
    expect(historyFromEvents(transcript.all()).some((message) => message.content === COPIED)).toBe(false);
  });

  it("accepts a genuine long answer with a quoted phrase and code", async () => {
    const code = codeBlock();
    const reasoningProse = text("reasoning", 40);
    const reasoning = `${code}\n${reasoningProse}`;
    const answer = `${code}\n${reasoningProse.split(" ").slice(0, 12).join(" ")}\n${text("original", 100)}`;
    const { turn, sent, transcript } = harness([
      reply({ role: "assistant", content: answer, reasoning_content: reasoning }),
    ]);
    const result = await turn;

    expect(result.stopReason).toBe("completed");
    expect(result.finalText).toBe(answer);
    expect(sent).toHaveLength(1);
    expect(continuations(transcript)).toHaveLength(0);
  });

  it("accepts a long answer when the model supplied no reasoning", async () => {
    const answer = text("original", 300);
    const { turn, sent, transcript } = harness([
      reply({ role: "assistant", content: answer }),
    ]);
    const result = await turn;

    expect(result.stopReason).toBe("completed");
    expect(result.finalText).toBe(answer);
    expect(sent).toHaveLength(1);
    expect(continuations(transcript)).toHaveLength(0);
  });
});
