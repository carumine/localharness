/**
 * Compaction: the compact style of a handoff and `/compact`. What the fresh
 * context starts from — summary, current files, newest messages verbatim —
 * and that replay rebuilds the history the live loop went on with.
 */

import { describe, expect, it, vi } from "vitest";
import type {
  ChatMessage,
  ContextHandoffEvent,
  GenerationMetrics,
  RawExecution,
  ToolAdapter,
} from "@localharness/protocol";
import { COMPACTION_MARKER } from "../src/turn/contextHandoff.js";
import { handoffSummaryOf } from "../src/index.js";
import { historyFromEvents } from "../src/replay.js";
import { Transcript } from "../src/transcript.js";
import { TurnOrchestrator, type GenerateFn } from "../src/orchestrator.js";

/** A read_file that answers every path with its own name, or fixed text. */
function reader(text?: string): ToolAdapter & { reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    spec: {
      name: "read_file",
      description: "test read",
      parameters: { type: "object", properties: {} },
      readonly: true,
    },
    async execute(args): Promise<RawExecution> {
      reads.push(String(args.path));
      return {
        observations: [{ timestamp: "t", message: text ?? `text of ${String(args.path)}`, source: "stdout" }],
        changedPaths: [],
      };
    },
    async verify() {
      return { status: "success", details: "ok" };
    },
    forgetConversation: vi.fn(),
  };
}

function read(id: string, path: string): ChatMessage {
  return {
    role: "assistant",
    content: "",
    tool_calls: [
      { id, type: "function", function: { name: "read_file", arguments: JSON.stringify({ path }) } },
    ],
  };
}

const text = (content: string): ChatMessage => ({ role: "assistant", content });
const SUMMARY = "Goal: fix the bug in a.ts.\nNext: patch a.ts and run the tests.";

/** Scripted provider that records what each generation was sent. */
function script(steps: { message: ChatMessage; promptTokens: number }[]) {
  const sent: ChatMessage[][] = [];
  const toolCounts: number[] = [];
  const generate: GenerateFn = async (messages, tools) => {
    sent.push(structuredClone(messages));
    toolCounts.push(tools.length);
    const step = steps.shift();
    if (!step) throw new Error("script exhausted");
    const metrics: GenerationMetrics = { promptTokens: step.promptTokens, completionTokens: 0 };
    return {
      message: step.message,
      finishReason: step.message.tool_calls ? "tool_calls" : "stop",
      metrics,
    };
  };
  return { generate, sent, toolCounts };
}

function compactions(transcript: Transcript): ContextHandoffEvent[] {
  return transcript.all().filter((event): event is ContextHandoffEvent => event.type === "context_handoff");
}

/** Valid assistant/tool exchanges, with enough bytes to exercise every carry step. */
function toolHistory(size: number): ChatMessage[] {
  const history: ChatMessage[] = [];
  for (let index = 0; index < 6; index += 1) {
    history.push(
      { role: "user", content: `u${index}-${"u".repeat(size)}` },
      {
        role: "assistant",
        content: `a${index}-${"a".repeat(size)}`,
        tool_calls: [
          { id: `c${index}`, type: "function", function: { name: "probe", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: `c${index}`, content: `r${index}-${"r".repeat(size)}` },
    );
  }
  return history;
}

/** Add a file to the controller after construction, before the manual compaction. */
function recordFileRead(transcript: Transcript, path: string): void {
  transcript.append({
    type: "tool_call_proposed",
    request: { callId: "recorded-read", name: "read_file", arguments: { path } },
  });
  transcript.append({
    type: "tool_call_finished",
    callId: "recorded-read",
    outcome: {
      status: "succeeded",
      observations: [{ timestamp: "t", source: "stdout", message: "old text" }],
      changedPaths: [{ path, expectedKind: "file", operation: "update" }],
      verification: { status: "success", details: "ok" },
    },
  });
}

async function seededCompaction(historySize: number, contextSize: number) {
  const tool = reader("x".repeat(500));
  const transcript = new Transcript();
  const { generate } = script([{ message: text(SUMMARY), promptTokens: 0 }]);
  const orchestrator = new TurnOrchestrator({
    generate,
    tools: [tool],
    transcript,
    systemMessage: "system rules",
    initialHistory: toolHistory(historySize),
    getContextSize: () => contextSize,
    contextHandoff: {
      triggerRatio: 0.8,
      style: "compact",
      keepRecentRatio: 0.3,
      restoreRatio: 0.3,
    },
  });
  recordFileRead(transcript, "a.ts");
  const result = await orchestrator.compact();
  return { result, event: compactions(transcript)[0], tool };
}

function keptLabels(event: ContextHandoffEvent | undefined): string[] {
  return (event?.keptMessages ?? []).map((message) => {
    if (message.role === "assistant") return message.content.slice(0, 2);
    if (message.role === "tool") return message.tool_call_id ?? "tool";
    return "user";
  });
}

describe("compaction", () => {
  it("starts the fresh context from the summary and the current text of recent files", async () => {
    const tool = reader();
    const { generate, sent, toolCounts } = script([
      { message: read("c1", "b.ts"), promptTokens: 40_000 },
      { message: read("c2", "a.ts"), promptTokens: 85_000 },
      { message: text(SUMMARY), promptTokens: 86_000 },
      { message: text("done"), promptTokens: 5_000 },
    ]);
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [tool],
      transcript,
      systemMessage: "system rules",
      getContextSize: () => 100_000,
      contextHandoff: { triggerRatio: 0.8, style: "compact", keepRecentRatio: 0 },
    }).runTurn("fix the bug in a.ts");

    expect(result.stopReason).toBe("completed");
    expect(toolCounts).toEqual([2, 2, 2, 2]);
    expect(sent[2]!.at(-1)?.content).toContain(COMPACTION_MARKER);
    expect(sent[2]!.at(-1)?.content).toContain("Errors:");

    const fresh = sent[3]!;
    expect(fresh).toHaveLength(2);
    expect(fresh[0]).toEqual({ role: "system", content: "system rules" });
    const start = fresh[1]!.content as string;
    expect(start.startsWith(COMPACTION_MARKER)).toBe(true);
    expect(start).toContain("1. fix the bug in a.ts");
    expect(start).toContain(SUMMARY);
    // The files, newest first, read from disk at the compaction.
    expect(start.indexOf('<file path="a.ts">\ntext of a.ts\n</file>')).toBeGreaterThan(-1);
    expect(start.indexOf('<file path="a.ts">')).toBeLessThan(start.indexOf('<file path="b.ts">'));
    expect(tool.reads).toEqual(["b.ts", "a.ts", "a.ts", "b.ts"]);
    expect(handoffSummaryOf(start)).toBe(SUMMARY);

    const [event] = compactions(transcript);
    expect(event).toMatchObject({
      reason: "context_pressure",
      style: "compact",
      noteSource: "model",
      restoredFiles: ["a.ts", "b.ts"],
      message: start,
    });
    expect(event!.keptMessages).toBeUndefined();
    expect(historyFromEvents(transcript.all())).toEqual([
      { role: "user", content: start },
      { role: "assistant", content: "done" },
    ]);
  });

  it("keeps the newest messages verbatim, from an assistant message, and does not reload what they show", async () => {
    const tool = reader();
    const { generate, sent } = script([
      { message: read("c1", "b.ts"), promptTokens: 40_000 },
      { message: read("c2", "a.ts"), promptTokens: 85_000 },
      { message: text(SUMMARY), promptTokens: 86_000 },
      { message: text("done"), promptTokens: 5_000 },
    ]);
    const transcript = new Transcript();
    await new TurnOrchestrator({
      generate,
      tools: [tool],
      transcript,
      systemMessage: "system rules",
      getContextSize: () => 100_000,
      contextHandoff: { triggerRatio: 0.8, style: "compact" },
    }).runTurn("fix the bug in a.ts");

    const fresh = sent[3]!;
    // system, compaction, then the last exchange: the call and its result.
    expect(fresh).toHaveLength(4);
    expect(fresh[2]).toMatchObject({ role: "assistant", tool_calls: [{ id: "c2" }] });
    expect(fresh[3]).toMatchObject({ role: "tool", tool_call_id: "c2" });
    const start = fresh[1]!.content as string;
    expect(start).toContain("the most recent messages follow this one unchanged");
    expect(start).not.toContain('<file path="a.ts">');
    expect(start).toContain('<file path="b.ts">');

    const [event] = compactions(transcript);
    expect(event!.keptMessages).toHaveLength(2);
    expect(event!.restoredFiles).toEqual(["b.ts"]);
    // Replay rebuilds the same history the live loop continued with.
    expect(historyFromEvents(transcript.all())).toEqual([
      ...fresh.slice(1),
      { role: "assistant", content: "done" },
    ]);
  });

  it("keeps reasoning in retained messages and sends it on later turns", async () => {
    const { generate, sent } = script([
      { message: text(SUMMARY), promptTokens: 2_000 },
      { message: text("next answer"), promptTokens: 1_000 },
      { message: text("later answer"), promptTokens: 1_000 },
    ]);
    const transcript = new Transcript();
    const orchestrator = new TurnOrchestrator({
      generate,
      tools: [],
      transcript,
      systemMessage: "system rules",
      initialHistory: [
        { role: "user", content: "first" },
        { role: "assistant", content: "first answer", reasoning_content: "old reasoning" },
        { role: "user", content: "second" },
        { role: "assistant", content: "recent answer", reasoning_content: "recent reasoning" },
      ],
      getContextSize: () => 100_000,
      contextHandoff: { style: "compact", keepRecentRatio: 0.3, restoreRatio: 0 },
    });

    expect(await orchestrator.compact()).toMatchObject({ compacted: true });
    await orchestrator.runTurn("next");
    await orchestrator.runTurn("later");

    const [event] = compactions(transcript);
    expect(event?.keptMessages).toHaveLength(1);
    expect(event?.keptMessages?.[0]?.reasoning_content).toBe("recent reasoning");
    for (const request of [sent[1], sent[2]]) {
      expect(request?.some((message) => message.reasoning_content === "recent reasoning")).toBe(true);
    }
  });

  it("restores the file named by the user request first", async () => {
    const tool = reader();
    const transcript = new Transcript();
    const { generate } = script([{ message: text(SUMMARY), promptTokens: 2_000 }]);
    const orchestrator = new TurnOrchestrator({
      generate,
      tools: [tool],
      transcript,
      systemMessage: "system rules",
      initialHistory: [
        { role: "user", content: "fix b.ts" },
        { role: "assistant", content: "answer" },
      ],
      getContextSize: () => 100_000,
      contextHandoff: { style: "compact", keepRecentRatio: 0, restoreRatio: 0.3 },
    });
    recordFileRead(transcript, "b.ts");
    recordFileRead(transcript, "a.ts");

    expect(await orchestrator.compact()).toMatchObject({ compacted: true });

    const [event] = compactions(transcript);
    expect(event?.restoredFiles).toEqual(["b.ts", "a.ts"]);
    expect(tool.reads).toEqual(["b.ts", "a.ts"]);
  });

  it("compacts between turns on /compact, with the user's focus, whatever the profile says", async () => {
    const { generate, sent, toolCounts } = script([
      { message: text("hello"), promptTokens: 2_000 },
      { message: text(SUMMARY), promptTokens: 2_100 },
      { message: text("next answer"), promptTokens: 1_000 },
    ]);
    const transcript = new Transcript();
    const orchestrator = new TurnOrchestrator({
      generate,
      tools: [reader()],
      transcript,
      systemMessage: "system rules",
      getContextSize: () => 32_000,
    });
    await orchestrator.runTurn("hi");
    const result = await orchestrator.compact("  keep the\nAPI decisions ");
    expect(result.compacted).toBe(true);
    expect(toolCounts[1]).toBe(2);
    const ask = sent[1]!.at(-1)?.content as string;
    expect(ask).toContain("The user asked to compact this conversation (6% of the context window).");
    expect(ask).toContain("keep in particular: keep the API decisions");

    await orchestrator.runTurn("and now?");
    const fresh = sent[2]!;
    expect(fresh.map((message) => message.role)).toEqual(["system", "user", "user"]);
    const start = fresh[1]!.content as string;
    expect(start).toContain("The user compacted the conversation at 2000 of 32000 tokens.");
    expect(start).toContain("Answer the user's next message with all of this in mind.");

    const [event] = compactions(transcript);
    expect(event).toMatchObject({ reason: "manual", style: "compact", focus: "keep the API decisions" });
    expect(historyFromEvents(transcript.all())).toEqual([
      ...fresh.slice(1),
      { role: "assistant", content: "next answer" },
    ]);
  });

  it("changes nothing when there is no answer yet, or no usable summary", async () => {
    const { generate, sent } = script([
      { message: text("hello"), promptTokens: 2_000 },
      { message: text("<tool_call><function=read_file>"), promptTokens: 2_100 },
      { message: text("let me look at it"), promptTokens: 2_100 },
      { message: text("next answer"), promptTokens: 2_200 },
    ]);
    const transcript = new Transcript();
    const orchestrator = new TurnOrchestrator({
      generate,
      tools: [reader()],
      transcript,
      systemMessage: "system rules",
    });
    expect(await orchestrator.compact()).toEqual({ compacted: false, detail: "nothing to compact yet" });
    await orchestrator.runTurn("hi");
    const declined = await orchestrator.compact();
    expect(declined.compacted).toBe(false);
    expect(declined.detail).toContain("did not write a usable summary");
    expect(compactions(transcript)).toHaveLength(0);

    await orchestrator.runTurn("still there?");
    expect(sent[3]).toEqual([
      { role: "system", content: "system rules" },
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
      { role: "user", content: "still there?" },
    ]);
  });

  it("composes the system prompt again, so memory saved in the session reaches the fresh context", async () => {
    const { generate, sent } = script([
      { message: text("hello"), promptTokens: 2_000 },
      { message: text(SUMMARY), promptTokens: 2_100 },
      { message: text("next answer"), promptTokens: 1_000 },
    ]);
    const refreshSystemPrompt = vi.fn(async () => ({ message: "system rules\n\nmemory: a fact" }));
    const orchestrator = new TurnOrchestrator({
      generate,
      tools: [],
      transcript: new Transcript(),
      systemMessage: "system rules",
      refreshSystemPrompt,
    });
    await orchestrator.runTurn("hi");
    await orchestrator.compact();
    await orchestrator.runTurn("and now?");
    expect(refreshSystemPrompt).toHaveBeenCalledTimes(1);
    expect(sent[2]![0]).toEqual({ role: "system", content: "system rules\n\nmemory: a fact" });
  });
});

describe("compaction fallback", () => {
  const fullTail = [
    "a1", "c1", "user", "a2", "c2", "user", "a3", "c3", "user", "a4", "c4", "user", "a5", "c5",
  ];

  // These sizes put each conversation on a different side of the unchanged
  // byte estimate, while every retained tail contains complete tool exchanges.
  it.each([
    { name: "full tail with files", historySize: 50, contextSize: 4_000, kept: fullTail, files: true },
    { name: "full tail without files", historySize: 100, contextSize: 4_000, kept: fullTail, files: false },
    {
      name: "half tail",
      historySize: 200,
      contextSize: 5_000,
      kept: ["a3", "c3", "user", "a4", "c4", "user", "a5", "c5"],
      files: false,
    },
    {
      name: "quarter tail",
      historySize: 200,
      contextSize: 4_000,
      kept: ["a4", "c4", "user", "a5", "c5"],
      files: false,
    },
    { name: "summary only", historySize: 300, contextSize: 3_000, kept: [], files: false },
  ])("installs the $name step", async ({ historySize, contextSize, kept, files }) => {
    const { result, event, tool } = await seededCompaction(historySize, contextSize);
    expect(result.compacted).toBe(true);
    const handoff = event!;
    expect(keptLabels(handoff)).toEqual(kept);
    expect(handoff.keptMessages ?? []).toHaveLength(kept.length);
    expect(handoff.message.includes("the most recent messages follow this one unchanged")).toBe(kept.length > 0);
    expect(handoff.restoredFiles).toEqual(files ? ["a.ts"] : undefined);
    expect(handoff.message.includes('<file path="a.ts">')).toBe(files);
    // Candidate evaluation reuses the one disk read, even when files are dropped.
    expect(tool.reads).toEqual(["a.ts"]);

    const retained = handoff.keptMessages ?? [];
    if (retained.length > 0) expect(retained[0]?.role).toBe("assistant");
    for (const [index, message] of retained.entries()) {
      if (message.role !== "tool") continue;
      const callId = message.tool_call_id;
      expect(
        retained.slice(0, index).some(
          (candidate) =>
            candidate.role === "assistant" &&
            candidate.tool_calls?.some((call) => call.id === callId),
        ),
      ).toBe(true);
    }
  });

  it("keeps an automatic turn alive when even the summary is too large", async () => {
    const oversizedSummary = `Goal: ${"detail ".repeat(2_000)}\nNext: finish`;
    const { generate, sent } = script([
      { message: read("c1", "a.ts"), promptTokens: 850 },
      { message: text(oversizedSummary), promptTokens: 0 },
      { message: text("done"), promptTokens: 100 },
    ]);
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [reader()],
      transcript,
      systemMessage: "system rules",
      getContextSize: () => 1_000,
      contextHandoff: {
        triggerRatio: 0.8,
        style: "compact",
        keepRecentRatio: 0.3,
        restoreRatio: 0.1,
      },
    }).runTurn("go");

    expect(result.stopReason).toBe("completed");
    expect(result.finalText).toBe("done");
    const [event] = compactions(transcript);
    expect(event).toMatchObject({
      reason: "context_pressure",
      style: "compact",
      noteSource: "model",
    });
    expect(event?.keptMessages).toBeUndefined();
    expect(event?.restoredFiles).toBeUndefined();
    expect(sent[2]?.at(-1)?.content).toBe(event?.message);
  });

  it("declines an oversized /compact without changing the conversation", async () => {
    const oversizedSummary = `Goal: ${"detail ".repeat(2_000)}\nNext: finish`;
    const initialHistory: ChatMessage[] = [
      { role: "user", content: "work" },
      text("original answer"),
    ];
    const { generate, sent } = script([
      { message: text(oversizedSummary), promptTokens: 0 },
      { message: text("continued"), promptTokens: 100 },
    ]);
    const transcript = new Transcript();
    const orchestrator = new TurnOrchestrator({
      generate,
      tools: [],
      transcript,
      systemMessage: "system rules",
      initialHistory,
      getContextSize: () => 1_000,
    });

    const declined = await orchestrator.compact();
    expect(declined.compacted).toBe(false);
    expect(declined.detail).toContain("replacement exceeds estimated context budget");
    expect(compactions(transcript)).toHaveLength(0);

    const result = await orchestrator.runTurn("continue");
    expect(result.stopReason).toBe("completed");
    expect(sent[1]).toEqual([
      { role: "system", content: "system rules" },
      ...initialHistory,
      { role: "user", content: "continue" },
    ]);
  });
});
