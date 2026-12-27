/**
 * The ceiling on one tool result: what it cuts, what it leaves alone, that a
 * refused request is sent again with its newest results cut instead of losing
 * the conversation, and that replay rebuilds the bytes the provider received.
 */

import { describe, expect, it } from "vitest";
import type {
  ChatMessage,
  GenerationMetrics,
  RawExecution,
  ToolAdapter,
  ToolResultCappedEvent,
} from "@localharness/protocol";
import { utf8Bytes } from "../src/bytes.js";
import { historyFromEvents } from "../src/replay.js";
import { Transcript } from "../src/transcript.js";
import { TurnOrchestrator, type GenerateFn } from "../src/orchestrator.js";
import { outcomeForModel } from "../src/turn/messages.js";
import { capToolMessage, keepHeadAndTail, toolResultCapBytes } from "../src/turn/resultCap.js";

const lines = (count: number, prefix = "line"): string =>
  Array.from({ length: count }, (_, index) => `${prefix} ${index} ${"x".repeat(40)}`).join("\n");

const succeeded = (output: string): string =>
  outcomeForModel({
    status: "succeeded",
    observations: [{ timestamp: "t", message: output, source: "stdout" }],
    changedPaths: [],
    verification: { status: "success", details: "exit code 0" },
  });

const countLines = (text: string): number => {
  if (text === "") return 0;
  return 1 + (text.match(/\n/g)?.length ?? 0);
};

describe("keepHeadAndTail", () => {
  it("leaves text that fits within the limit untouched", () => {
    const text = "short\ntext";
    expect(keepHeadAndTail(text, utf8Bytes(text))).toBeUndefined();
    expect(keepHeadAndTail(text, utf8Bytes(text) + 20)).toBeUndefined();
  });

  it("keeps verbatim ends and accounts for every byte and line", () => {
    const text = lines(40);
    const limit = 120;
    const kept = keepHeadAndTail(text, limit);
    expect(kept).toBeDefined();
    const { head, tail, elidedBytes, elidedLines } = kept!;

    expect(text.startsWith(head)).toBe(true);
    expect(text.endsWith(tail)).toBe(true);
    expect(utf8Bytes(head) + utf8Bytes(tail) + elidedBytes).toBe(utf8Bytes(text));
    expect(countLines(head) + countLines(tail) + elidedLines).toBe(countLines(text));
    expect(utf8Bytes(head) + utf8Bytes(tail)).toBeLessThanOrEqual(limit);
  });

  it("never splits multi-byte characters at any of forty consecutive limits", () => {
    const text = `${"è".repeat(24)}\n${"漢".repeat(24)}\n${"🙂".repeat(24)}`;

    for (let limit = 1; limit <= 40; limit += 1) {
      const kept = keepHeadAndTail(text, limit);
      expect(kept).toBeDefined();
      const { head, tail, elidedBytes } = kept!;
      expect(head).not.toContain("�");
      expect(tail).not.toContain("�");
      expect(text.startsWith(head)).toBe(true);
      expect(text.endsWith(tail)).toBe(true);
      expect(utf8Bytes(head) + utf8Bytes(tail) + elidedBytes).toBe(utf8Bytes(text));
      expect(utf8Bytes(head) + utf8Bytes(tail)).toBeLessThanOrEqual(limit);
    }
  });

  it("cuts a single enormous line even without a line boundary", () => {
    const text = "x".repeat(50_000);
    const kept = keepHeadAndTail(text, 256);
    expect(kept).toBeDefined();
    expect(utf8Bytes(kept!.head) + utf8Bytes(kept!.tail)).toBeLessThan(utf8Bytes(text));
    expect(utf8Bytes(kept!.head) + utf8Bytes(kept!.tail)).toBeLessThanOrEqual(256);
  });
});

describe("toolResultCapBytes", () => {
  it("is a share of the window in bytes, and absent without a window or a share", () => {
    // 45,056 tokens x 0.2 x 3.5 bytes a token.
    expect(toolResultCapBytes(45_056, 0.2)).toBe(31_539);
    expect(toolResultCapBytes(196_608, 0.2)).toBe(137_625);
    expect(toolResultCapBytes(undefined, 0.2)).toBeUndefined();
    expect(toolResultCapBytes(45_056, 0)).toBeUndefined();
    expect(toolResultCapBytes(45_056, undefined)).toBeUndefined();
    // Never so small that only the marker is left.
    expect(toolResultCapBytes(2_048, 0.05)).toBe(1_024);
  });
});

describe("capToolMessage", () => {
  it("leaves a message that fits exactly as it is", () => {
    expect(capToolMessage(succeeded("short"), 4_096, "run_command")).toBeUndefined();
  });

  it("keeps the head, the tail, the status and the verification, and says how to get the rest", () => {
    const content = succeeded(lines(4_000));
    const capped = capToolMessage(content, 8_192, "search_text");
    expect(capped).toBeDefined();
    expect(capped!.originalBytes).toBe(utf8Bytes(content));
    expect(capped!.cappedBytes).toBe(utf8Bytes(capped!.content));
    expect(capped!.cappedBytes).toBeLessThanOrEqual(8_192);
    // The ceiling is used, not just respected: what fits is kept.
    expect(capped!.cappedBytes).toBeGreaterThan(8_192 * 0.97);
    const parsed = JSON.parse(capped!.content);
    expect(parsed.status).toBe("succeeded");
    expect(parsed.verification).toBe("exit code 0");
    expect(parsed.output.startsWith("line 0 ")).toBe(true);
    expect(parsed.output.endsWith(`line 3999 ${"x".repeat(40)}`)).toBe(true);
    expect(parsed.output).toMatch(
      /\[\.\.\. LocalHarness host: \d+ bytes \(\d+ lines\) of this result were left out/u,
    );
    expect(parsed.output).toContain("one result may take 8192 bytes of the context window");
    expect(parsed.output).toContain("re-run search_text with a narrower pattern or path");
  });

  it("stays under the ceiling when escaping makes the text longer in JSON", () => {
    // Quotes, backslashes and newlines each take two bytes once serialized.
    const content = succeeded('"\\\n'.repeat(20_000));
    const capped = capToolMessage(content, 4_096, undefined);
    expect(capped!.cappedBytes).toBeLessThanOrEqual(4_096);
    expect(capped!.cappedBytes).toBeGreaterThan(4_096 * 0.9);
    expect(JSON.parse(capped!.content).output).toContain("call the tool again with narrower arguments");
  });

  it("cuts a failed result too, keeping the error", () => {
    const content = outcomeForModel({
      status: "failed",
      observations: [{ timestamp: "t", message: lines(4_000), source: "stderr" }],
      changedPaths: [],
      error: { code: "EXIT_NONZERO", message: "exit code 2" },
    });
    const capped = capToolMessage(content, 4_096, "run_command");
    expect(capped!.cappedBytes).toBeLessThanOrEqual(4_096);
    expect(JSON.parse(capped!.content).error).toEqual({ code: "EXIT_NONZERO", message: "exit code 2" });
  });

  it("is deterministic, and leaves alone what the host did not serialize", () => {
    const content = succeeded(lines(4_000));
    expect(capToolMessage(content, 8_192, "run_command")).toEqual(
      capToolMessage(content, 8_192, "run_command"),
    );
    expect(capToolMessage("x".repeat(10_000), 4_096, "run_command")).toBeUndefined();
  });
});

function bigTool(name: string, output: string): ToolAdapter {
  return {
    spec: {
      name,
      description: "test tool",
      parameters: { type: "object", properties: {} },
      readonly: true,
    },
    async execute(): Promise<RawExecution> {
      return {
        observations: [{ timestamp: "t", message: output, source: "stdout" }],
        changedPaths: [],
      };
    },
    async verify() {
      return { status: "success", details: "ok" };
    },
  };
}

const call = (name: string, id = "c1"): ChatMessage => ({
  role: "assistant",
  content: "",
  tool_calls: [{ id, type: "function", function: { name, arguments: "{}" } }],
});
const text = (content: string): ChatMessage => ({ role: "assistant", content });

interface Step {
  message?: ChatMessage;
  error?: Error;
  promptTokens: number;
}

function script(steps: Step[]): { generate: GenerateFn; sent: ChatMessage[][] } {
  const sent: ChatMessage[][] = [];
  const generate: GenerateFn = async (messages) => {
    sent.push(structuredClone([...messages]));
    const step = steps.shift();
    if (!step) throw new Error("script exhausted");
    if (step.error) throw step.error;
    const metrics: GenerationMetrics = { promptTokens: step.promptTokens, completionTokens: 0 };
    return {
      message: step.message!,
      finishReason: step.message!.tool_calls ? "tool_calls" : "stop",
      metrics,
    };
  };
  return { generate, sent };
}

const capped = (transcript: Transcript): ToolResultCappedEvent[] =>
  transcript.all().filter((event): event is ToolResultCappedEvent => event.type === "tool_result_capped");

const refused = (stated: { promptTokens: number; contextSize: number }): Error =>
  Object.assign(new Error("request exceeds the available context size"), {
    code: "PROVIDER_CONTEXT_EXCEEDED",
    contextOverflow: stated,
  });

describe("a tool result larger than its share of the window", () => {
  // A recorded session: a 107 KB search_text in a 45,056-token window.
  const status = lines(2_200, "M repository/path/to/file");

  it("enters the conversation cut, with the complete outcome kept in the transcript", async () => {
    expect(utf8Bytes(status)).toBeGreaterThan(100_000);
    const { generate, sent } = script([
      { message: call("search_text"), promptTokens: 28_345 },
      { message: text("done"), promptTokens: 37_000 },
    ]);
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [bigTool("search_text", status)],
      transcript,
      getContextSize: () => 45_056,
      toolResultContextShare: 0.2,
    }).runTurn("what changed?");

    expect(result.stopReason).toBe("completed");
    const delivered = sent[1]!.find((message) => message.role === "tool")!.content as string;
    expect(utf8Bytes(delivered)).toBeLessThanOrEqual(31_539);
    expect(JSON.parse(delivered).output).toContain("of this result were left out");
    expect(capped(transcript)).toEqual([
      expect.objectContaining({
        callId: "c1",
        tool: "search_text",
        reason: "context_share",
        capBytes: 31_539,
        cappedBytes: utf8Bytes(delivered),
      }),
    ]);
    // The audit log keeps every byte the tool produced.
    const finished = transcript.all().find((event) => event.type === "tool_call_finished");
    expect(finished?.type === "tool_call_finished" && finished.outcome.observations[0]!.message).toBe(status);
    // Replay rebuilds the same message without knowing the window.
    expect(historyFromEvents(transcript.all())).toEqual([...sent[1]!, text("done")]);
  });

  it("is delivered whole when the host passes no share, as before", async () => {
    const { generate, sent } = script([
      { message: call("search_text"), promptTokens: 28_345 },
      { message: text("done"), promptTokens: 60_000 },
    ]);
    const transcript = new Transcript();
    await new TurnOrchestrator({
      generate,
      tools: [bigTool("search_text", status)],
      transcript,
      getContextSize: () => 45_056,
    }).runTurn("what changed?");
    const delivered = sent[1]!.find((message) => message.role === "tool")!.content as string;
    expect(JSON.parse(delivered).output).toBe(status);
    expect(capped(transcript)).toEqual([]);
  });
});

describe("a request refused for the results it carried", () => {
  const status = lines(2_200, "M repository/path/to/file");

  it("is sent again with those results cut, and the conversation stays whole", async () => {
    const { generate, sent } = script([
      { message: call("search_text"), promptTokens: 28_345 },
      { error: refused({ promptTokens: 60_590, contextSize: 49_152 }), promptTokens: 0 },
      { message: text("done"), promptTokens: 31_000 },
    ]);
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [bigTool("search_text", status)],
      transcript,
      systemMessage: "system rules",
      getContextSize: () => 45_056,
      contextHandoff: { triggerRatio: 0.8 },
    }).runTurn("what changed?");

    expect(result.stopReason).toBe("completed");
    expect(result.finalText).toBe("done");
    // Three requests and no handoff: nothing was thrown away, no note asked.
    expect(sent).toHaveLength(3);
    expect(transcript.all().some((event) => event.type === "context_handoff")).toBe(false);
    // The retry is the refused request, with one message shorter.
    const [, refusedRequest, retry] = sent as [ChatMessage[], ChatMessage[], ChatMessage[]];
    expect(retry).toHaveLength(refusedRequest.length);
    expect(retry.slice(0, -1)).toEqual(refusedRequest.slice(0, -1));
    const before = refusedRequest.at(-1)!.content as string;
    const after = retry.at(-1)!.content as string;
    expect(JSON.parse(before).output).toBe(status);
    expect(JSON.parse(after).status).toBe("succeeded");
    expect(JSON.parse(after).output).toContain("of this result were left out");
    // Under the handoff trigger, so the next checkpoint does not hand over
    // either: 33,792 tokens of target, 28,345 measured, about 3.3 bytes each.
    const [event] = capped(transcript);
    expect(event).toMatchObject({
      callId: "c1",
      tool: "search_text",
      reason: "provider_rejected",
      originalBytes: utf8Bytes(before),
      cappedBytes: utf8Bytes(after),
    });
    expect(utf8Bytes(after)).toBeLessThanOrEqual(event!.capBytes);
    expect(28_345 + utf8Bytes(after) / 3.3).toBeLessThan(45_056 * 0.8);
    expect(historyFromEvents(transcript.all())).toEqual([...retry.slice(1), text("done")]);
  });

  it("goes on to the handoff when the cut request is refused as well", async () => {
    const { generate, sent } = script([
      { message: call("search_text"), promptTokens: 28_345 },
      { error: refused({ promptTokens: 60_590, contextSize: 49_152 }), promptTokens: 0 },
      { error: refused({ promptTokens: 50_000, contextSize: 49_152 }), promptTokens: 0 },
      { message: text("Goal: see what changed.\nNext: narrow search_text to one repository."), promptTokens: 29_000 },
      { message: text("done"), promptTokens: 3_000 },
    ]);
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [bigTool("search_text", status)],
      transcript,
      systemMessage: "system rules",
      getContextSize: () => 45_056,
      contextHandoff: { triggerRatio: 0.8 },
    }).runTurn("what changed?");

    expect(result.stopReason).toBe("completed");
    expect(sent).toHaveLength(5);
    // One cut, then the handoff the turn would have taken at once.
    expect(capped(transcript)).toHaveLength(1);
    expect(
      transcript.all().filter((event) => event.type === "context_handoff"),
    ).toEqual([expect.objectContaining({ reason: "provider_rejected", noteSource: "model" })]);
  });

  it("keeps small results whole and cuts the large one of the same batch", async () => {
    const both: ChatMessage = {
      role: "assistant",
      content: "",
      tool_calls: [
        { id: "c1", type: "function", function: { name: "small", arguments: "{}" } },
        { id: "c2", type: "function", function: { name: "search_text", arguments: "{}" } },
      ],
    };
    const { generate, sent } = script([
      { message: both, promptTokens: 28_345 },
      { error: refused({ promptTokens: 60_590, contextSize: 49_152 }), promptTokens: 0 },
      { message: text("done"), promptTokens: 31_000 },
    ]);
    const transcript = new Transcript();
    await new TurnOrchestrator({
      generate,
      tools: [bigTool("small", "three lines\nof\noutput"), bigTool("search_text", status)],
      transcript,
      getContextSize: () => 45_056,
    }).runTurn("what changed?");

    const results = sent[2]!.filter((message) => message.role === "tool");
    expect(JSON.parse(results[0]!.content as string).output).toBe("three lines\nof\noutput");
    expect(JSON.parse(results[1]!.content as string).output).toContain("of this result were left out");
    expect(capped(transcript).map((event) => event.callId)).toEqual(["c2"]);
  });

  it("ends the turn as before when there is no result to cut", async () => {
    const { generate } = script([
      { error: refused({ promptTokens: 60_590, contextSize: 49_152 }), promptTokens: 0 },
    ]);
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [bigTool("search_text", status)],
      transcript,
      getContextSize: () => 45_056,
    }).runTurn("x".repeat(200_000));
    expect(result.stopReason).toBe("context_exhausted");
    expect(capped(transcript)).toEqual([]);
  });
});
