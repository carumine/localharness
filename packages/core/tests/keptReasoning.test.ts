/**
 * The messages a compaction keeps verbatim (`context_handoff.keptMessages`)
 * carry the reasoning they were sent with. A rebuild gives it back only when
 * the history returns to the endpoint that wrote it (`keptReasoning`, which
 * the host sets for a local endpoint in an exact rebuild); every other rebuild
 * sends those messages without it.
 */

import { describe, expect, it } from "vitest";
import type { ChatMessage, GenerationMetrics, RawExecution, ToolAdapter } from "@localharness/protocol";
import { conversationFromEvents, historyFromEvents } from "../src/replay.js";
import { Transcript } from "../src/transcript.js";
import { TurnOrchestrator, type GenerateFn } from "../src/orchestrator.js";

const reader: ToolAdapter = {
  spec: {
    name: "read_file",
    description: "test read",
    parameters: { type: "object", properties: {} },
    readonly: true,
  },
  async execute(args): Promise<RawExecution> {
    return {
      observations: [{ timestamp: "t", message: `text of ${String(args.path)}`, source: "stdout" }],
      changedPaths: [],
    };
  },
  async verify() {
    return { status: "success", details: "ok" };
  },
};

const read = (id: string, path: string, reasoning: string): ChatMessage => ({
  role: "assistant",
  content: "",
  reasoning_content: reasoning,
  tool_calls: [{ id, type: "function", function: { name: "read_file", arguments: JSON.stringify({ path }) } }],
});
const text = (content: string, reasoning?: string): ChatMessage => ({
  role: "assistant",
  content,
  ...(reasoning ? { reasoning_content: reasoning } : {}),
});

const KEPT_THOUGHT = "kept thought: a.ts holds the bug";

/** Turn 1 compacts and keeps the last exchange; turn 2 is one answer. */
function steps(): { message: ChatMessage; promptTokens: number }[] {
  return [
    { message: read("c1", "b.ts", "first look at b.ts"), promptTokens: 40_000 },
    { message: read("c2", "a.ts", KEPT_THOUGHT), promptTokens: 85_000 },
    { message: text("Goal: fix a.ts.\nNext: patch it."), promptTokens: 86_000 },
    { message: text("done", "finished"), promptTokens: 5_000 },
    { message: text("second answer", "second thought"), promptTokens: 6_000 },
  ];
}

function scripted(script: { message: ChatMessage; promptTokens: number }[]) {
  const sent: ChatMessage[][] = [];
  const generate: GenerateFn = async (messages) => {
    sent.push(structuredClone(messages));
    const step = script.shift();
    if (!step) throw new Error("script exhausted");
    const metrics: GenerationMetrics = { promptTokens: step.promptTokens, completionTokens: 0 };
    return {
      message: structuredClone(step.message),
      finishReason: step.message.tool_calls ? "tool_calls" : "stop",
      metrics,
    };
  };
  return { generate, sent };
}

const options = (generate: GenerateFn, transcript: Transcript) => ({
  generate,
  tools: [reader],
  transcript,
  systemMessage: "system rules",
  getContextSize: () => 100_000,
  contextHandoff: { triggerRatio: 0.8, style: "compact" as const },
});

/** Live: both turns in one session. Rebuilt: turn 2 in a session rebuilt after turn 1. */
async function liveAndRebuilt(keptReasoning: boolean | undefined) {
  const live = scripted(steps());
  const liveSession = new TurnOrchestrator(options(live.generate, new Transcript()));
  await liveSession.runTurn("fix the bug in a.ts");
  await liveSession.runTurn("and now?");

  const first = scripted(steps().slice(0, 4));
  const transcript = new Transcript();
  await new TurnOrchestrator(options(first.generate, transcript)).runTurn("fix the bug in a.ts");
  const events = [...transcript.all()];
  const conversation = conversationFromEvents(
    events,
    undefined,
    keptReasoning === undefined ? {} : { keptReasoning },
  );
  const after = scripted(steps().slice(4));
  await new TurnOrchestrator({
    ...options(after.generate, new Transcript(undefined, events.at(-1)!.seq + 1)),
    initialHistory: conversation.history,
    initialReminders: conversation.reminders,
  }).runTurn("and now?");
  return { live: live.sent.at(-1)!, rebuilt: after.sent.at(-1)!, events, conversation };
}

describe("reasoning of the messages a compaction kept", () => {
  it("is in the transcript (the case is real)", async () => {
    const { events } = await liveAndRebuilt(true);
    const handoff = events.find((event) => event.type === "context_handoff");
    expect(handoff?.type === "context_handoff" && handoff.keptMessages?.[0]?.reasoning_content).toBe(KEPT_THOUGHT);
  });

  it("stays for the same local endpoint: the next request is the live one, prefix whole", async () => {
    const { live, rebuilt, conversation } = await liveAndRebuilt(true);
    expect(rebuilt).toEqual(live);
    expect(JSON.stringify(rebuilt)).toContain(KEPT_THOUGHT);
    expect(conversation.reasoningMessages).toBeGreaterThan(0);
  });

  it("goes for any other endpoint (keptReasoning false or absent), and nothing else changes", async () => {
    for (const keptReasoning of [false, undefined]) {
      const { live, rebuilt } = await liveAndRebuilt(keptReasoning);
      expect(JSON.stringify(rebuilt)).not.toContain(KEPT_THOUGHT);
      const strip = (messages: ChatMessage[]) =>
        messages.map((message) => {
          if (message.reasoning_content !== KEPT_THOUGHT) return message;
          const { reasoning_content: _dropped, ...rest } = message;
          return rest;
        });
      expect(rebuilt).toEqual(strip(live));
    }
  });

  it("goes in historyFromEvents (profile switch, undo): no reasoning at all", async () => {
    const { events } = await liveAndRebuilt(true);
    const plain = historyFromEvents(events);
    expect(plain.some((message) => "reasoning_content" in message)).toBe(false);
    expect(plain.some((message) => message.role === "assistant" && message.tool_calls?.[0]?.id === "c2")).toBe(true);
  });
});
