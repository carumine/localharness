/**
 * Fresh-context handoff: when it fires, what the fresh context starts from,
 * and that replay rebuilds the same history the live loop continued with.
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
import {
  ContextHandoffController,
  HANDOFF_MARKER,
  handoffNoteProblem,
  handoffNoteWords,
} from "../src/turn/contextHandoff.js";
import { TURN_GUARDS, handoffTriggerFor } from "../src/autotune.js";
import { historyFromEvents } from "../src/replay.js";
import { Transcript } from "../src/transcript.js";
import { TurnOrchestrator, type GenerateFn } from "../src/orchestrator.js";

function readAdapter(forget = vi.fn()): ToolAdapter & { forget: typeof forget } {
  return {
    forget,
    spec: {
      name: "read_file",
      description: "test read",
      parameters: { type: "object", properties: {} },
      readonly: true,
    },
    async execute(): Promise<RawExecution> {
      return {
        observations: [{ timestamp: "t", message: "file text", source: "stdout" }],
        changedPaths: [],
      };
    },
    async verify() {
      return { status: "success", details: "ok" };
    },
    forgetConversation: forget,
  };
}

function call(id = "c1"): ChatMessage {
  return {
    role: "assistant",
    content: "",
    tool_calls: [
      { id, type: "function", function: { name: "read_file", arguments: '{"path":"a.ts"}' } },
    ],
  };
}

interface Step {
  message?: ChatMessage;
  error?: Error;
  promptTokens: number;
}

/** Scripted provider that records what each generation was sent. */
function script(steps: Step[]): { generate: GenerateFn; sent: ChatMessage[][]; toolCounts: number[] } {
  const sent: ChatMessage[][] = [];
  const toolCounts: number[] = [];
  const generate: GenerateFn = async (messages, tools) => {
    sent.push([...messages]);
    // the handoff request carries the same schemas, so the cached prefix holds
    toolCounts.push(tools.length);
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
  return { generate, sent, toolCounts };
}

function handoffs(transcript: Transcript): ContextHandoffEvent[] {
  return transcript.all().filter((event): event is ContextHandoffEvent => event.type === "context_handoff");
}

const text = (content: string): ChatMessage => ({ role: "assistant", content });

describe("context handoff", () => {
  it("continues the turn in a fresh context once a tool batch crosses the trigger", async () => {
    const tool = readAdapter();
    const { generate, sent, toolCounts } = script([
      { message: call(), promptTokens: 85_000 },
      { message: text("Goal: fix the bug.\nNext: re-read a.ts and patch it."), promptTokens: 86_000 },
      { message: text("done"), promptTokens: 3_000 },
    ]);
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [tool],
      transcript,
      systemMessage: "system rules",
      getContextSize: () => 100_000,
      contextHandoff: { triggerRatio: 0.8 },
    }).runTurn("fix the bug in a.ts");

    expect(result.stopReason).toBe("completed");
    expect(result.finalText).toBe("done");
    // The note is asked for with tools withheld.
    expect(toolCounts).toEqual([2, 2, 2]);
    expect(sent[1]!.at(-1)?.content).toContain(HANDOFF_MARKER);
    // The fresh context: the system message and one host message, nothing else.
    const fresh = sent[2]!;
    expect(fresh).toHaveLength(2);
    expect(fresh[0]).toEqual({ role: "system", content: "system rules" });
    const start = fresh[1]!.content as string;
    expect(start.startsWith(HANDOFF_MARKER)).toBe(true);
    expect(start).toContain("1. fix the bug in a.ts");
    expect(start).toContain("Next: re-read a.ts and patch it.");
    expect(start).not.toContain("file text");
    // Adapters that point at earlier copies were told to forget them.
    expect(tool.forget).toHaveBeenCalledTimes(1);

    const [event] = handoffs(transcript);
    expect(event).toMatchObject({
      handoff: 1,
      reason: "context_pressure",
      usedTokens: 85_000,
      contextSize: 100_000,
      noteSource: "model",
      message: start,
    });
    expect(event!.removedMessages).toBeGreaterThan(2);
    // Replay continues from the same place the live loop did.
    expect(historyFromEvents(transcript.all())).toEqual([
      { role: "user", content: start },
      { role: "assistant", content: "done" },
    ]);
  });

  it("hands off instead of stopping when the window is already at the stop", async () => {
    const { generate } = script([
      { message: call(), promptTokens: 62_000 },
      { message: text("Goal: finish."), promptTokens: 62_500 },
      { message: text("finished"), promptTokens: 2_000 },
    ]);
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [readAdapter()],
      transcript,
      getContextSize: () => 64_000,
      contextHandoff: { triggerRatio: 0.8 },
    }).runTurn("go");

    expect(result.stopReason).toBe("completed");
    expect(handoffs(transcript)[0]?.reason).toBe("context_exhausted");
    // The call that could not run still got an honest outcome.
    const finished = transcript.all().find((event) => event.type === "tool_call_finished");
    expect(finished).toMatchObject({ outcome: { status: "cancelled" } });
  });

  it("starts from the host's facts alone when the note cannot be written", async () => {
    const overflow = Object.assign(new Error("context exceeded"), { code: "PROVIDER_CONTEXT_EXCEEDED" });
    // Refused with the batch's results, and refused again without them.
    const { generate, sent } = script([
      { message: call(), promptTokens: 90_000 },
      { error: overflow, promptTokens: 0 },
      { error: overflow, promptTokens: 0 },
      { message: text("ok"), promptTokens: 1_000 },
    ]);
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [readAdapter()],
      transcript,
      getContextSize: () => 100_000,
      contextHandoff: { triggerRatio: 0.8 },
    }).runTurn("go on");

    expect(result.stopReason).toBe("completed");
    expect(handoffs(transcript)[0]?.noteSource).toBe("host");
    expect(sent[3]!.at(-1)?.content).toContain("could not write one");
  });

  it("changes nothing without a policy", async () => {
    const { generate } = script([
      { message: call(), promptTokens: 85_000 },
      { message: text("done"), promptTokens: 86_000 },
    ]);
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [readAdapter()],
      transcript,
      getContextSize: () => 100_000,
    }).runTurn("go");

    expect(result.stopReason).toBe("completed");
    expect(handoffs(transcript)).toHaveLength(0);
  });

  it("derives the automatic trigger without a configured ratio or a known window", () => {
    const controller = new ContextHandoffController({});

    expect(controller.style).toBe("compact");
    expect(controller.triggerRatioFor(100_000)).toBe(0.71);
    expect(controller.due({ used: 70_999, contextSize: 100_000 })).toBe(false);
    expect(controller.due({ used: 71_000, contextSize: 100_000 })).toBe(true);
    expect(controller.due({ used: 100_000, contextSize: 0 })).toBe(false);
  });

  it("keeps automatic compact shares separate from /compact defaults", () => {
    const automatic = new ContextHandoffController({ style: "compact" });

    expect(automatic.automaticKeepRecentRatio).toBe(TURN_GUARDS.keepRecentRatio);
    expect(automatic.automaticRestoreRatio).toBe(TURN_GUARDS.restoreRatio);
    expect(automatic.keepRecentRatio).toBe(0.1);
    expect(automatic.restoreRatio).toBe(0.1);

    const explicit = new ContextHandoffController({
      style: "compact",
      keepRecentRatio: 0.2,
      restoreRatio: 0,
    });
    expect(explicit.automaticKeepRecentRatio).toBe(0.2);
    expect(explicit.automaticRestoreRatio).toBe(0);
    expect(explicit.keepRecentRatio).toBe(0.2);
    expect(explicit.restoreRatio).toBe(0);
    expect(new ContextHandoffController({ keepRecentRatio: 0.2 }).style).toBe("handoff");
  });

  it("keeps the derived token trigger monotone as the window grows", () => {
    let previous = -1;
    for (const contextSize of [1, 2, 3, 10, 100, 1_000, 4_175, 4_176, 32_768, 65_536, 196_608, 1_000_000]) {
      const trigger = handoffTriggerFor(contextSize);
      expect(trigger).toBeGreaterThanOrEqual(previous);
      expect(trigger).toBeGreaterThanOrEqual(Math.ceil(contextSize / 2));
      expect(trigger).toBeLessThanOrEqual(contextSize);
      previous = trigger;
    }
  });

  it("hands off before a new turn that starts past the trigger", async () => {
    const { generate, sent, toolCounts } = script([
      { message: text("first answer"), promptTokens: 90_000 },
      { message: text("Goal: the second request."), promptTokens: 91_000 },
      { message: text("second answer"), promptTokens: 2_500 },
    ]);
    const transcript = new Transcript();
    const orchestrator = new TurnOrchestrator({
      generate,
      tools: [readAdapter()],
      transcript,
      getContextSize: () => 100_000,
      contextHandoff: { triggerRatio: 0.8 },
    });

    expect((await orchestrator.runTurn("first request")).stopReason).toBe("completed");
    expect(handoffs(transcript)).toHaveLength(0);
    const second = await orchestrator.runTurn("second request");

    expect(second.finalText).toBe("second answer");
    expect(toolCounts[1]).toBe(2);
    expect(handoffs(transcript)[0]?.reason).toBe("turn_start");
    const start = sent[2]!.at(-1)?.content as string;
    expect(start).toContain("1. first request");
    expect(start).toContain("2. second request");
  });

  // Measured on a delegated run: with a cap of five handoffs, the window filled
  // a sixth time and the turn stopped mid-edit.
  it("hands off as often as the window fills, with no limit", async () => {
    const steps: Step[] = [];
    for (let i = 0; i < 7; i += 1) {
      steps.push(
        { message: call(`low${i}`), promptTokens: 20_000 },
        { message: call(`high${i}`), promptTokens: 85_000 },
        { message: text(`Goal: go.\nNext: step ${i + 1}.`), promptTokens: 85_500 },
      );
    }
    steps.push({ message: text("delivered"), promptTokens: 20_000 });
    const { generate } = script(steps);
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [readAdapter()],
      transcript,
      getContextSize: () => 100_000,
      contextHandoff: { triggerRatio: 0.8 },
    }).runTurn("go");

    expect(result.stopReason).toBe("completed");
    expect(handoffs(transcript)).toHaveLength(7);
  });

  it("does not hand off again before the fresh context has been seen to fit", async () => {
    const { generate } = script([
      { message: call("c1"), promptTokens: 85_000 },
      { message: text("Goal: go.\nNext: the second call."), promptTokens: 85_500 },
      { message: call("c2"), promptTokens: 86_000 },
      { message: call("c3"), promptTokens: 87_000 },
      { message: text("done"), promptTokens: 88_000 },
    ]);
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [readAdapter()],
      transcript,
      getContextSize: () => 100_000,
      contextHandoff: { triggerRatio: 0.8 },
    }).runTurn("go");

    expect(result.stopReason).toBe("completed");
    expect(handoffs(transcript)).toHaveLength(1);
  });

  it("hands off again when a fresh context that started past the trigger has grown", async () => {
    const { generate } = script([
      { message: call("c1"), promptTokens: 85_000 },
      { message: text("Goal: go.\nNext: the second call."), promptTokens: 85_500 },
      { message: call("c2"), promptTokens: 86_000 },
      { message: call("c3"), promptTokens: 90_000 },
      { message: call("c4"), promptTokens: 96_000 },
      { message: text("Goal: go.\nNext: deliver."), promptTokens: 96_500 },
      { message: text("delivered"), promptTokens: 20_000 },
    ]);
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [readAdapter()],
      transcript,
      getContextSize: () => 100_000,
      contextHandoff: { triggerRatio: 0.8 },
    }).runTurn("go");

    expect(result.stopReason).toBe("completed");
    expect(result.finalText).toBe("delivered");
    expect(handoffs(transcript)).toHaveLength(2);
  });

  // Found in review: with no cap on handoffs, a batch whose results the
  // provider refuses even from a fresh context handed off 60 times out of 60.
  it("stops when the provider refuses the results again after a handoff", async () => {
    const overflow = (): Error =>
      Object.assign(new Error("request exceeds the available context size"), { code: "PROVIDER_CONTEXT_EXCEEDED" });
    const steps: Step[] = [];
    for (let i = 0; i < 10; i += 1) {
      steps.push(
        { message: call(`c${i}`), promptTokens: 50_000 },
        { error: overflow(), promptTokens: 0 },
        { message: text(`Goal: go.\nNext: step ${i + 1}.`), promptTokens: 50_500 },
      );
    }
    const { generate } = script(steps);
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [readAdapter()],
      transcript,
      getContextSize: () => 100_000,
      contextHandoff: { triggerRatio: 0.8 },
    }).runTurn("go");

    expect(result.stopReason).toBe("context_exhausted");
    expect(result.detail).toContain("again after a handoff");
    expect(handoffs(transcript).length).toBeLessThanOrEqual(2);
  });

  it("carries a long new request whole when the turn starts with a handoff", async () => {
    const { generate, sent } = script([
      { message: text("first answer"), promptTokens: 170_000 },
      { message: text("Goal: the second request.\nNext: do it."), promptTokens: 171_000 },
      { message: text("second answer"), promptTokens: 9_000 },
    ]);
    const transcript = new Transcript();
    const orchestrator = new TurnOrchestrator({
      generate,
      tools: [readAdapter()],
      transcript,
      getContextSize: () => 196_608,
      contextHandoff: { triggerRatio: 0.8 },
    });
    await orchestrator.runTurn("first request");
    const long = `New task. ${"rule ".repeat(1_700)}LAST-RULE`;
    const second = await orchestrator.runTurn(long);

    expect(second.stopReason).toBe("completed");
    expect(handoffs(transcript)[0]?.reason).toBe("turn_start");
    const fresh = sent[2]!.map((message) => String(message.content)).join("\n");
    expect(fresh).toContain("LAST-RULE");
    expect(fresh).not.toContain("cut by the host");
  });

  it("keeps the requests of an earlier handoff when a resumed chat hands off again", () => {
    const controller = new ContextHandoffController({ triggerRatio: 0.8 }, [
      {
        role: "user",
        content: `${HANDOFF_MARKER}\nintro\n\n## The user's requests, in order\n1. the original task\n\n## Continue\ngo`,
      },
      { role: "user", content: "and one more thing" },
    ]);
    const message = controller.compose("note", { used: 80, contextSize: 100 });
    expect(message).toContain("1. the original task");
    expect(message).toContain("2. and one more thing");
  });
});

// A recorded run: the first handoff carried a raw tool call as its note.
// With tools withheld llama-server parses none, so Qwen3-Coder's
// <tool_call><function=read_file>… came back as text and was handed to the
// fresh context as "the next step".
describe("a handoff note that is not a note", () => {
  const RAW_CALL = "<tool_call>\n<function=read_file>\n<parameter=path>\na.ts\n</parameter>\n</function>\n</tool_call>";

  it("tells a note from a tool call and from text with no headings", () => {
    expect(handoffNoteProblem(RAW_CALL)).toContain("tool call");
    expect(handoffNoteProblem("Let me read a.ts again to be sure.")).toContain("none of the headings");
    // One stray colon is not a structure.
    expect(handoffNoteProblem("Note: I will now read a.ts again.")).toContain("none of the headings");
    // A model answering in the user's language translates the headings too.
    expect(
      handoffNoteProblem(
        "Obiettivo: correggere il servizio.\nFatto: doc.service.ts.\nProssimi passi: lo spec.",
      ),
    ).toBeUndefined();
    expect(handoffNoteProblem("Goal: fix it.\nNext: patch a.ts.")).toBeUndefined();
    // Headings as models decorate them.
    expect(handoffNoteProblem("**Goal:** fix it.")).toBeUndefined();
    expect(handoffNoteProblem("## Done\n- a.ts\n\n- **Next**: run the tests")).toBeUndefined();
  });

  // Qwen3.8-Flash-Next at 160K: an older extension build still asked for
  // the note with `tools: []`. The template dropped the
  // tool block, the prompt differed from token 41 on, and the server read
  // 154,583 tokens again: 304 s, then the note was abandoned.
  it("asks for the note on the very prefix the provider holds: same messages, same schemas", async () => {
    const requests: { messages: ChatMessage[]; tools: unknown }[] = [];
    const steps: Step[] = [
      { message: call(), promptTokens: 85_000 },
      { message: text("Goal: fix the bug.\nNext: patch a.ts."), promptTokens: 86_000 },
      { message: text("done"), promptTokens: 3_000 },
    ];
    const generate: GenerateFn = async (messages, tools) => {
      requests.push(structuredClone({ messages: [...messages], tools }));
      const step = steps.shift()!;
      return {
        message: step.message!,
        finishReason: step.message!.tool_calls ? "tool_calls" : "stop",
        metrics: { promptTokens: step.promptTokens, completionTokens: 0 },
      };
    };
    await new TurnOrchestrator({
      generate,
      tools: [readAdapter()],
      transcript: new Transcript(),
      systemMessage: "system rules",
      getContextSize: () => 100_000,
      contextHandoff: { triggerRatio: 0.8 },
    }).runTurn("fix the bug in a.ts");

    const [first, note] = requests as [(typeof requests)[number], (typeof requests)[number]];
    // The schemas are rendered before the conversation: one byte of
    // difference there and nothing after it is reused.
    expect(JSON.stringify(note.tools)).toBe(JSON.stringify(first.tools));
    expect((note.tools as unknown[]).length).toBeGreaterThan(0);
    // Everything the first request carried is still there, in place, followed
    // by what the turn added — the call and its result — and the instruction.
    expect(note.messages.slice(0, first.messages.length)).toEqual(first.messages);
    expect(note.messages.slice(first.messages.length).map((message) => message.role)).toEqual([
      "assistant",
      "tool",
      "user",
    ]);
    expect(note.messages.at(-1)?.content).toContain(HANDOFF_MARKER);
  });

  it("asks once more and uses the second answer", async () => {
    const { generate, sent, toolCounts } = script([
      { message: call(), promptTokens: 85_000 },
      { message: text(RAW_CALL), promptTokens: 86_000 },
      { message: text("Goal: fix the bug.\nNext: patch a.ts."), promptTokens: 86_200 },
      { message: text("done"), promptTokens: 3_000 },
    ]);
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [readAdapter()],
      transcript,
      getContextSize: () => 100_000,
      contextHandoff: { triggerRatio: 0.8 },
    }).runTurn("fix the bug in a.ts");

    expect(result.stopReason).toBe("completed");
    // Both attempts carry the same schemas as every generation, so the
    // prefix stays cached; a call that comes back anyway is refused.
    expect(toolCounts).toEqual([2, 2, 2, 2]);
    const retry = sent[2]!.at(-1)?.content as string;
    expect(retry).toContain("That was not a usable note: it is a tool call");
    const start = sent[3]!.at(-1)?.content as string;
    expect(start).toContain("Next: patch a.ts.");
    expect(start).not.toContain("<tool_call>");
    expect(handoffs(transcript)[0]).toMatchObject({
      noteSource: "model",
      noteRejected: expect.stringContaining("tool call"),
    });
  });

  it("asks once more when the answer has no text", async () => {
    const { generate, sent } = script([
      { message: call(), promptTokens: 85_000 },
      { message: text(""), promptTokens: 86_000 },
      { message: text("Goal: fix the bug.\nNext: patch a.ts."), promptTokens: 86_200 },
      { message: text("done"), promptTokens: 3_000 },
    ]);
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [readAdapter()],
      transcript,
      getContextSize: () => 100_000,
      contextHandoff: { triggerRatio: 0.8 },
    }).runTurn("fix the bug in a.ts");

    expect(result.stopReason).toBe("completed");
    expect(sent[2]!.at(-1)?.content).toContain("That was not a usable note: it had no text");
    expect(sent[3]!.at(-1)?.content).toContain("Next: patch a.ts.");
    expect(handoffs(transcript)[0]).toMatchObject({
      noteSource: "model",
      noteRejected: expect.stringContaining("no text"),
    });
  });

  it("falls back to the host's facts when the second answer is no better", async () => {
    const { generate, sent } = script([
      { message: call(), promptTokens: 85_000 },
      { message: text(RAW_CALL), promptTokens: 86_000 },
      { message: text("I will now read a.ts."), promptTokens: 86_200 },
      { message: text("done"), promptTokens: 3_000 },
    ]);
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [readAdapter()],
      transcript,
      getContextSize: () => 100_000,
      contextHandoff: { triggerRatio: 0.8 },
    }).runTurn("go");

    expect(result.stopReason).toBe("completed");
    const start = sent[3]!.at(-1)?.content as string;
    expect(start).toContain("could not write one");
    expect(start).not.toContain("<tool_call>");
    expect(start).not.toContain("I will now read");
    expect(handoffs(transcript)).toHaveLength(1);
    expect(handoffs(transcript)[0]).toMatchObject({ noteSource: "host" });
    expect(handoffs(transcript)[0]?.noteRejected).toContain("tool call");
  });

  it("drops a call the provider parsed anyway, so the retry is a valid request", async () => {
    const { generate, sent } = script([
      { message: call("c1"), promptTokens: 85_000 },
      { message: call("c2"), promptTokens: 86_000 },
      { message: text("Goal: go.\nNext: read a.ts."), promptTokens: 86_200 },
      { message: text("done"), promptTokens: 3_000 },
    ]);
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [readAdapter()],
      transcript,
      getContextSize: () => 100_000,
      contextHandoff: { triggerRatio: 0.8 },
    }).runTurn("go");

    expect(result.stopReason).toBe("completed");
    // No assistant call is left without its answer in what the retry was sent.
    const answered = new Set(
      sent[2]!.filter((message) => message.role === "tool").map((message) => message.tool_call_id),
    );
    for (const message of sent[2]!) {
      for (const pending of message.tool_calls ?? []) expect(answered).toContain(pending.id);
    }
    expect(sent[3]!.at(-1)?.content).toContain("Next: read a.ts.");
  });
});

describe("what the host adds to a handoff on its own", () => {
  const plan = {
    revision: 3,
    items: [
      { id: "svc", title: "Add the service method", status: "done" as const },
      { id: "spec", title: "Cover it in the spec", status: "in_progress" as const },
      { id: "build", title: "Run the build", status: "pending" as const },
    ],
  };

  it("carries the last plan into the fresh context", async () => {
    const { generate, sent } = script([
      { message: call(), promptTokens: 85_000 },
      { message: text("Goal: add the method.\nNext: the spec."), promptTokens: 86_000 },
      { message: text("done"), promptTokens: 3_000 },
    ]);
    await new TurnOrchestrator({
      generate,
      tools: [readAdapter()],
      transcript: new Transcript(),
      getContextSize: () => 100_000,
      contextHandoff: { triggerRatio: 0.8 },
      initialPlan: plan,
    }).runTurn("add the method");

    // The plan also rides in the tail reminder of every request; what is
    // checked here is the handoff message, the part a resumed chat replays.
    const start = sent[2]!.find(
      (message) => typeof message.content === "string" && message.content.startsWith(HANDOFF_MARKER),
    )?.content as string;
    expect(start).toContain("## Plan at the handoff");
    expect(start).toContain("- [done] svc: Add the service method");
    expect(start).toContain("- [in_progress] spec: Cover it in the spec");
    expect(start.indexOf("## Plan at the handoff")).toBeLessThan(start.indexOf("## Handoff note"));
  });

  it("points at the plan when there is no note to carry on from", () => {
    const controller = new ContextHandoffController({ triggerRatio: 0.8 });
    const usage = { used: 80, contextSize: 100 };

    const withPlan = controller.compose(undefined, usage, plan);
    expect(withPlan).toContain("rely on the requests, files and plan above");
    expect(withPlan).toContain("Carry on from the first plan item that is not done.");

    const bare = controller.compose(undefined, usage, { revision: 0, items: [] });
    expect(bare).not.toContain("## Plan at the handoff");
    expect(bare).toContain("Work out what remains from the requests.");
  });

  // The same run listed .angular/cache and tsconfig.federation.json — both
  // rewritten by the build — under "verified by the host".
  it("keeps what commands touched apart from what tools verified", () => {
    const transcript = new Transcript();
    const finished = (
      callId: string,
      paths: string[],
      extra: { observed?: boolean; failed?: boolean } = {},
    ): void => {
      const changedPaths = paths.map((path) => ({
        path,
        expectedKind: "file" as const,
        operation: "update" as const,
      }));
      const origin = extra.observed ? { changedPathsOrigin: "observed" as const } : {};
      transcript.append({
        type: "tool_call_finished",
        callId,
        outcome: extra.failed
          ? {
              status: "failed",
              observations: [],
              changedPaths,
              ...origin,
              error: { code: "EXIT_NONZERO", message: "command exited with code 1" },
            }
          : {
              status: "succeeded",
              observations: [],
              changedPaths,
              ...origin,
              verification: { status: "success", details: "ok" },
            },
      });
    };
    finished("patch", ["src/app/doc.service.ts"]);
    finished("build", [".angular/cache/index.json", "src/app/doc.service.ts"], { observed: true });
    finished("red-build", ["tsconfig.federation.json"], { observed: true, failed: true });

    const controller = new ContextHandoffController({ triggerRatio: 0.8 });
    controller.collect(transcript.all());
    const message = controller.compose("Goal: x.", { used: 80, contextSize: 100 });

    const verified = message.slice(
      message.indexOf("## Files changed so far"),
      message.indexOf("## Files that changed while commands ran"),
    );
    const observed = message.slice(
      message.indexOf("## Files that changed while commands ran"),
      message.indexOf("## Handoff note"),
    );
    expect(verified).toContain("- src/app/doc.service.ts (update)");
    expect(verified).not.toContain(".angular");
    expect(observed).toContain("- .angular/cache/index.json (update)");
    // Seen even though the command that touched it exited non-zero.
    expect(observed).toContain("- tsconfig.federation.json (update)");
    // A path the host verified is not demoted by a build that rewrote it.
    expect(observed).not.toContain("doc.service.ts");
  });
});

// Reproduced against the core with the handoff enabled. One tool
// result larger than what was left of the window, and three turns in a row
// ended context_exhausted with no handoff: the trigger is only ever compared
// with the usage of a generation that completed, and none did.
describe("a request the provider refuses for its size", () => {
  const refused = (stated?: { promptTokens?: number; contextSize?: number }): Error =>
    Object.assign(new Error("request exceeds the available context size"), {
      code: "PROVIDER_CONTEXT_EXCEEDED",
      ...(stated ? { contextOverflow: stated } : {}),
    });

  it("continues in a fresh context instead of ending the turn", async () => {
    const tool = readAdapter();
    const { generate, sent, toolCounts } = script([
      // 60% of the window: below the trigger, so no handoff is due.
      { message: call(), promptTokens: 60_000 },
      { error: refused({ promptTokens: 104_000, contextSize: 100_000 }), promptTokens: 0 },
      { message: text("Goal: fix the bug.\nNext: read a.ts again."), promptTokens: 60_500 },
      { message: text("done"), promptTokens: 3_000 },
    ]);
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [tool],
      transcript,
      systemMessage: "system rules",
      getContextSize: () => 100_000,
      contextHandoff: { triggerRatio: 0.8 },
    }).runTurn("fix the bug in a.ts");

    expect(result.stopReason).toBe("completed");
    expect(result.finalText).toBe("done");
    expect(toolCounts).toEqual([2, 2, 2, 2]);
    // The note is asked against what the provider last accepted: the call is
    // still answered, by its status and not by the text that did not fit.
    const noteRequest = sent[2]!;
    const standIn = noteRequest.find((message) => message.role === "tool")?.content as string;
    expect(standIn).toContain('"status":"succeeded"');
    expect(standIn).toContain("was not delivered");
    expect(standIn).not.toContain("file text");
    expect(noteRequest.at(-1)?.content).toContain("The provider refused the last request");
    const fresh = sent[3]!;
    expect(fresh).toHaveLength(2);
    expect(fresh[0]).toEqual({ role: "system", content: "system rules" });
    const start = fresh[1]!.content as string;
    expect(start.startsWith(HANDOFF_MARKER)).toBe(true);
    expect(start).toContain(
      "The provider refused the last request as larger than its context window " +
        "(104000 tokens against 100000)",
    );
    expect(start).toContain("1. fix the bug in a.ts");
    // What the model never read is named, with the numbers somebody counted.
    expect(start).toContain("## Tool results you never saw");
    expect(start).toContain(
      "before them the conversation measured 60000 tokens, and they added about 44000.",
    );
    expect(start).toMatch(/- read_file \{"path":"a\.ts"\}: succeeded, result of \d+ bytes/u);
    expect(start).not.toContain("Their results alone");
    expect(start).not.toContain("file text");
    expect(start).toContain("Next: read a.ts again.");
    expect(tool.forget).toHaveBeenCalledTimes(1);

    expect(handoffs(transcript)).toEqual([
      expect.objectContaining({
        handoff: 1,
        reason: "provider_rejected",
        // The last occupancy anyone measured, and what the refused request was.
        usedTokens: 60_000,
        requestTokens: 104_000,
        contextSize: 100_000,
        noteSource: "model",
        message: start,
      }),
    ]);
    expect(historyFromEvents(transcript.all())).toEqual([
      { role: "user", content: start },
      { role: "assistant", content: "done" },
    ]);
  });

  it("unblocks a chat whose history no longer fits when a turn begins", async () => {
    // A window nobody probed: the one the provider states in its refusal is
    // enough to hand over against.
    const { generate, sent } = script([
      { error: refused({ contextSize: 32_000 }), promptTokens: 0 },
      { message: text("answer"), promptTokens: 2_000 },
    ]);
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [readAdapter()],
      transcript,
      contextHandoff: { triggerRatio: 0.8 },
    }).runTurn("carry on");

    expect(result.stopReason).toBe("completed");
    const start = sent[1]!.at(-1)?.content as string;
    expect(start).toContain("larger than its context window of 32000 tokens");
    expect(start).toContain("1. carry on");
    // Nothing ran in this turn, so there is no result to name.
    expect(start).not.toContain("## Tool results you never saw");
    const [event] = handoffs(transcript);
    expect(event).toMatchObject({ reason: "provider_rejected", usedTokens: 0, contextSize: 32_000 });
    expect(event).not.toHaveProperty("requestTokens");
  });

  // Of 319 requests in recorded transcripts, 20 were longer than
  // the 2,000 characters a handoff keeps of each, 9 of them past 20,000.
  it("carries whole a request that never reached the model", async () => {
    // Longer than the first request's share of a 32,000-token window (4,800).
    const answered = `an earlier request ${"x".repeat(6_000)} END-OF-FIRST`;
    const unread = `${"one line of a long specification. ".repeat(120)}The last requirement: KEEP-ME.`;
    const { generate, sent } = script([
      { message: text("first answer"), promptTokens: 20_000 },
      { error: refused({ promptTokens: 40_000, contextSize: 32_000 }), promptTokens: 0 },
      { message: text("Goal: the first request.\nDone: answered."), promptTokens: 20_300 },
      { message: text("second answer"), promptTokens: 3_000 },
    ]);
    const orchestrator = new TurnOrchestrator({
      generate,
      tools: [readAdapter()],
      transcript: new Transcript(),
      getContextSize: () => 32_000,
      contextHandoff: { triggerRatio: 0.8 },
    });

    expect((await orchestrator.runTurn(answered)).stopReason).toBe("completed");
    expect((await orchestrator.runTurn(unread)).stopReason).toBe("completed");

    // The note is about what came before; the request waits outside it.
    expect(JSON.stringify(sent[2])).not.toContain("KEEP-ME");
    const start = sent[3]!.at(-1)?.content as string;
    // The handoff message is the only place the unread request survives.
    expect(unread.length).toBeGreaterThan(2_000);
    expect(start).toContain("The last requirement: KEEP-ME.");
    // A request the model already answered is still cut to its opening, and says so.
    expect(start).not.toContain("END-OF-FIRST");
    expect(start).toContain(`[cut by the host: the first 4800 of ${answered.length} characters of this request]`);
  });

  it("ends the turn when the fresh context is refused as well", async () => {
    const { generate } = script([
      { message: call(), promptTokens: 60_000 },
      { error: refused(), promptTokens: 0 },
      // The note cannot be asked either, and then the fresh context itself.
      { error: refused(), promptTokens: 0 },
      { error: refused(), promptTokens: 0 },
    ]);
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [readAdapter()],
      transcript,
      getContextSize: () => 100_000,
      contextHandoff: { triggerRatio: 0.8 },
    }).runTurn("go");

    expect(result.stopReason).toBe("context_exhausted");
    expect(result.detail).toContain("fresh context as well");
    // One handoff: with no limit on their number, a refused fresh context
    // still ends the turn instead of handing off again.
    expect(handoffs(transcript)).toHaveLength(1);
  });

  it("hands off again in the same turn when a later request is refused", async () => {
    const { generate } = script([
      { message: call("c1"), promptTokens: 85_000 },
      { message: text("Goal: go.\nNext: the second call."), promptTokens: 85_500 },
      { message: call("c2"), promptTokens: 10_000 },
      { error: refused(), promptTokens: 0 },
      { error: refused(), promptTokens: 0 },
      { message: text("Goal: go.\nNext: answer."), promptTokens: 10_200 },
      { message: text("answer"), promptTokens: 2_000 },
    ]);
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [readAdapter()],
      transcript,
      getContextSize: () => 100_000,
      contextHandoff: { triggerRatio: 0.8 },
    }).runTurn("go");

    expect(result.stopReason).toBe("completed");
    expect(handoffs(transcript).map((event) => event.reason)).toEqual([
      "context_pressure",
      "provider_rejected",
    ]);
  });

  // Measured with Qwen3.6-35B-A3B and a 32k window: told that three
  // reads together were larger than the window, the fresh context asked for
  // the same three together, five times.
  it("takes results one at a time for the rest of the turn", async () => {
    const both: ChatMessage = {
      role: "assistant",
      content: "",
      tool_calls: ["a.ts", "b.ts"].map((path, index) => ({
        id: `r${index}`,
        type: "function" as const,
        function: { name: "read_file", arguments: JSON.stringify({ path }) },
      })),
    };
    const { generate } = script([
      { message: both, promptTokens: 60_000 },
      { error: refused(), promptTokens: 0 },
      { message: text("Goal: read both.\nNext: a.ts, then b.ts."), promptTokens: 60_500 },
      { message: both, promptTokens: 3_000 },
      { message: text("done"), promptTokens: 4_000 },
    ]);
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [readAdapter()],
      transcript,
      getContextSize: () => 100_000,
      contextHandoff: { triggerRatio: 0.8 },
    }).runTurn("read a.ts and b.ts");

    expect(result.stopReason).toBe("completed");
    // Two results before the refusal, one after it.
    const finished = transcript.all().filter((event) => event.type === "tool_call_finished");
    expect(finished).toHaveLength(3);
    expect(transcript.all()).toContainEqual(
      expect.objectContaining({ type: "tool_calls_truncated", limit: 1, dropped: 1 }),
    );
  });

  it("puts the history back when the user stops the turn while the note is asked", async () => {
    const stop = new AbortController();
    const sent: ChatMessage[][] = [];
    const generate: GenerateFn = async (messages) => {
      sent.push([...messages]);
      if (sent.length === 1) {
        return {
          message: call(),
          finishReason: "tool_calls",
          metrics: { promptTokens: 60_000, completionTokens: 0 },
        };
      }
      if (sent.length === 3) stop.abort();
      throw sent.length === 3 ? new Error("aborted") : refused();
    };
    const orchestrator = new TurnOrchestrator({
      generate,
      tools: [readAdapter()],
      transcript: new Transcript(),
      getContextSize: () => 100_000,
      contextHandoff: { triggerRatio: 0.8 },
    });

    expect((await orchestrator.runTurn("go", undefined, stop.signal)).stopReason).toBe("cancelled");
    await orchestrator.runTurn("again");
    // What the next turn sends is the result itself, not what stood in for it.
    const results = sent[3]!.filter((message) => message.role === "tool");
    expect(results).toHaveLength(1);
    expect(results[0]!.content).toContain("file text");
    expect(JSON.stringify(sent[3])).not.toContain("was not delivered");
  });

  it("still ends the turn when no window is known to hand over against", async () => {
    const { generate } = script([{ error: refused(), promptTokens: 0 }]);
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [readAdapter()],
      transcript,
      contextHandoff: { triggerRatio: 0.8 },
    }).runTurn("go");

    expect(result.stopReason).toBe("context_exhausted");
    expect(handoffs(transcript)).toHaveLength(0);
  });

  it("says the results alone exceed the window only when the provider's counts prove it", () => {
    const controller = new ContextHandoffController({ triggerRatio: 0.8 });
    const usage = { used: 3_000, contextSize: 16_000 };
    const unseen = [
      { tool: "read_file", arguments: '{"path":"big.log"}', status: "succeeded", bytes: 400_000 },
    ];

    const proven = controller.compose(undefined, usage, undefined, {
      requestTokens: 120_000,
      unseen,
      requestUnread: false,
    });
    expect(proven).toContain("and they added about 117000.");
    expect(proven).toContain("Their results alone are larger than the window");

    // Bytes are not tokens: without the provider's count nothing is concluded.
    const unstated = controller.compose(undefined, usage, undefined, {
      unseen,
      requestUnread: false,
    });
    expect(unstated).toContain('- read_file {"path":"big.log"}: succeeded, result of 400000 bytes');
    expect(unstated).not.toContain("they added about");
    expect(unstated).not.toContain("Their results alone");
  });
});

// A delegated task, written in a file: 9,250 characters with headings of its
// own. Cut at 2,000 it lost every rule after its first, and a model on its
// second context rebuilt the work on a design of its own (30/11/2026).
describe("the task across handoffs", () => {
  const task = [
    "# Task: draw the parts",
    "Work only in the folder given.",
    "## Coordinates",
    "x 0..640, y 0..830.\n".repeat(60),
    "## Joints (decided, do not change)",
    "1. Everything is a 10 mm plane.",
    "4. The corner is an INNER L-shaped post.",
    "rule text. ".repeat(500),
    "## Delivery",
    "The last requirement: RUN-THE-CHECK.",
  ].join("\n");
  const big = { used: 158_000, contextSize: 196_608 };

  it("keeps the whole first request up to a share of the window", () => {
    expect(task.length).toBeGreaterThan(5_000);
    for (const style of ["handoff", "compact"] as const) {
      const message = new ContextHandoffController({ triggerRatio: 0.8, style }, [{ role: "user", content: task }])
        .compose("Goal: g\nNext: n", big, undefined, undefined, { style });
      expect(message).toContain("RUN-THE-CHECK");
      expect(message).toContain("INNER L-shaped post");
      expect(message).not.toContain("[cut by the host");
    }
  });

  it("says how much of a request it cut", () => {
    const message = new ContextHandoffController({ triggerRatio: 0.8 }, [{ role: "user", content: task }])
      .compose("Goal: g\nNext: n", { used: 26_000, contextSize: 32_000 });
    expect(message).not.toContain("RUN-THE-CHECK");
    expect(message).toContain(`[cut by the host: the first 4800 of ${task.length} characters of this request]`);
  });

  it("cuts a later request at 2,000 characters", () => {
    const later = `${"y".repeat(3_000)} LATER-END`;
    const message = new ContextHandoffController({ triggerRatio: 0.8 }, [
      { role: "user", content: task },
      { role: "user", content: later },
    ]).compose("Goal: g\nNext: n", big);
    expect(message).toContain("RUN-THE-CHECK");
    expect(message).not.toContain("LATER-END");
    expect(message).toContain(`[cut by the host: the first 2000 of ${later.length} characters of this request]`);
  });

  it("reads the task back whole when a resumed chat hands off again", () => {
    const first = new ContextHandoffController({ triggerRatio: 0.8 }, [{ role: "user", content: task }])
      .compose("Goal: g\nNext: n", big);
    // A heading inside the task must not end the requests section.
    expect(first).not.toMatch(/\n## Coordinates/);
    const again = new ContextHandoffController({ triggerRatio: 0.8 }, [
      { role: "user", content: first },
      { role: "user", content: "and one more thing" },
    ]).compose("Goal: g\nNext: n", big);
    expect(again).toContain("RUN-THE-CHECK");
    expect(again).toContain("1. # Task: draw the parts");
    expect(again).toContain("2. and one more thing");
    const requests = again.slice(again.indexOf("## The user's requests, in order"), again.indexOf("## Files changed"));
    expect(requests.length).toBeGreaterThan(task.length);
    expect(requests.length).toBeLessThan(task.length * 1.2);
  });

  it("does not cut again a request an earlier handoff already cut", () => {
    const small = { used: 26_000, contextSize: 32_000 };
    const first = new ContextHandoffController({ triggerRatio: 0.8 }, [{ role: "user", content: task }])
      .compose("Goal: g\nNext: n", small);
    const again = new ContextHandoffController({ triggerRatio: 0.8 }, [{ role: "user", content: first }])
      .compose("Goal: g\nNext: n", small);
    expect(again.match(/\[cut by the host/g)).toHaveLength(1);
    expect(again).toContain(`the first 4800 of ${task.length} characters`);
  });
});

describe("handoff note sizing and host read history", () => {
  const usage = { used: 80, contextSize: 100 };
  const paths = (count: number, start = 0): string[] =>
    Array.from({ length: count }, (_, index) => `file-${start + index}.ts`);
  const writeFirst =
    "The first step under Next must be to write, not to read: the first change of the map or, " +
    "when the request asks for a document, a plan, a report or an answer, that text, with what is " +
    "already established and every open point marked as not verified. What is still open is checked " +
    "after that, one point at a time, updating what was written.";

  function noteRequests(controller: ContextHandoffController): string[] {
    return [
      controller.instruction(usage),
      controller.instruction(usage, false, { style: "compact" }),
      controller.retryInstruction("bad", "handoff", usage.contextSize),
      controller.retryInstruction("bad", "compact", usage.contextSize),
    ];
  }

  function appendRead(transcript: Transcript, id: string, path: string, succeeded = true): void {
    transcript.append({
      type: "tool_call_proposed",
      request: { callId: id, name: "read_file", arguments: { path } },
    });
    transcript.append({
      type: "tool_call_finished",
      callId: id,
      outcome: succeeded
        ? {
            status: "succeeded",
            observations: [],
            changedPaths: [],
            verification: { status: "success", details: "ok" },
          }
        : {
            status: "failed",
            observations: [],
            changedPaths: [],
            error: { code: "READ_FAILED", message: "read failed" },
          },
    });
  }

  function appendReads(transcript: Transcript, prefix: string, files: readonly string[]): void {
    files.forEach((path, index) => {
      appendRead(transcript, `${prefix}-${index}`, path);
    });
  }

  function appendChange(transcript: Transcript, id: string, path: string): void {
    transcript.append({
      type: "tool_call_proposed",
      request: { callId: id, name: "edit_file", arguments: { path } },
    });
    transcript.append({
      type: "tool_call_finished",
      callId: id,
      outcome: {
        status: "succeeded",
        observations: [],
        changedPaths: [{ path, expectedKind: "file", operation: "update" }],
        verification: { status: "success", details: "ok" },
      },
    });
  }

  function noteBody(message: string): string {
    return message.split("## Handoff note from the previous context\n")[1]!.split("\n\n## ")[0]!;
  }

  it("sizes the note from the context window", () => {
    expect([32_768, 65_536, 131_072, 196_608, 262_144].map((size) => handoffNoteWords(size)))
      .toEqual([300, 400, 800, 1_200, 1_200]);
    expect(handoffNoteWords(0)).toBe(300);
    expect(handoffNoteWords(1)).toBe(300);
  });

  it("asks for a map and the window's word budget in both note requests", () => {
    for (const [contextSize, words] of [[32_768, 300], [196_608, 1_200]] as const) {
      const controller = new ContextHandoffController({ triggerRatio: 0.8 });
      const requestUsage = { used: contextSize / 2, contextSize };
      const instruction = controller.instruction(requestUsage);
      const retry = controller.retryInstruction("bad", "handoff", contextSize);
      for (const request of [instruction, retry]) {
        expect(request).toContain("Map: every place that still has to change");
        expect(request).toContain("Whatever is missing here has to be searched for again.");
        expect(request).toContain(`at most about ${words} words`);
        expect(request.indexOf("Done:")).toBeLessThan(request.indexOf("Map:"));
        expect(request.indexOf("Map:")).toBeLessThan(request.indexOf("Next:"));
      }
    }

    for (const [contextSize, words] of [[32_768, 400], [196_608, 1_200]] as const) {
      const compact = new ContextHandoffController({ triggerRatio: 0.8 });
      const compactUsage = { used: contextSize / 2, contextSize };
      const instruction = compact.instruction(compactUsage, false, { style: "compact" });
      const retry = compact.retryInstruction("bad", "compact", contextSize);
      for (const request of [instruction, retry]) {
        expect(request).toContain(`at most about ${words} words`);
        expect(request).toContain("Map: every place that still has to change");
        expect(request.indexOf("Done:")).toBeLessThan(request.indexOf("Map:"));
        expect(request.indexOf("Map:")).toBeLessThan(request.indexOf("Next:"));
      }
    }

    const unknownWindow = new ContextHandoffController({ triggerRatio: 0.8 });
    for (const request of [
      unknownWindow.instruction({ used: 0, contextSize: 0 }, false, { style: "compact" }),
      unknownWindow.retryInstruction("bad", "compact", 0),
    ]) {
      expect(request).toContain("at most about 400 words");
    }
  });

  it("cuts a handoff note at twenty characters per granted word", () => {
    const note = "n".repeat(20_000);
    const large = new ContextHandoffController({ triggerRatio: 0.8 }).compose(note, {
      used: 150_000,
      contextSize: 196_608,
    });
    const small = new ContextHandoffController({ triggerRatio: 0.8 }).compose(note, {
      used: 26_000,
      contextSize: 32_768,
    });

    expect(noteBody(large)).toBe(note);
    expect(noteBody(small)).toBe(`${note.slice(0, 6_000)}…`);
    expect(large).toContain(
      "Carry on from the next step in the note, reading only the files that step needs.",
    );
  });

  it("adds the host section at ten distinct reads in both styles", () => {
    const transcript = new Transcript();
    appendReads(transcript, "nine", paths(9));
    const controller = new ContextHandoffController({ triggerRatio: 0.8 });
    controller.collect(transcript.all());
    expect(controller.compose("Goal: x.", usage)).not.toContain("## No file changed");

    appendRead(transcript, "tenth", "file-9.ts");
    controller.collect(transcript.all());
    const handoff = controller.compose("Goal: x.", usage);
    expect(handoff).toContain("## No file changed in the last context (counted by the host)");
    expect(handoff).toContain("It read 10 different files.");
    expect(handoff).not.toContain("more than once across contexts");
    expect(handoff.indexOf("## No file changed")).toBeLessThan(handoff.indexOf("## Continue"));

    const compact = controller.compose("Goal: x.", usage, undefined, undefined, { style: "compact" });
    expect(compact).toContain("## No file changed in the last context (counted by the host)");
    expect(compact.indexOf("## No file changed")).toBeLessThan(compact.indexOf("## Continue"));
  });

  it("ends both instruction styles and retries with the write-first line at ten reads", () => {
    const transcript = new Transcript();
    const controller = new ContextHandoffController({ triggerRatio: 0.8 });
    appendReads(transcript, "nine", paths(9));
    controller.collect(transcript.all());
    for (const request of noteRequests(controller)) {
      expect(request).not.toContain("Nothing has been written");
    }

    appendRead(transcript, "tenth", "file-9.ts");
    controller.collect(transcript.all());
    const expected = `Nothing has been written in this context, which read 10 different files. ${writeFirst}`;
    for (const request of noteRequests(controller)) {
      expect(request.endsWith(expected)).toBe(true);
    }
  });

  it("uses write-first wording in the section and kept-message continuation", () => {
    const transcript = new Transcript();
    const controller = new ContextHandoffController({ triggerRatio: 0.8 });
    appendReads(transcript, "reads", paths(10));
    controller.collect(transcript.all());
    const carry = { restored: [], keptMessages: 2 };
    const compact = controller.compose(
      "Goal: x.",
      usage,
      undefined,
      undefined,
      { style: "compact" },
      carry,
    );
    expect(compact).toContain("reading them all before writing anything will not end.");
    expect(compact).toContain(
      "If it asks for a document, a plan, a report or an answer: write that now from the note, with what is established and every open point marked as not verified, then check the open points one at a time and update it. What stays only in the note is lost when the work stops.",
    );
    expect(compact).not.toContain("reading them all before changing any");
    expect(compact).not.toContain("If it asks only for an answer");
    expect(compact).toContain(
      "## Continue\nThe messages after this one are the latest part of the conversation. Do not carry on reading from where they stop: start with the writing the section above asks for.",
    );
    expect(compact).not.toContain("Carry on from where they stop");

    const withoutSection = new ContextHandoffController({ triggerRatio: 0.8 }).compose(
      "Goal: x.",
      usage,
      undefined,
      undefined,
      { style: "compact" },
      carry,
    );
    expect(withoutSection).toContain(
      "## Continue\nThe messages after this one are the latest part of the conversation. Carry on from where they stop.",
    );
    expect(withoutSection).not.toContain("Do not carry on reading from where they stop");

    const noKept = controller.compose(
      "Goal: x.",
      usage,
      undefined,
      undefined,
      { style: "compact" },
      { restored: [], keptMessages: 0 },
    );
    expect(noKept).toContain("## Continue\nCarry on from the next step in the summary.");
  });

  it("keeps manual compact user-led without clearing the read-only counters", () => {
    const transcript = new Transcript();
    const controller = new ContextHandoffController({ triggerRatio: 0.8 });
    appendReads(transcript, "reads", paths(10));
    controller.collect(transcript.all());
    const manualRequest = { style: "compact", manual: true } as const;
    const requests = [
      controller.instruction(usage, false, manualRequest),
      controller.retryInstruction("bad", "compact", usage.contextSize, { manual: true }),
    ];
    for (const request of requests) {
      expect(request).not.toContain("Nothing has been written");
    }

    const manual = controller.compose(
      "Goal: x.",
      usage,
      undefined,
      undefined,
      manualRequest,
      { restored: [], keptMessages: 2 },
    );
    expect(manual).not.toContain("## No file changed");
    expect(manual).not.toContain("Nothing has been written");
    expect(manual).not.toContain("Do not carry on reading from where they stop");
    expect(manual).toContain("Answer the user's next message with all of this in mind.");

    const automatic = controller.compose(
      "Goal: x.",
      usage,
      undefined,
      undefined,
      { style: "compact" },
      { restored: [], keptMessages: 2 },
    );
    expect(automatic).toContain("## No file changed in the last context (counted by the host)");
    expect(automatic).toContain("It read 10 different files.");
  });

  it("omits the section when the current context has a verified change", () => {
    const transcript = new Transcript();
    appendReads(transcript, "reads", paths(10));
    appendChange(transcript, "edit", "file-0.ts");
    const controller = new ContextHandoffController({ triggerRatio: 0.8 });
    controller.collect(transcript.all());

    const message = controller.compose("Goal: x.", usage);
    expect(message).not.toContain("## No file changed");
    expect(message).toContain("- file-0.ts (update)");
  });

  it("counts distinct files and files read in multiple read-only contexts", () => {
    const transcript = new Transcript();
    const controller = new ContextHandoffController({ triggerRatio: 0.8 });
    appendReads(transcript, "first", paths(10));
    controller.collect(transcript.all());
    expect(controller.compose("Goal: x.", usage)).toContain("last context");
    controller.record();

    appendReads(transcript, "second", paths(10, 5));
    controller.collect(transcript.all());
    const message = controller.compose("Goal: x.", usage);
    expect(message).toContain("## No file changed in the last 2 contexts (counted by the host)");
    expect(message).toContain("They read 15 different files, 5 of them more than once across contexts.");
  });

  it("counts the closing context and distinct files in write-first instructions", () => {
    const transcript = new Transcript();
    const controller = new ContextHandoffController({ triggerRatio: 0.8 });
    appendReads(transcript, "first", paths(10));
    controller.collect(transcript.all());
    controller.record();

    appendReads(transcript, "second", paths(10, 5));
    controller.collect(transcript.all());
    const twoContexts = `Nothing has been written in the last 2 contexts, which read 15 different files. ${writeFirst}`;
    for (const request of noteRequests(controller)) {
      expect(request.endsWith(twoContexts)).toBe(true);
    }
    controller.record();

    appendReads(transcript, "third", paths(10, 10));
    controller.collect(transcript.all());
    const threeContexts = `Nothing has been written in the last 3 contexts, which read 20 different files. ${writeFirst}`;
    for (const request of noteRequests(controller)) {
      expect(request.endsWith(threeContexts)).toBe(true);
    }
  });

  it("restarts the series after a verified change, even for an already listed path", () => {
    const transcript = new Transcript();
    const controller = new ContextHandoffController({ triggerRatio: 0.8 });

    appendChange(transcript, "initial-edit", "src/app.ts");
    controller.collect(transcript.all());
    controller.record();

    appendReads(transcript, "read-only", paths(10));
    controller.collect(transcript.all());
    expect(controller.compose("Goal: x.", usage)).toContain("last context");
    controller.record();

    appendReads(transcript, "changed-again", paths(10, 10));
    appendChange(transcript, "second-edit", "src/app.ts");
    controller.collect(transcript.all());
    expect(controller.compose("Goal: x.", usage)).not.toContain("## No file changed");
    controller.record();

    appendReads(transcript, "after-change", paths(10, 20));
    controller.collect(transcript.all());
    const message = controller.compose("Goal: x.", usage);
    expect(message).toContain("## No file changed in the last context (counted by the host)");
    expect(message).toContain("It read 10 different files.");
    expect(message).not.toContain("last 2 contexts");
  });

  it("clears write-first instructions after a verified change", () => {
    const transcript = new Transcript();
    const controller = new ContextHandoffController({ triggerRatio: 0.8 });
    appendReads(transcript, "before-change", paths(10));
    controller.collect(transcript.all());
    controller.record();

    appendChange(transcript, "verified-change", "src/app.ts");
    controller.collect(transcript.all());
    for (const request of noteRequests(controller)) {
      expect(request).not.toContain("Nothing has been written");
    }
    controller.record();

    appendReads(transcript, "after-change", paths(9));
    controller.collect(transcript.all());
    for (const request of noteRequests(controller)) {
      expect(request).not.toContain("Nothing has been written");
    }

    appendRead(transcript, "tenth-after-change", "file-9.ts");
    controller.collect(transcript.all());
    const expected = `Nothing has been written in this context, which read 10 different files. ${writeFirst}`;
    for (const request of noteRequests(controller)) {
      expect(request.endsWith(expected)).toBe(true);
    }
  });

  it("does not count a failed read", () => {
    const transcript = new Transcript();
    appendReads(transcript, "successful", paths(9));
    appendRead(transcript, "failed", "file-9.ts", false);
    const controller = new ContextHandoffController({ triggerRatio: 0.8 });
    controller.collect(transcript.all());

    expect(controller.compose("Goal: x.", usage)).not.toContain("## No file changed");
  });

  it("counts a file read three times in one context once", () => {
    const transcript = new Transcript();
    appendReads(transcript, "unique", paths(9));
    for (let index = 0; index < 3; index += 1) {
      appendRead(transcript, `repeat-${index}`, "file-9.ts");
    }
    const controller = new ContextHandoffController({ triggerRatio: 0.8 });
    controller.collect(transcript.all());

    const message = controller.compose("Goal: x.", usage);
    expect(message).toContain("It read 10 different files.");
    expect(message).not.toContain("more than once across contexts");
  });

  it("does not rebuild the host counters from an old handoff message", () => {
    const transcript = new Transcript();
    appendReads(transcript, "reads", paths(10));
    const original = new ContextHandoffController({ triggerRatio: 0.8 });
    original.collect(transcript.all());
    const oldMessage = original.compose("Goal: old.", usage);
    expect(oldMessage).toContain("## No file changed");

    const resumed = new ContextHandoffController({ triggerRatio: 0.8 }, [
      { role: "user", content: oldMessage },
    ]);
    const message = resumed.compose("Goal: new.", usage);
    expect(message).not.toContain("## No file changed");
    expect(message).not.toContain("It read 10 different files");
  });
});

describe("agent.contextHandoff config", () => {
  it("is off unless enabled, defaults the trigger to 0.8, and bounds it", () => {
    expect(validateConfig({}).agent.contextHandoff).toBeUndefined();
    expect(validateConfig({ agent: { contextHandoff: { enabled: false } } }).agent.contextHandoff)
      .toBeUndefined();
    expect(validateConfig({ agent: { contextHandoff: { enabled: true } } }).agent.contextHandoff)
      .toEqual({ triggerRatio: 0.8 });
    expect(
      validateConfig({ agent: { contextHandoff: { enabled: true, triggerRatio: 0.7 } } })
        .agent.contextHandoff,
    ).toEqual({ triggerRatio: 0.7 });
    // maxPerTurn is a key of configurations written when handoffs were
    // capped: it still loads, and does nothing.
    expect(
      validateConfig({ agent: { contextHandoff: { enabled: true, maxPerTurn: 5 } } }).agent.contextHandoff,
    ).toEqual({ triggerRatio: 0.8 });
    expect(() => validateConfig({ agent: { contextHandoff: { enabled: true, triggerRatio: 0.97 } } }))
      .toThrow("must be >= 0.25 and < 0.95");
    expect(() => validateConfig({ agent: { contextHandoff: { triggerRatio: 0.8 } } }))
      .toThrow('"agent.contextHandoff.enabled" is required');
    expect(() => validateConfig({ agent: { contextHandoff: { enabled: true, ratio: 0.8 } } }))
      .toThrow("unknown key");
  });
});
