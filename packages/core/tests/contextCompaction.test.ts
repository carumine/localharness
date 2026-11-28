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
import { validateConfig } from "../src/config/validate.js";
import { COMPACTION_MARKER } from "../src/turn/contextHandoff.js";
import { handoffSummaryOf } from "../src/index.js";
import { historyFromEvents } from "../src/replay.js";
import { Transcript } from "../src/transcript.js";
import { TurnOrchestrator, type GenerateFn } from "../src/orchestrator.js";

/** A read_file that answers every path with its own name. */
function reader(): ToolAdapter & { reads: string[] } {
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
        observations: [{ timestamp: "t", message: `text of ${String(args.path)}`, source: "stdout" }],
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

describe("compaction config", () => {
  it("reads the style and its shares of the window", () => {
    expect(
      validateConfig({
        agent: {
          contextHandoff: {
            enabled: true,
            style: "compact",
            keepRecentRatio: 0.2,
            restoreRatio: 0,
          },
        },
      }).agent.contextHandoff,
    ).toEqual({ triggerRatio: 0.8, style: "compact", keepRecentRatio: 0.2, restoreRatio: 0 });
  });

  it("refuses a share outside the bounds, or one a handoff would ignore", () => {
    expect(() =>
      validateConfig({ agent: { contextHandoff: { enabled: true, style: "summary" } } }),
    ).toThrow(/style.*handoff, compact/);
    expect(() =>
      validateConfig({
        agent: { contextHandoff: { enabled: true, style: "compact", keepRecentRatio: 0.5 } },
      }),
    ).toThrow(/keepRecentRatio.*<= 0.3/);
    expect(() =>
      validateConfig({ agent: { contextHandoff: { enabled: true, restoreRatio: 0.1 } } }),
    ).toThrow(/applies only to style: compact/);
  });
});
