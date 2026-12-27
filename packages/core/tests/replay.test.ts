/**
 * Replay contract tests: resuming a chat from its transcript must hand the
 * provider the same history a live session would have accumulated — the
 * JSONL on disk, not a parallel cache, is the source of truth.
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
import { TurnOrchestrator, type GenerateFn } from "../src/orchestrator.js";
import { historyFromEvents } from "../src/replay.js";

const echoTool: ToolAdapter = {
  spec: {
    name: "echo",
    description: "test tool",
    parameters: { type: "object", properties: {} },
    readonly: true,
  },
  async execute(): Promise<RawExecution> {
    return {
      observations: [{ timestamp: "t", message: "ran", source: "system" }],
      changedPaths: [],
    };
  },
  async verify(): Promise<Verification> {
    return { status: "success", details: "postcondition met" };
  },
};

/** Scripted model that, like the real provider, reports metrics every time. */
function scriptedGenerate(script: ChatMessage[]): {
  generate: GenerateFn;
  calls: ChatMessage[][];
} {
  const calls: ChatMessage[][] = [];
  const generate: GenerateFn = async (messages) => {
    calls.push([...messages]);
    const message = script.shift();
    if (!message) throw new Error("script exhausted");
    return {
      message,
      finishReason: message.tool_calls ? "tool_calls" : "stop",
      metrics: { totalTokens: 10 * calls.length },
    };
  };
  return { generate, calls };
}

function toolCall(id: string, args: unknown): ChatMessage["tool_calls"] {
  return [
    {
      id,
      type: "function",
      function: { name: "echo", arguments: JSON.stringify(args) },
    },
  ];
}

/**
 * A deliberately awkward two-turn session: a generation carrying both text
 * and two tool calls, then a text-less tool-only generation, then plain text.
 * These are exactly the shapes whose event interleaving replay must undo.
 */
const sessionScript = (): ChatMessage[] => [
  {
    role: "assistant",
    content: "let me look",
    tool_calls: [...toolCall("c1", { path: "a" })!, ...toolCall("c2", { path: "b" })!],
  },
  { role: "assistant", content: "", tool_calls: toolCall("c3", { path: "c" }) },
  { role: "assistant", content: "done" },
  { role: "assistant", content: "final answer" },
];

describe("historyFromEvents", () => {
  it("reads a legacy budget_cost transcript event", () => {
    const events: TranscriptEvent[] = [
      { seq: 1, timestamp: "2026-01-01T00:00:00.000Z", type: "user_message", text: "old" },
      { seq: 2, timestamp: "2026-01-01T00:00:01.000Z", type: "assistant_text", text: "partial" },
      { seq: 3, timestamp: "2026-01-01T00:00:02.000Z", type: "turn_stopped", reason: "budget_cost", detail: "legacy" },
    ];

    expect(historyFromEvents(events)).toEqual([
      { role: "user", content: "old" },
      { role: "assistant", content: "partial" },
    ]);
    expect(events.at(-1)).toMatchObject({ reason: "budget_cost" });
  });

  it("rebuilds exactly the history a live session sent to the provider", async () => {
    const { generate, calls } = scriptedGenerate(sessionScript());
    const transcript = new Transcript();
    const orchestrator = new TurnOrchestrator({
      generate,
      tools: [echoTool],
      transcript,
    });

    await orchestrator.runTurn("hi");
    await orchestrator.runTurn("again");

    // The last generate call saw everything except its own final answer.
    const lastProviderView = calls.at(-1)!;
    const replayed = historyFromEvents(transcript.all());
    expect(replayed).toEqual([
      ...lastProviderView,
      { role: "assistant", content: "final answer" },
    ]);
  });

  it("seeds a resumed orchestrator that continues after the system message", async () => {
    const first = scriptedGenerate(sessionScript());
    const firstTranscript = new Transcript();
    const firstSession = new TurnOrchestrator({
      generate: first.generate,
      tools: [echoTool],
      transcript: firstTranscript,
      systemMessage: "be honest",
    });
    await firstSession.runTurn("hi");
    await firstSession.runTurn("again");
    const events = [...firstTranscript.all()];

    // Resume: same JSONL events, fresh orchestrator, continued seq numbers.
    const resumed = scriptedGenerate([{ role: "assistant", content: "ok" }]);
    const resumedTranscript = new Transcript(undefined, events.at(-1)!.seq + 1);
    const resumedSession = new TurnOrchestrator({
      generate: resumed.generate,
      tools: [echoTool],
      transcript: resumedTranscript,
      systemMessage: "be honest",
      // Skip the system message: replay rebuilds conversation history only.
      initialHistory: historyFromEvents(events),
    });
    await resumedSession.runTurn("resume me");

    const seen = resumed.calls[0]!;
    expect(seen[0]).toEqual({ role: "system", content: "be honest" });
    // First session stored the system message outside the transcript, so the
    // resumed provider view is: system + replayed history + the new turn.
    expect(seen.slice(1, -1)).toEqual(historyFromEvents(events));
    expect(seen.at(-1)).toEqual({ role: "user", content: "resume me" });
    expect(resumedTranscript.all()[0]!.seq).toBe(events.at(-1)!.seq + 1);
  });

  it("rebuilds a user turn's attached images as multimodal content", async () => {
    const url = "data:image/png;base64,AAAA";
    const replayed = historyFromEvents([
      { type: "user_message", seq: 0, timestamp: "t", text: "look", images: [url] },
      { type: "assistant_text", seq: 1, timestamp: "t", text: "seen" },
    ]);
    expect(replayed[0]).toEqual({
      role: "user",
      content: [
        { type: "text", text: "look" },
        { type: "image_url", image_url: { url } },
      ],
    });
    // A text-only turn stays a plain string — no needless array wrapping.
    expect(replayed[1]).toEqual({ role: "assistant", content: "seen" });
  });

  it("keeps an image-only user turn as image parts with no empty text part", async () => {
    const url = "data:image/jpeg;base64,BBBB";
    const replayed = historyFromEvents([
      { type: "user_message", seq: 0, timestamp: "t", text: "", images: [url] },
    ]);
    expect(replayed[0]).toEqual({
      role: "user",
      content: [{ type: "image_url", image_url: { url } }],
    });
  });

  it("replays a host continuation as the exact provider-facing user message", () => {
    const replayed = historyFromEvents([
      { type: "user_message", seq: 0, timestamp: "t", text: "finish it" },
      {
        type: "assistant_text",
        seq: 1,
        timestamp: "t",
        text: "[pending] step 2; I will inspect it",
      },
      {
        type: "turn_continuation",
        seq: 2,
        timestamp: "t",
        reason: "post_edit_review",
        attempt: 1,
        message: "continue the original task now",
      },
      { type: "assistant_text", seq: 3, timestamp: "t", text: "done" },
    ]);

    expect(replayed).toEqual([
      { role: "user", content: "finish it" },
      { role: "assistant", content: "[pending] step 2; I will inspect it" },
      { role: "user", content: "continue the original task now" },
      { role: "assistant", content: "done" },
    ]);
  });

  it("replays the exact LSP correction envelope after its tool result", () => {
    const message = "<host-lsp-error>\nfix src/a.ts\n</host-lsp-error>";
    const replayed = historyFromEvents([
      { type: "user_message", seq: 0, timestamp: "t", text: "edit it" },
      {
        type: "tool_call_proposed",
        seq: 1,
        timestamp: "t",
        request: {
          callId: "c1",
          name: "edit_file",
          arguments: { patch: "*** Begin Patch\n*** End Patch" },
        },
      },
      {
        type: "tool_call_finished",
        seq: 2,
        timestamp: "t",
        callId: "c1",
        outcome: {
          status: "succeeded",
          observations: [],
          changedPaths: [
            { path: "src/a.ts", expectedKind: "file", operation: "update" },
          ],
          verification: { status: "success", details: "ok" },
        },
      },
      {
        type: "change_diagnostics",
        seq: 3,
        timestamp: "t",
        callId: "c1",
        status: "errors",
        files: ["src/a.ts"],
        diagnostics: [],
        detail: "one error",
        attempt: 1,
        maxAttempts: 2,
        message,
      },
    ]);

    expect(replayed.map((entry) => entry.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "user",
    ]);
    expect(replayed.at(-1)).toEqual({ role: "user", content: message });
  });

  it("does not invent a provider message for clean diagnostic checks", () => {
    const replayed = historyFromEvents([
      {
        type: "change_diagnostics",
        seq: 0,
        timestamp: "t",
        callId: "c1",
        status: "clean",
        files: ["a.ts"],
        diagnostics: [],
        detail: "clean",
        maxAttempts: 2,
      },
    ]);
    expect(replayed).toEqual([]);
  });

  it("tells a resumed model about a completed workspace undo only", () => {
    const replayed = historyFromEvents([
      { type: "user_message", seq: 0, timestamp: "t", text: "change it" },
      { type: "assistant_text", seq: 1, timestamp: "t", text: "done" },
      {
        type: "workspace_undo",
        seq: 2,
        timestamp: "t",
        status: "restored",
        commit: "0123456789abcdef",
        paths: ["src/a.ts"],
        detail: "annullata modifica 0123456 · src/a.ts",
      },
      {
        type: "workspace_undo",
        seq: 3,
        timestamp: "t",
        status: "empty",
        paths: [],
        detail: "no LocalHarness change to undo",
      },
    ]);

    expect(replayed).toHaveLength(3);
    expect(replayed.at(-1)).toMatchObject({ role: "user" });
    expect(replayed.at(-1)?.content).toContain("workspace undo");
    expect(replayed.at(-1)?.content).toContain("src/a.ts");
  });

  it("keeps legacy advisor events out of reconstructed model history", () => {
    const replayed = historyFromEvents([
      { type: "chat_profile", seq: 0, timestamp: "t", profile: "remote", location: "remote" },
      { type: "host_message", seq: 1, timestamp: "t", kind: "advisor_request", referenceId: "a1", text: "bounded facts" },
      { type: "advisor_response", seq: 2, timestamp: "t", role: "advisor", adviceId: "a1", advisorProfile: "remote", text: "inspect the parser" },
      { type: "advisor_response", seq: 3, timestamp: "t", role: "source", adviceId: "a1", advisorProfile: "remote", text: "display-only duplicate" },
    ]);
    expect(replayed).toEqual([]);
  });

  it("keeps an exchange with the image service out of the model's history", () => {
    // The model was never shown this request, so a resumed chat must not show
    // it either: neither the words nor the megabyte of photograph beside them.
    const replayed = historyFromEvents([
      { type: "user_message", seq: 0, timestamp: "t", text: "hello" },
      { type: "assistant_text", seq: 1, timestamp: "t", text: "hi" },
      {
        type: "image_request",
        seq: 2,
        timestamp: "t",
        requestId: "r1",
        prompt: "make the sky darker",
        images: ["data:image/png;base64,AAAA"],
      },
      {
        type: "image_result",
        seq: 3,
        timestamp: "t",
        requestId: "r1",
        status: "succeeded",
        path: "images/a.png",
        width: 1024,
        height: 1024,
        elapsedMs: 31_000,
      },
      { type: "user_message", seq: 4, timestamp: "t", text: "thanks" },
    ]);
    expect(replayed.map((message) => [message.role, message.content])).toEqual([
      ["user", "hello"],
      ["assistant", "hi"],
      ["user", "thanks"],
    ]);
  });

  it("keeps tool results after the assistant message that requested them", async () => {
    const { generate } = scriptedGenerate(sessionScript());
    const transcript = new Transcript();
    await new TurnOrchestrator({
      generate,
      tools: [echoTool],
      transcript,
    }).runTurn("hi");

    const replayed = historyFromEvents(transcript.all());
    const roles = replayed.map((m) => m.role);
    expect(roles).toEqual([
      "user",
      "assistant", // text + two calls
      "tool",
      "tool",
      "assistant", // tool-only generation
      "tool",
      "assistant", // closing text
    ]);
    const withCalls = replayed[1]!;
    expect(withCalls.content).toBe("let me look");
    expect(withCalls.tool_calls?.map((c) => c.id)).toEqual(["c1", "c2"]);
    expect(replayed[2]).toMatchObject({ role: "tool", tool_call_id: "c1" });
    expect(replayed[3]).toMatchObject({ role: "tool", tool_call_id: "c2" });
    expect(replayed[4]!.tool_calls?.map((c) => c.id)).toEqual(["c3"]);
  });

  it("preserves provider call ids recycled across generations", async () => {
    const script: ChatMessage[] = [
      { role: "assistant", content: "", tool_calls: toolCall("call_0", { step: 1 }) },
      { role: "assistant", content: "", tool_calls: toolCall("call_0", { step: 2 }) },
      { role: "assistant", content: "done" },
    ];
    const { generate } = scriptedGenerate(script);
    const transcript = new Transcript();
    await new TurnOrchestrator({
      generate,
      tools: [echoTool],
      transcript,
    }).runTurn("run both steps");

    const replayed = historyFromEvents(transcript.all());
    const emittedCalls = replayed.flatMap((message) => message.tool_calls ?? []);
    expect(
      emittedCalls.map((call) => JSON.parse(call.function.arguments).step),
    ).toEqual([1, 2]);
    expect(new Set(emittedCalls.map((call) => call.id)).size).toBe(2);
    const answers = replayed
      .filter((message) => message.role === "tool")
      .map((message) => message.tool_call_id);
    expect(answers).toEqual(emittedCalls.map((call) => call.id));
  });

  it("still deduplicates repeated transcript lines inside one generation", () => {
    const request = {
      callId: "call_0",
      name: "echo",
      arguments: { step: 1 },
    };
    const outcome = {
      status: "succeeded" as const,
      observations: [],
      changedPaths: [],
      verification: { status: "success" as const, details: "ok" },
    };
    const replayed = historyFromEvents([
      { type: "generation_metrics", seq: 0, timestamp: "t", generation: 1, turnGeneration: 1, metrics: {} },
      { type: "tool_call_proposed", seq: 1, timestamp: "t", request },
      { type: "tool_call_proposed", seq: 2, timestamp: "t", request },
      { type: "tool_call_finished", seq: 3, timestamp: "t", callId: "call_0", outcome },
      { type: "tool_call_finished", seq: 4, timestamp: "t", callId: "call_0", outcome },
    ]);

    expect(replayed.flatMap((message) => message.tool_calls ?? [])).toHaveLength(1);
    expect(replayed.filter((message) => message.role === "tool")).toHaveLength(1);
  });

  it("replays retired events and keeps complete tool observations", () => {
    const transcript = new Transcript();
    const output = "first line\nsecond line\nthird line";

    transcript.append({
      type: "tool_routing_resolved",
      catalogToolCount: 2,
      visibleToolCount: 1,
      activatedGroups: [],
    });
    transcript.append({ type: "user_message", text: "inspect the result" });
    transcript.append({
      type: "tool_call_proposed",
      request: {
        callId: "c1",
        name: "echo",
        arguments: { path: "a" },
      },
    });
    transcript.append({
      type: "tool_call_finished",
      callId: "c1",
      outcome: {
        status: "succeeded",
        observations: [
          { timestamp: "t", message: output, source: "stdout" },
        ],
        changedPaths: [],
        verification: { status: "success", details: "postcondition met" },
      },
    });
    transcript.append({
      type: "observation_projected",
      callId: "c1",
      tool: "echo",
      sources: ["stdout"],
      budgetBytes: 16,
      originalBytes: 100,
      projectedBytes: 16,
      reclaimedBytes: 84,
      elidedLines: 1,
    });
    transcript.append({
      type: "context_epoch",
      epoch: 1,
      generation: 1,
      reason: "context_pressure",
      reasoningCutoffMessageCount: 3,
      reasoningMessagesRemoved: 1,
      reasoningBytesRemoved: 10,
      reclaimedContextBytes: 20,
      minimumReclaimBytes: 1,
      promptTokens: 100,
      completionTokens: 10,
      contextSize: 200,
      usedTokens: 150,
      triggerRatio: 0.9,
    });
    transcript.append({
      type: "turn_continuation",
      reason: "inspection_progress",
      attempt: 1,
      message: "continue the inspection",
    });
    transcript.append({ type: "assistant_text", text: "done" });

    const replayed = historyFromEvents(transcript.all());

    expect(replayed).toEqual([
      { role: "user", content: "inspect the result" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: "c1",
            type: "function",
            function: {
              name: "echo",
              arguments: JSON.stringify({ path: "a" }),
            },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "c1",
        content: JSON.stringify({
          status: "succeeded",
          output,
          verification: "postcondition met",
        }),
      },
      { role: "user", content: "continue the inspection" },
      { role: "assistant", content: "done" },
    ]);
    expect(String(replayed[2]?.content)).not.toContain("elided");
  });
});
