/**
 * Orchestrator contract tests: the Verify phase decides success, and the
 * host loop budget stops runaway turns without giving the model a closing
 * word.
 */

import { describe, expect, it, vi } from "vitest";
import type {
  ChatMessage,
  RawExecution,
  ToolAdapter,
  Verification,
} from "@localharness/protocol";
import { DegenerateOutputError } from "../src/degeneration.js";
import { historyFromEvents } from "../src/replay.js";
import { Transcript } from "../src/transcript.js";
import { LspSelfCorrection, type DiagnosticSnapshot } from "../src/selfCorrection.js";
import {
  TurnOrchestrator,
  type GenerateFn,
  type GenerateResult,
} from "../src/orchestrator.js";

function fakeAdapter(options: {
  name?: string;
  readonly?: boolean;
  executeError?: string;
  verifyFails?: boolean;
}): ToolAdapter {
  return {
    spec: {
      name: options.name ?? "fake_tool",
      description: "test tool",
      parameters: { type: "object", properties: {} },
      readonly: options.readonly ?? true,
    },
    async execute(): Promise<RawExecution> {
      return {
        observations: [
          { timestamp: "t", message: "ran", source: "system" },
        ],
        changedPaths: [],
        ...(options.executeError
          ? { error: { code: "EFAKE", message: options.executeError } }
          : {}),
      };
    },
    async verify(): Promise<Verification> {
      return options.verifyFails
        ? { status: "failure", details: "postcondition not met" }
        : { status: "success", details: "postcondition met" };
    },
  };
}

function mutatingPatchAdapter(): ToolAdapter {
  return {
    spec: {
      name: "edit_file",
      description: "test edit",
      parameters: { type: "object", properties: {} },
      readonly: false,
    },
    async execute(): Promise<RawExecution> {
      return {
        observations: [],
        changedPaths: [
          { path: "src/a.ts", expectedKind: "file", operation: "update" },
        ],
      };
    },
    async verify(): Promise<Verification> {
      return { status: "success", details: "content hash verified" };
    },
  };
}

const TEST_EDIT = { path: "src/a.ts", old_string: "old", new_string: "new" };

/** Scripted model: each generate call pops the next assistant message. */
function scriptedGenerate(script: ChatMessage[]): {
  generate: GenerateFn;
  calls: ChatMessage[][];
  toolCounts: number[];
} {
  const calls: ChatMessage[][] = [];
  const toolCounts: number[] = [];
  const generate: GenerateFn = async (messages, tools): Promise<GenerateResult> => {
    calls.push([...messages]);
    toolCounts.push(tools.length);
    const message = script.shift();
    if (!message) throw new Error("script exhausted");
    return { message, finishReason: message.tool_calls ? "tool_calls" : "stop" };
  };
  return { generate, calls, toolCounts };
}

function toolCallMessage(name: string, args: unknown, id = "c1"): ChatMessage {
  return {
    role: "assistant",
    content: "",
    tool_calls: [
      {
        id,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  };
}

/** One assistant message proposing several calls to the same tool at once. */
function multiCallMessage(
  name: string,
  calls: Array<{ id: string; args: unknown }>,
): ChatMessage {
  return {
    role: "assistant",
    content: "",
    tool_calls: calls.map(({ id, args }) => ({
      id,
      type: "function" as const,
      function: { name, arguments: JSON.stringify(args) },
    })),
  };
}


/** One assistant message whose argument strings are given verbatim. */
function rawCallMessage(
  name: string,
  calls: Array<{ id: string; raw: string }>,
): ChatMessage {
  return {
    role: "assistant",
    content: "",
    tool_calls: calls.map(({ id, raw }) => ({
      id,
      type: "function" as const,
      function: { name, arguments: raw },
    })),
  };
}

/**
 * Tool call ids that replay would send to a provider without an answer. A
 * dangling call breaks strict chat templates, so the host must never leave
 * one — not after a dedup, not after an abort, not after a provider error.
 */
function danglingToolCalls(transcript: Transcript): string[] {
  const history = historyFromEvents(transcript.all());
  const answered = new Set(
    history.flatMap((message) =>
      message.role === "tool" && message.tool_call_id
        ? [message.tool_call_id]
        : [],
    ),
  );
  return history
    .flatMap((message) => message.tool_calls ?? [])
    .map((call) => call.id)
    .filter((id) => !answered.has(id));
}

/** Verifier: succeeds and changes nothing, like run_tests on a green suite. */
describe("TurnOrchestrator", () => {
  it("carries attached images into the provider message and the transcript", async () => {
    const { generate, calls } = scriptedGenerate([
      { role: "assistant", content: "got it" },
    ]);
    const transcript = new Transcript();
    const url = "data:image/png;base64,ZZZZ";
    await new TurnOrchestrator({ generate, tools: [], transcript }).runTurn(
      "what is this",
      [url],
    );

    // The provider sees an OpenAI-shaped multimodal user message.
    expect(calls[0]!.at(-1)).toEqual({
      role: "user",
      content: [
        { type: "text", text: "what is this" },
        { type: "image_url", image_url: { url } },
      ],
    });
    // The append-only transcript persists the images for replay/redraw.
    const userEvent = transcript.all().find((e) => e.type === "user_message");
    expect(userEvent).toMatchObject({ text: "what is this", images: [url] });
  });

  it("omits images from the transcript event when a turn has none", async () => {
    const { generate } = scriptedGenerate([{ role: "assistant", content: "ok" }]);
    const transcript = new Transcript();
    await new TurnOrchestrator({ generate, tools: [], transcript }).runTurn("plain");
    const userEvent = transcript.all().find((e) => e.type === "user_message");
    expect(userEvent).toEqual({
      type: "user_message",
      seq: 0,
      timestamp: expect.any(String),
      text: "plain",
    });
  });

  it("fails a call whose arguments parse to non-object JSON", async () => {
    const { generate } = scriptedGenerate([
      toolCallMessage("fake_tool", [1, 2, 3]),
      { role: "assistant", content: "done" },
    ]);
    const transcript = new Transcript();
    const orchestrator = new TurnOrchestrator({
      generate,
      tools: [fakeAdapter({})],
      transcript,
    });

    const result = await orchestrator.runTurn("go");
    expect(result.stopReason).toBe("completed");
    const finished = transcript
      .all()
      .find((event) => event.type === "tool_call_finished") as {
      outcome: { status: string; error?: { code: string } };
    };
    expect(finished.outcome.status).toBe("failed");
    expect(finished.outcome.error?.code).toBe("INVALID_ARGS");
  });

  it("stops with context_exhausted instead of overflowing n_ctx", async () => {
    const generate: GenerateFn = async () => ({
      message: toolCallMessage("fake_tool", { path: "x" }),
      finishReason: "tool_calls",
      metrics: { promptTokens: 60_000, completionTokens: 2_000 },
    });
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [fakeAdapter({})],
      transcript,
      getContextSize: () => 64_000,
    }).runTurn("go");

    // 62000/64000 = 96.9% >= the 95% stop threshold.
    expect(result.stopReason).toBe("context_exhausted");
    expect(result.detail).toContain("62000/64000");
    // The proposed call was never executed but still got an honest outcome.
    const finished = transcript
      .all()
      .find((event) => event.type === "tool_call_finished") as {
      outcome: { status: string; error?: { code: string } };
    };
    expect(finished.outcome.status).toBe("cancelled");
    expect(finished.outcome.error?.code).toBe("TURN_STOPPED");
    expect(
      transcript.all().some((event) => event.type === "tool_call_started"),
    ).toBe(false);
  });

  it("maps a provider context rejection to context_exhausted", async () => {
    const error = Object.assign(new Error("request exceeds n_ctx"), {
      code: "PROVIDER_CONTEXT_EXCEEDED",
    });
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate: async () => {
        throw error;
      },
      tools: [],
      transcript,
    }).runTurn("finish");

    expect(result.stopReason).toBe("context_exhausted");
    expect(result.detail).toContain("context-window limit");
    expect(transcript.all()).toContainEqual(
      expect.objectContaining({
        type: "turn_stopped",
        reason: "context_exhausted",
      }),
    );
  });

  it("stays quiet past 80% while under the absolute warn floor", async () => {
    const calls: ChatMessage[][] = [];
    const script: GenerateResult[] = [
      {
        message: toolCallMessage("fake_tool", {}),
        finishReason: "tool_calls",
        metrics: { promptTokens: 52_000, completionTokens: 1_000 },
      },
      { message: { role: "assistant", content: "done" }, finishReason: "stop" },
    ];
    const generate: GenerateFn = async (messages) => {
      calls.push([...messages]);
      return script.shift()!;
    };
    const result = await new TurnOrchestrator({
      generate,
      tools: [fakeAdapter({})],
      transcript: new Transcript(),
      getContextSize: () => 64_000,
    }).runTurn("go");

    // 53000/64000 = 82.8%: full enough to trip the old warning, which no
    // longer exists.
    expect(result.stopReason).toBe("completed");
    expect(calls).toHaveLength(2);
    expect(JSON.stringify(calls)).not.toContain("context window is");
  });

  it("does not warn the model about context pressure, at any fill level", async () => {
    const used = 1_100_000;
    const contextSize = Math.round(used / 0.83);
    const calls: ChatMessage[][] = [];
    const script: GenerateResult[] = [
      {
        message: toolCallMessage("fake_tool", {}),
        finishReason: "tool_calls",
        metrics: { promptTokens: used - 1_000, completionTokens: 1_000 },
      },
      { message: { role: "assistant", content: "done" }, finishReason: "stop" },
    ];
    const generate: GenerateFn = async (messages) => {
      calls.push([...messages]);
      return script.shift()!;
    };
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [fakeAdapter({})],
      transcript,
      getContextSize: () => contextSize,
    }).runTurn("go");

    // 83% of a window large enough to clear the old floor. The turn still
    // completes, and the STOP at 95% is untouched — but the model is never
    // told, because host text at the tail steers it toward caution nobody
    // asked for. Removed together with the cost notice.
    expect(result.stopReason).toBe("completed");
    expect(calls).toHaveLength(2);
    expect(JSON.stringify(calls)).not.toContain("context window is");
    expect(
      transcript
        .all()
        .some(
          (event) =>
            event.type === "user_message" && event.text.includes("context window"),
        ),
    ).toBe(false);
  });


  it("ignores context pressure without a probed n_ctx", async () => {
    const { generate } = scriptedGenerate([
      toolCallMessage("fake_tool", {}),
      { role: "assistant", content: "done" },
    ]);
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [fakeAdapter({})],
      transcript,
    }).runTurn("go");
    expect(result.stopReason).toBe("completed");
  });

  it("completes when the model answers without tool calls", async () => {
    const { generate } = scriptedGenerate([
      { role: "assistant", content: "hello" },
    ]);
    const transcript = new Transcript();
    const orchestrator = new TurnOrchestrator({
      generate,
      tools: [],
      transcript,
    });

    const result = await orchestrator.runTurn("hi");
    expect(result.stopReason).toBe("completed");
    expect(result.finalText).toBe("hello");
  });




  it("records generation metrics as a transcript event", async () => {
    const generate: GenerateFn = async () => ({
      message: { role: "assistant", content: "hello" },
      finishReason: "stop",
      metrics: { totalTokens: 60, tokensPerSecond: 25 },
    });
    const transcript = new Transcript();
    await new TurnOrchestrator({ generate, tools: [], transcript }).runTurn("hi");

    const metricsEvent = transcript
      .all()
      .find((e) => e.type === "generation_metrics");
    expect(metricsEvent?.type).toBe("generation_metrics");
    if (metricsEvent?.type === "generation_metrics") {
      expect(metricsEvent.generation).toBe(1);
      expect(metricsEvent.metrics.totalTokens).toBe(60);
      expect(metricsEvent.metrics.tokensPerSecond).toBe(25);
    }
  });

  it("records one content-free context ledger before every generation", async () => {
    const { generate } = scriptedGenerate([
      { role: "assistant", content: "first" },
      { role: "assistant", content: "second" },
    ]);
    const transcript = new Transcript();
    const orchestrator = new TurnOrchestrator({
      generate,
      tools: [],
      transcript,
      systemMessage: "private system prompt",
      systemPromptSourceBytes: {
        baseSystemPrompt: 21,
        projectInstructions: 0,
        workspaceContext: 0,
      },
    });

    await orchestrator.runTurn("private first request");
    await orchestrator.runTurn("private second request");

    const ledgers = transcript
      .all()
      .filter((event) => event.type === "context_accounting");
    expect(ledgers).toHaveLength(2);
    expect(ledgers.map((event) => event.generation)).toEqual([1, 2]);
    expect(ledgers.map((event) => event.turnGeneration)).toEqual([1, 1]);
    expect(ledgers[1]!.messagesBytes).toBeGreaterThan(ledgers[0]!.messagesBytes);
    expect(ledgers[0]!.systemPromptSources?.baseSystemPrompt).toBe(21);
    expect(JSON.stringify(ledgers)).not.toContain("private system prompt");
    expect(JSON.stringify(ledgers)).not.toContain("private first request");
    expect(JSON.stringify(ledgers)).not.toContain("private second request");

    const types = transcript.all().map((event) => event.type);
    expect(types.indexOf("context_accounting")).toBeLessThan(
      types.indexOf("assistant_text"),
    );
  });

  it("keeps the plan reminder in place across generations without persisting it", async () => {
    const { generate, calls } = scriptedGenerate([
      toolCallMessage(
        "update_plan",
        {
          items: [
            {
              id: "a",
              title: "keep the plan reminder covered",
              status: "pending",
            },
          ],
        },
        "plan-1",
      ),
      toolCallMessage("fake_tool", {}, "fake-1"),
      { role: "assistant", content: "done" },
      { role: "assistant", content: "done after the plan reminder" },
    ]);
    const transcript = new Transcript();
    await new TurnOrchestrator({
      generate,
      tools: [fakeAdapter({})],
      transcript,
    }).runTurn("go");

    expect(calls).toHaveLength(4);
    expect(calls[0]?.some((message) =>
      message.content.includes("<host-policy-reminder>"),
    )).toBe(false);
    expect(calls[1]?.at(-1)).toMatchObject({
      role: "user",
      content: expect.stringContaining("Host plan revision 1"),
    });
    expect(calls[1]?.at(-1)?.content).toContain(
      "[pending] a: keep the plan reminder covered",
    );
    expect(calls[2]?.slice(0, calls[1]?.length)).toEqual(calls[1]);
    expect(
      historyFromEvents(transcript.all()).some((message) =>
        message.content.includes("<host-policy-reminder>"),
      ),
    ).toBe(false);
    expect(calls[2]?.some((message) => message.role === "tool")).toBe(true);
  });

  it("retires a cleared plan without moving the previous reminder", async () => {
    const { generate, calls } = scriptedGenerate([
      toolCallMessage(
        "update_plan",
        {
          items: [
            { id: "a", title: "keep the old reminder", status: "pending" },
          ],
        },
        "plan-1",
      ),
      toolCallMessage("update_plan", { items: [] }, "plan-2"),
      { role: "assistant", content: "done" },
    ]);
    const transcript = new Transcript();
    await new TurnOrchestrator({
      generate,
      tools: [],
      transcript,
    }).runTurn("go");

    expect(calls).toHaveLength(3);
    expect(
      calls[0]?.some((message) =>
        message.content.includes("<host-policy-reminder>"),
      ),
    ).toBe(false);
    expect(calls[1]?.at(-1)?.content).toContain("Host plan revision 1");
    expect(calls[2]?.at(-1)?.content).toContain(
      "Host plan revision 2 is empty; previous plan reminders no longer apply.",
    );
    expect(calls[2]?.slice(0, calls[1]!.length)).toEqual(calls[1]);
    expect(
      calls[2]?.filter((message) =>
        message.content.includes("Host plan revision 1"),
      ),
    ).toHaveLength(1);
  });

  it("does not nudge or hide tools during twenty consecutive read-only calls", async () => {
    const script: ChatMessage[] = Array.from({ length: 20 }, (_, index) =>
      toolCallMessage(
        index % 2 === 0 ? "read_file" : "search_text",
        {},
        `read-${index + 1}`,
      ),
    );
    script.push({ role: "assistant", content: "done" });
    const requests: Array<{ messages: ChatMessage[]; tools: string[] }> = [];
    const generate: GenerateFn = async (messages, tools) => {
      requests.push({
        messages: [...messages],
        tools: tools.map((tool) => tool.function.name),
      });
      const message = script.shift();
      if (!message) throw new Error("script exhausted");
      return {
        message,
        finishReason: message.tool_calls ? "tool_calls" : "stop",
      };
    };
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [
        fakeAdapter({ name: "read_file", readonly: true }),
        fakeAdapter({ name: "search_text", readonly: true }),
      ],
      transcript,
    }).runTurn("inspect");

    expect(result.stopReason).toBe("completed");
    expect(requests).toHaveLength(21);
    const expectedTools = ["read_file", "search_text", "update_plan"];
    for (const request of requests) {
      expect(request.tools).toEqual(expectedTools);
      expect(
        request.messages
          .filter((message) => message.role === "user")
          .map((message) => message.content),
      ).toEqual(["inspect"]);
    }
    expect(
      transcript.all().some((event) => event.type === "turn_continuation"),
    ).toBe(false);
    expect(
      historyFromEvents(transcript.all())
        .filter((message) => message.role === "user")
        .map((message) => message.content),
    ).toEqual(["inspect"]);
  });

  it("pauses a verified mutation for host review and reports an undo to the model", async () => {
    const { generate, calls } = scriptedGenerate([
      toolCallMessage("fake_tool", { path: "f.ts" }),
      { role: "assistant", content: "change was undone" },
    ]);
    const transcript = new Transcript();
    const phases: string[] = [];
    const adapter = fakeAdapter({ readonly: false });
    const execute = adapter.execute;
    adapter.execute = async (args) => ({
      ...(await execute(args)),
      verificationHint: { privateSnapshot: "old bytes" },
    });
    const orchestrator = new TurnOrchestrator({
      generate,
      tools: [adapter],
      transcript,
      policy: () => ({ ruling: "allowed", reason: "review after edit" }),
      beforeExecute: async () => {
        phases.push("snapshot");
        return { before: "old" };
      },
      reviewOutcome: async (_request, _spec, outcome, prepared, raw) => {
        phases.push(`review:${String((prepared as { before: string }).before)}`);
        expect(outcome.status).toBe("succeeded");
        expect(raw.verificationHint?.privateSnapshot).toBe("old bytes");
        return {
          status: "cancelled",
          observations: outcome.observations,
          changedPaths: [],
          error: { code: "USER_UNDONE", message: "user restored the file" },
        };
      },
    });

    const result = await orchestrator.runTurn("edit it");

    expect(phases).toEqual(["snapshot", "review:old"]);
    expect(result.finalText).toBe("change was undone");
    expect(calls[1]?.at(-1)).toMatchObject({
      role: "tool",
      content: expect.stringContaining("USER_UNDONE"),
    });
    const finished = transcript
      .all()
      .find((event) => event.type === "tool_call_finished");
    expect(finished).toMatchObject({
      type: "tool_call_finished",
      outcome: { status: "cancelled", error: { code: "USER_UNDONE" } },
    });
  });

  it("does not execute when preparing a reversible mutation fails", async () => {
    let executed = false;
    const adapter = fakeAdapter({ readonly: false });
    const originalExecute = adapter.execute;
    adapter.execute = async (args) => {
      executed = true;
      return originalExecute(args);
    };
    const { generate } = scriptedGenerate([
      toolCallMessage("fake_tool", { path: "missing.ts" }),
      { role: "assistant", content: "not changed" },
    ]);
    const transcript = new Transcript();
    await new TurnOrchestrator({
      generate,
      tools: [adapter],
      transcript,
      policy: () => ({ ruling: "allowed", reason: "review after edit" }),
      beforeExecute: async () => {
        throw new Error("snapshot failed");
      },
    }).runTurn("edit it");

    expect(executed).toBe(false);
    expect(transcript.all()).toContainEqual(
      expect.objectContaining({
        type: "tool_call_finished",
        outcome: expect.objectContaining({
          status: "failed",
          error: expect.objectContaining({ code: "PREPARE_FAILED" }),
        }),
      }),
    );
  });

  it("normalizes tool arguments before transcript, budget and execution", async () => {
    let executedArgs: Record<string, unknown> | undefined;
    const adapter = fakeAdapter({ name: "edit_file" });
    const originalExecute = adapter.execute;
    adapter.execute = async (args) => {
      executedArgs = args;
      return originalExecute(args);
    };
    const { generate } = scriptedGenerate([
      toolCallMessage("edit_file", { patch: "normalized later" }),
      { role: "assistant", content: "done" },
    ]);
    const transcript = new Transcript();

    await new TurnOrchestrator({
      generate,
      tools: [adapter],
      transcript,
      normalizeArguments: async (_name, args) => ({ ...args, path: "target.ts" }),
    }).runTurn("edit it");

    expect(executedArgs?.path).toBe("target.ts");
    expect(transcript.all()).toContainEqual(
      expect.objectContaining({
        type: "tool_call_proposed",
        request: expect.objectContaining({
          arguments: expect.objectContaining({ path: "target.ts" }),
        }),
      }),
    );
  });

  it("marks the outcome failed when verification fails, even if execute reported no error", async () => {
    const { generate } = scriptedGenerate([
      toolCallMessage("fake_tool", {}),
      { role: "assistant", content: "done" },
    ]);
    const transcript = new Transcript();
    const orchestrator = new TurnOrchestrator({
      generate,
      tools: [fakeAdapter({ verifyFails: true })],
      transcript,
      budget: { stopAfterRepeatedFailure: 10 },
    });

    await orchestrator.runTurn("go");
    const finished = transcript
      .all()
      .find((e) => e.type === "tool_call_finished");
    expect(finished?.type).toBe("tool_call_finished");
    if (finished?.type === "tool_call_finished") {
      expect(finished.outcome.status).toBe("failed");
      if (finished.outcome.status === "failed") {
        expect(finished.outcome.error.code).toBe("VERIFY_FAILED");
      }
    }
  });

  it("stops after consecutive failures without letting the model close", async () => {
    const { generate, calls } = scriptedGenerate([
      toolCallMessage("fake_tool", { attempt: 1 }, "c1"),
      toolCallMessage("fake_tool", { attempt: 2 }, "c2"),
      { role: "assistant", content: "I should never be asked this" },
    ]);
    const transcript = new Transcript();
    const orchestrator = new TurnOrchestrator({
      generate,
      tools: [fakeAdapter({ executeError: "boom" })],
      transcript,
      // Exercise the stop mechanism directly; product defaults deliberately
      // allow more recovery attempts before reaching the same guardrail.
      budget: { stopAfterRepeatedFailure: 2 },
    });

    const result = await orchestrator.runTurn("go");
    expect(result.stopReason).toBe("budget_repeated_failures");
    // Two generate calls only: the model gets no closing turn after the stop.
    expect(calls.length).toBe(2);
    const last = transcript.all().at(-1);
    expect(last?.type).toBe("turn_stopped");
  });

  it("stops when the same call repeats beyond the limit, even when it succeeds", async () => {
    const same = (id: string) => toolCallMessage("fake_tool", { x: 1 }, id);
    const { generate } = scriptedGenerate([
      same("c1"),
      same("c2"),
      same("c3"),
      same("c4"),
    ]);
    const transcript = new Transcript();
    const orchestrator = new TurnOrchestrator({
      generate,
      tools: [fakeAdapter({})],
      transcript,
      budget: { maxIdenticalCalls: 3 },
    });

    const result = await orchestrator.runTurn("go");
    expect(result.stopReason).toBe("budget_identical_calls");
  });


  it("records a single aggregated diagnostic event per generation", async () => {
    const { generate } = scriptedGenerate([
      multiCallMessage("search_text", [
        { id: "c1", args: {} },
        { id: "c2", args: {} },
        { id: "c3", args: {} },
      ]),
      { role: "assistant", content: "done" },
    ]);
    const transcript = new Transcript();
    await new TurnOrchestrator({
      generate,
      tools: [fakeAdapter({ name: "search_text" })],
      transcript,
    }).runTurn("go");

    const deduped = transcript
      .all()
      .filter((event) => event.type === "tool_calls_deduplicated");
    expect(deduped).toHaveLength(1);
    expect(deduped[0]).toMatchObject({
      received: 3,
      unique: 1,
      dropped: 2,
      tools: ["search_text"],
    });
  });

  it("leaves a response without duplicates untouched", async () => {
    let executions = 0;
    const adapter = fakeAdapter({});
    const originalExecute = adapter.execute;
    adapter.execute = async (args) => {
      executions += 1;
      return originalExecute(args);
    };
    const { generate } = scriptedGenerate([
      multiCallMessage("fake_tool", [
        { id: "c1", args: { path: "a.ts" } },
        { id: "c2", args: { path: "b.ts" } },
        { id: "c3", args: { path: "c.ts" } },
      ]),
      { role: "assistant", content: "done" },
    ]);
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [adapter],
      transcript,
    }).runTurn("read them");

    expect(result.stopReason).toBe("completed");
    // Same tool, different arguments: real work, everything preserved.
    expect(executions).toBe(3);
    expect(
      transcript.all().filter((e) => e.type === "tool_call_proposed"),
    ).toHaveLength(3);
    expect(
      transcript.all().some((e) => e.type === "tool_calls_deduplicated"),
    ).toBe(false);
  });

  it("preserves the order of the first calls when duplicates are scattered", async () => {
    const executed: string[] = [];
    const adapter = fakeAdapter({});
    adapter.execute = async (args) => {
      executed.push(JSON.stringify(args));
      return { observations: [], changedPaths: [] };
    };
    const { generate } = scriptedGenerate([
      multiCallMessage("fake_tool", [
        { id: "c1", args: { path: "a.ts" } },
        { id: "c2", args: { path: "b.ts" } },
        { id: "c3", args: { path: "a.ts" } },
        { id: "c4", args: { path: "c.ts" } },
        { id: "c5", args: { path: "b.ts" } },
      ]),
      { role: "assistant", content: "done" },
    ]);
    const transcript = new Transcript();
    await new TurnOrchestrator({
      generate,
      tools: [adapter],
      transcript,
    }).runTurn("read them");

    expect(executed).toEqual([
      '{"path":"a.ts"}',
      '{"path":"b.ts"}',
      '{"path":"c.ts"}',
    ]);
    expect(
      transcript
        .all()
        .filter((e) => e.type === "tool_call_proposed")
        .map((e) => e.request.callId),
    ).toEqual(["c1", "c2", "c4"]);
  });

  it("treats the same arguments in a different order as identical", async () => {
    let executions = 0;
    const adapter = fakeAdapter({});
    adapter.execute = async () => {
      executions += 1;
      return { observations: [], changedPaths: [] };
    };
    const { generate } = scriptedGenerate([
      rawCallMessage("fake_tool", [
        { id: "c1", raw: '{"path":"a.ts","limit":10}' },
        { id: "c2", raw: '{"limit":10,"path":"a.ts"}' },
        { id: "c3", raw: '{ "path" : "a.ts" , "limit" : 10 }' },
      ]),
      { role: "assistant", content: "done" },
    ]);
    const transcript = new Transcript();
    await new TurnOrchestrator({
      generate,
      tools: [adapter],
      transcript,
    }).runTurn("read it");

    expect(executions).toBe(1);
    expect(transcript.all()).toContainEqual(
      expect.objectContaining({
        type: "tool_calls_deduplicated",
        received: 3,
        unique: 1,
        dropped: 2,
      }),
    );
  });

  // Deduplication applies WITHIN one response. Asking the same thing after
  // seeing the answer is another question, and remains the loop budget's job.
  it("leaves repetitions across generations to the loop budget", async () => {
    const flood = (generation: number) =>
      multiCallMessage(
        "fake_tool",
        Array.from({ length: 50 }, (_, index) => ({
          id: `g${generation}-c${index}`,
          args: { x: 1 },
        })),
      );
    const { generate, calls } = scriptedGenerate([
      flood(1),
      flood(2),
      flood(3),
      flood(4),
    ]);
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [fakeAdapter({})],
      transcript,
      budget: { maxIdenticalCalls: 3 },
    }).runTurn("go");

    // The turn STOPS. Identical-call recovery was removed:
    // replayed against nine real stalls it did not reduce repetition
    // (21% -> 24%) and moved the model from attempting a change to reading
    // again. Without it the budget does its job and closes the turn instead of
    // buying one more generation that does not change the move.
    expect(result.stopReason).toBe("budget_identical_calls");
    expect(calls).toHaveLength(4);
    const events = transcript.all();
    expect(events.filter((e) => e.type === "tool_call_proposed")).toHaveLength(4);
    expect(
      events.filter((e) => e.type === "tool_calls_deduplicated"),
    ).toHaveLength(4);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "tool_call_finished",
        outcome: expect.objectContaining({
          status: "cancelled",
          error: expect.objectContaining({ code: "BUDGET_STOPPED" }),
        }),
      }),
    );
    // And no continuation: the host no longer buys a second attempt.
    expect(
      events.filter(
        (e) => e.type === "turn_continuation" && e.reason === "budget_identical_call",
      ),
    ).toHaveLength(0);
    expect(danglingToolCalls(transcript)).toEqual([]);
  });

  // The exact shape of the incident: the generation that floods is also the
  // one that fills the window. Previously 628 calls were cancelled one by one.
  it("cancels a single call when context pressure stops a flood", async () => {
    const generate: GenerateFn = async () => ({
      message: multiCallMessage(
        "fake_tool",
        Array.from({ length: 300 }, (_, index) => ({
          id: `c${index}`,
          args: { path: "x" },
        })),
      ),
      finishReason: "tool_calls",
      metrics: { promptTokens: 60_000, completionTokens: 2_000 },
    });
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [fakeAdapter({})],
      transcript,
      getContextSize: () => 64_000,
    }).runTurn("go");

    expect(result.stopReason).toBe("context_exhausted");
    const finished = transcript
      .all()
      .filter((e) => e.type === "tool_call_finished");
    expect(finished).toHaveLength(1);
    expect(finished[0]!.outcome).toMatchObject({
      status: "cancelled",
      error: { code: "TURN_STOPPED" },
    });
    expect(transcript.all()).toContainEqual(
      expect.objectContaining({
        type: "tool_calls_deduplicated",
        received: 300,
        unique: 1,
        dropped: 299,
      }),
    );
    expect(danglingToolCalls(transcript)).toEqual([]);
  });

  it("leaves no pending calls when the user stops a flood", async () => {
    const controller = new AbortController();
    let executions = 0;
    const adapter = fakeAdapter({});
    adapter.execute = async () => {
      executions += 1;
      return { observations: [], changedPaths: [] };
    };
    const generate: GenerateFn = async () => {
      controller.abort();
      return {
        message: multiCallMessage(
          "fake_tool",
          Array.from({ length: 100 }, (_, index) => ({
            id: `c${index}`,
            args: { x: 1 },
          })),
        ),
        finishReason: "tool_calls",
      };
    };
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [adapter],
      transcript,
    }).runTurn("go", undefined, controller.signal);

    expect(result.stopReason).toBe("cancelled");
    expect(executions).toBe(0);
    const finished = transcript
      .all()
      .filter((e) => e.type === "tool_call_finished");
    expect(finished.map((e) => e.callId)).toEqual(["c0"]);
    expect(finished[0]!.outcome).toMatchObject({
      status: "cancelled",
      error: { code: "TURN_STOPPED" },
    });
    expect(danglingToolCalls(transcript)).toEqual([]);
  });

  it("leaves no pending calls when the provider fails after a flood", async () => {
    let generations = 0;
    const generate: GenerateFn = async () => {
      generations += 1;
      if (generations > 1) throw new Error("exceed_context_size_error");
      return {
        message: multiCallMessage(
          "fake_tool",
          Array.from({ length: 200 }, (_, index) => ({
            id: `c${index}`,
            args: { x: 1 },
          })),
        ),
        finishReason: "tool_calls",
      };
    };
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [fakeAdapter({})],
      transcript,
    }).runTurn("go");

    expect(result.stopReason).toBe("provider_error");
    expect(
      transcript.all().filter((e) => e.type === "tool_call_proposed"),
    ).toHaveLength(1);
    expect(
      transcript
        .all()
        .filter((event) => event.type === "context_accounting")
        .map((event) => event.generation),
    ).toEqual([1, 2]);
    expect(danglingToolCalls(transcript)).toEqual([]);
  });

  // The per-generation ceiling: deduplication does not cover a response that
  // asks for hundreds of DIFFERENT files, which inflates history and
  // transcript exactly as a flood of copies does.
  it("leaves a response below the per-generation ceiling untouched", async () => {
    let executions = 0;
    const adapter = fakeAdapter({});
    adapter.execute = async () => {
      executions += 1;
      return { observations: [], changedPaths: [] };
    };
    const { generate } = scriptedGenerate([
      multiCallMessage(
        "fake_tool",
        Array.from({ length: 3 }, (_, index) => ({
          id: `c${index}`,
          args: { path: `f${index}.ts` },
        })),
      ),
      { role: "assistant", content: "done" },
    ]);
    const transcript = new Transcript();
    await new TurnOrchestrator({
      generate,
      tools: [adapter],
      transcript,
      maxToolCallsPerGeneration: 4,
    }).runTurn("go");

    expect(executions).toBe(3);
    expect(
      transcript.all().some((e) => e.type === "tool_calls_truncated"),
    ).toBe(false);
  });

  it("leaves a response exactly at the ceiling untouched", async () => {
    let executions = 0;
    const adapter = fakeAdapter({});
    adapter.execute = async () => {
      executions += 1;
      return { observations: [], changedPaths: [] };
    };
    const { generate } = scriptedGenerate([
      multiCallMessage(
        "fake_tool",
        Array.from({ length: 4 }, (_, index) => ({
          id: `c${index}`,
          args: { path: `f${index}.ts` },
        })),
      ),
      { role: "assistant", content: "done" },
    ]);
    const transcript = new Transcript();
    await new TurnOrchestrator({
      generate,
      tools: [adapter],
      transcript,
      maxToolCallsPerGeneration: 4,
    }).runTurn("go");

    expect(executions).toBe(4);
    expect(
      transcript.all().some((e) => e.type === "tool_calls_truncated"),
    ).toBe(false);
  });

  it("runs only the first N unique calls and emits no events for the rest", async () => {
    const executed: string[] = [];
    const adapter = fakeAdapter({});
    adapter.execute = async (args) => {
      executed.push(String((args as { path: string }).path));
      return { observations: [], changedPaths: [] };
    };
    const { generate, calls } = scriptedGenerate([
      multiCallMessage(
        "fake_tool",
        Array.from({ length: 100 }, (_, index) => ({
          id: `c${index}`,
          args: { path: `f${index}.ts` },
        })),
      ),
      { role: "assistant", content: "done" },
    ]);
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [adapter],
      transcript,
      maxToolCallsPerGeneration: 5,
    }).runTurn("read the world");

    expect(result.stopReason).toBe("completed");
    // Le prime cinque, nell'ordine proposto.
    expect(executed).toEqual(["f0.ts", "f1.ts", "f2.ts", "f3.ts", "f4.ts"]);
    const events = transcript.all();
    expect(events.filter((e) => e.type === "tool_call_proposed")).toHaveLength(5);
    expect(events.filter((e) => e.type === "tool_call_finished")).toHaveLength(5);
    // No individual cancellation for the 95 that were discarded.
    expect(
      events.some(
        (e) => e.type === "tool_call_finished" && e.outcome.status === "cancelled",
      ),
    ).toBe(false);
    expect(events.filter((e) => e.type === "tool_calls_truncated")).toHaveLength(1);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "tool_calls_truncated",
        receivedUnique: 100,
        kept: 5,
        dropped: 95,
        limit: 5,
        tools: ["fake_tool"],
      }),
    );
    // The provider sees five tool_calls and five answers, not a hundred.
    const secondRequest = calls[1]!;
    expect(
      secondRequest.find((message) => message.role === "assistant")?.tool_calls,
    ).toHaveLength(5);
    expect(secondRequest.filter((message) => message.role === "tool")).toHaveLength(5);
    expect(danglingToolCalls(transcript)).toEqual([]);
  });

  it("deduplicates before applying the ceiling", async () => {
    const executed: string[] = [];
    const adapter = fakeAdapter({});
    adapter.execute = async (args) => {
      executed.push(JSON.stringify(args));
      return { observations: [], changedPaths: [] };
    };
    // Only three identities, but twelve calls: without deduplication first, a
    // ceiling of 2 would cut two copies of the same thing and lose b and c.
    const { generate } = scriptedGenerate([
      multiCallMessage("fake_tool", [
        { id: "c1", args: { path: "a.ts" } },
        { id: "c2", args: { path: "a.ts" } },
        { id: "c3", args: { path: "a.ts" } },
        { id: "c4", args: { path: "b.ts" } },
        { id: "c5", args: { path: "b.ts" } },
        { id: "c6", args: { path: "c.ts" } },
      ]),
      { role: "assistant", content: "done" },
    ]);
    const transcript = new Transcript();
    await new TurnOrchestrator({
      generate,
      tools: [adapter],
      transcript,
      maxToolCallsPerGeneration: 2,
    }).runTurn("go");

    expect(executed).toEqual(['{"path":"a.ts"}', '{"path":"b.ts"}']);
    const events = transcript.all();
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "tool_calls_deduplicated",
        received: 6,
        unique: 3,
        dropped: 3,
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "tool_calls_truncated",
        receivedUnique: 3,
        kept: 2,
        dropped: 1,
        limit: 2,
      }),
    );
  });

  it("a response of nothing but identical copies is not a truncation", async () => {
    const { generate } = scriptedGenerate([
      multiCallMessage(
        "search_text",
        Array.from({ length: 628 }, (_, index) => ({ id: `c${index}`, args: {} })),
      ),
      { role: "assistant", content: "done" },
    ]);
    const transcript = new Transcript();
    await new TurnOrchestrator({
      generate,
      tools: [fakeAdapter({ name: "search_text" })],
      transcript,
      maxToolCallsPerGeneration: 16,
    }).runTurn("go");

    const events = transcript.all();
    expect(events.filter((e) => e.type === "tool_call_proposed")).toHaveLength(1);
    expect(events).toContainEqual(
      expect.objectContaining({ type: "tool_calls_deduplicated", dropped: 627 }),
    );
    expect(events.some((e) => e.type === "tool_calls_truncated")).toBe(false);
  });

  it("applies the shared ceiling even when the host does not configure one", async () => {
    let executions = 0;
    const adapter = fakeAdapter({});
    adapter.execute = async () => {
      executions += 1;
      return { observations: [], changedPaths: [] };
    };
    const { generate } = scriptedGenerate([
      multiCallMessage(
        "fake_tool",
        Array.from({ length: 80 }, (_, index) => ({
          id: `c${index}`,
          args: { path: `f${index}.ts` },
        })),
      ),
      { role: "assistant", content: "done" },
    ]);
    const transcript = new Transcript();
    await new TurnOrchestrator({
      generate,
      tools: [adapter],
      transcript,
    }).runTurn("go");

    expect(executions).toBe(64);
    expect(transcript.all()).toContainEqual(
      expect.objectContaining({ type: "tool_calls_truncated", limit: 64, kept: 64 }),
    );
  });

  it("leaves no pending calls when the user stops a truncated response", async () => {
    const controller = new AbortController();
    const generate: GenerateFn = async () => {
      controller.abort();
      return {
        message: multiCallMessage(
          "fake_tool",
          Array.from({ length: 100 }, (_, index) => ({
            id: `c${index}`,
            args: { path: `f${index}.ts` },
          })),
        ),
        finishReason: "tool_calls",
      };
    };
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [fakeAdapter({})],
      transcript,
      maxToolCallsPerGeneration: 4,
    }).runTurn("go", undefined, controller.signal);

    expect(result.stopReason).toBe("cancelled");
    const finished = transcript
      .all()
      .filter((e) => e.type === "tool_call_finished");
    // Quattro annullate, non cento.
    expect(finished.map((e) => e.callId)).toEqual(["c0", "c1", "c2", "c3"]);
    expect(danglingToolCalls(transcript)).toEqual([]);
  });

  it("leaves no pending calls when the provider fails after a truncation", async () => {
    let generations = 0;
    const generate: GenerateFn = async () => {
      generations += 1;
      if (generations > 1) throw new Error("exceed_context_size_error");
      return {
        message: multiCallMessage(
          "fake_tool",
          Array.from({ length: 60 }, (_, index) => ({
            id: `c${index}`,
            args: { path: `f${index}.ts` },
          })),
        ),
        finishReason: "tool_calls",
      };
    };
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [fakeAdapter({})],
      transcript,
      maxToolCallsPerGeneration: 3,
    }).runTurn("go");

    expect(result.stopReason).toBe("provider_error");
    expect(
      transcript.all().filter((e) => e.type === "tool_call_proposed"),
    ).toHaveLength(3);
    expect(danglingToolCalls(transcript)).toEqual([]);
  });

  // The chosen semantics, written down: this is NOT a neutral transformation.
  // The model observed nothing between the two calls, and the host decides to
  // execute only one. With a mutating tool the difference is real, and it is
  // exactly the trade-off the protocol documents.
  it("runs a mutation emitted twice in the same response only once", async () => {
    let appends = 0;
    const adapter: ToolAdapter = {
      spec: {
        name: "append_line",
        description: "append a line",
        parameters: { type: "object", properties: {} },
        readonly: false,
      },
      async execute() {
        appends += 1;
        return {
          observations: [],
          changedPaths: [
            { path: "log.txt", expectedKind: "file", operation: "update" },
          ],
        };
      },
      async verify() {
        return { status: "success", details: "line appended" };
      },
    };
    const { generate } = scriptedGenerate([
      multiCallMessage("append_line", [
        { id: "c1", args: { line: "same" } },
        { id: "c2", args: { line: "same" } },
      ]),
      { role: "assistant", content: "done" },
      { role: "assistant", content: "reviewed" },
    ]);
    const transcript = new Transcript();
    await new TurnOrchestrator({
      generate,
      tools: [adapter],
      transcript,
      policy: () => ({ ruling: "allowed", reason: "test" }),
    }).runTurn("append the line twice");

    // A single line, not two: the second copy was not executed.
    expect(appends).toBe(1);
    expect(
      transcript.all().filter((e) => e.type === "tool_call_finished"),
    ).toHaveLength(1);
    expect(transcript.all()).toContainEqual(
      expect.objectContaining({
        type: "tool_calls_deduplicated",
        received: 2,
        unique: 1,
        dropped: 1,
        tools: ["append_line"],
      }),
    );
  });

  it("stops with reason cancelled when the signal aborts before tool execution", async () => {
    const controller = new AbortController();
    let executions = 0;
    const adapter = fakeAdapter({});
    const originalExecute = adapter.execute;
    adapter.execute = async (args) => {
      executions += 1;
      return originalExecute(args);
    };
    // Abort while the first generation is in flight: the returned tool call
    // must be closed with a cancelled outcome instead of being executed.
    const generate: GenerateFn = async () => {
      controller.abort();
      return {
        message: toolCallMessage("fake_tool", { x: 1 }),
        finishReason: "tool_calls",
      };
    };
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [adapter],
      transcript,
    }).runTurn("go", undefined, controller.signal);

    expect(result.stopReason).toBe("cancelled");
    expect(executions).toBe(0);
    expect(transcript.all()).toContainEqual(
      expect.objectContaining({
        type: "tool_call_finished",
        callId: "c1",
        outcome: expect.objectContaining({
          status: "cancelled",
          error: expect.objectContaining({ code: "TURN_STOPPED" }),
        }),
      }),
    );
  });

  it("reports cancelled, not provider_error, when generation throws after abort", async () => {
    const controller = new AbortController();
    const generate: GenerateFn = async (_messages, _tools, signal) => {
      controller.abort();
      throw new DOMException(
        `aborted: ${String(signal?.aborted)}`,
        "AbortError",
      );
    };
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [],
      transcript,
    }).runTurn("go", undefined, controller.signal);

    expect(result.stopReason).toBe("cancelled");
    expect(
      transcript.all().filter((event) => event.type === "context_accounting"),
    ).toHaveLength(1);
    const last = transcript.all().at(-1);
    expect(last).toMatchObject({ type: "turn_stopped", reason: "cancelled" });
  });

  /** Shaped like a real, recorded Gemma collapse. */
  const repetitionHit = () => ({
    kind: "verbatim" as const,
    period: 1151,
    repeats: 3,
    span: 3453,
    sample: "public ResponseEntity<Void> deleteInventoryRecord(Integer id) {",
    tail: "public ResponseEntity<Void> deleteInventoryRecord(Integer id) {\n".repeat(3),
  });

  // Repetition collapse was the dominant failure of one benchmark campaign and
  // it aborts a generation that wrote nothing, so one retry is cheap.
  it("retries one degenerate generation and asks for a smaller step", async () => {
    let calls = 0;
    const generate: GenerateFn = async (messages) => {
      calls += 1;
      if (calls === 1) {
        throw new DegenerateOutputError(repetitionHit());
      }
      expect(messages.at(-1)?.content).toContain("materially smaller step");
      return {
        message: { role: "assistant", content: "recovered" },
        finishReason: "stop",
      };
    };
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [],
      transcript,
      maxDegenerateOutputRetries: 1,
    }).runTurn("rewrite the delegate");

    expect(result.stopReason).toBe("completed");
    expect(calls).toBe(2);
    expect(transcript.all()).toContainEqual(
      expect.objectContaining({
        type: "turn_continuation",
        reason: "degenerate_output",
        attempt: 1,
      }),
    );
  });

  it("stops the turn when the retry degenerates again", async () => {
    let calls = 0;
    const generate: GenerateFn = async () => {
      calls += 1;
      throw new DegenerateOutputError(repetitionHit());
    };
    const result = await new TurnOrchestrator({
      generate,
      tools: [],
      transcript: new Transcript(),
      maxDegenerateOutputRetries: 1,
    }).runTurn("rewrite the delegate");

    expect(result.stopReason).toBe("degenerate_output");
    expect(calls).toBe(2);
  });

  // Seen in a benchmark task (a bash access-log job): a collapse at generation 3
  // was recovered, twenty-two generations of real work followed, and a second
  // collapse at generation 25 ended the task because the one retry had been
  // spent for the whole turn.
  it("restores the allowance once a generation completes", async () => {
    let calls = 0;
    const generate: GenerateFn = async () => {
      calls += 1;
      if (calls === 1 || calls === 3) {
        throw new DegenerateOutputError(repetitionHit());
      }
      if (calls === 2) {
        return { message: toolCallMessage("fake_tool", {}), finishReason: "tool_calls" };
      }
      return {
        message: { role: "assistant", content: "done" },
        finishReason: "stop",
      };
    };
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [fakeAdapter({ readonly: true })],
      transcript,
      maxDegenerateOutputRetries: 1,
    }).runTurn("go");

    expect(result.stopReason).toBe("completed");
    expect(calls).toBe(4);
    const hits = transcript
      .all()
      .filter((event) => event.type === "degeneration_detected");
    expect(hits).toHaveLength(2);
    expect(hits.every((hit) => hit.type === "degeneration_detected" && hit.recovered)).toBe(true);
  });

  it("keeps ending the turn on the first collapse by default", async () => {
    let calls = 0;
    const generate: GenerateFn = async () => {
      calls += 1;
      throw new DegenerateOutputError(repetitionHit());
    };
    const result = await new TurnOrchestrator({
      generate,
      tools: [],
      transcript: new Transcript(),
    }).runTurn("rewrite the delegate");

    expect(result.stopReason).toBe("degenerate_output");
    expect(calls).toBe(1);
  });

  it("retries one provider-rejected malformed tool call with bounded guidance", async () => {
    let calls = 0;
    const generate: GenerateFn = async (messages) => {
      calls += 1;
      if (calls === 1) {
        throw Object.assign(new Error("tool arguments were truncated"), {
          code: "PROVIDER_MALFORMED_TOOL_CALL",
        });
      }
        // Task-neutral: the message must not name a tool,
        // because the broken call may be a read on a read-only task — seen
        // exactly like that in the field.
        expect(messages.at(-1)?.content).toContain("corrected arguments");
        expect(messages.at(-1)?.content).not.toContain("edit_file");
      return {
        message: { role: "assistant", content: "recovered" },
        finishReason: "stop",
      };
    };
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [],
      transcript,
      maxMalformedToolCallRetries: 1,
    }).runTurn("make a broad edit");

    expect(result.stopReason).toBe("completed");
    expect(calls).toBe(2);
    expect(transcript.all()).toContainEqual(
      expect.objectContaining({
        type: "turn_continuation",
        reason: "malformed_tool_call",
        attempt: 1,
      }),
    );
  });

  it("sanitizes malformed tool arguments before retrying provider history", async () => {
    let calls = 0;
    const generate: GenerateFn = async (messages) => {
      calls += 1;
      if (calls === 1) {
        return {
          message: {
            role: "assistant",
            content: "starting",
            tool_calls: [
              {
                id: "bad-patch",
                type: "function",
                function: {
                  name: "edit_file",
                  arguments: '{"patch":"*** Begin Patch\\nunterminated',
                },
              },
            ],
          },
          finishReason: "length",
          metrics: { promptTokens: 77_649, completionTokens: 8_192 },
        };
      }

      const malformedAssistant = messages.find(
        (message) => message.role === "assistant" && message.tool_calls?.length,
      );
      expect(malformedAssistant?.tool_calls?.[0]?.function.arguments).toBe("{}");
      expect(
        messages.some(
          (message) =>
            message.role === "tool" &&
            typeof message.content === "string" &&
            message.content.includes("INVALID_ARGS"),
        ),
      ).toBe(true);
      // The advice survives only in the form valid for ANY call: "keep it
      // small enough to emit in full".
      expect(messages.at(-1)?.content).toContain("small enough to emit completely");
      return {
        message: { role: "assistant", content: "recovered" },
        finishReason: "stop",
      };
    };
    const adapter = fakeAdapter({ name: "edit_file", readonly: false });
    const execute = vi.spyOn(adapter, "execute");
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [adapter],
      transcript,
      maxMalformedToolCallRetries: 1,
    }).runTurn("make a broad edit");

    expect(result.stopReason).toBe("completed");
    expect(calls).toBe(2);
    expect(execute).not.toHaveBeenCalled();
    expect(transcript.all()).toContainEqual(
      expect.objectContaining({
        type: "turn_continuation",
        reason: "malformed_tool_call",
        attempt: 1,
      }),
    );
  });

  it("does not record an answer cut at the output token limit as completed", async () => {
    const generate: GenerateFn = async () => ({
      message: { role: "assistant", content: "## Analysis\n\nAnd the ceiling of 64 MiB total" },
      finishReason: "length",
    });
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [],
      transcript,
    }).runTurn("analyze the project");

    expect(result.stopReason).toBe("output_truncated");
    expect(result.detail).toContain("automatic output token");
    // The partial answer is still the user's to read; only the verdict changes.
    expect(result.finalText).toContain("64 MiB");
    expect(transcript.all().at(-1)).toMatchObject({
      type: "turn_stopped",
      reason: "output_truncated",
    });
  });

  describe("provider retries", () => {
    const networkError = () =>
      Object.assign(new Error("connection to the provider failed: terminated"), {
        name: "ProviderError",
        code: "PROVIDER_NETWORK",
      });

    it("sends the identical request again after a transient failure", async () => {
      const seen: ChatMessage[][] = [];
      const generate: GenerateFn = async (messages) => {
        seen.push([...messages]);
        if (seen.length === 1) throw networkError();
        return { message: { role: "assistant", content: "done" }, finishReason: "stop" };
      };
      const transcript = new Transcript();
      const result = await new TurnOrchestrator({
        generate,
        tools: [],
        transcript,
        maxProviderRetries: 1,
        providerRetryBaseDelayMs: 0,
      }).runTurn("go");

      expect(result.stopReason).toBe("completed");
      // Nothing was added to the conversation between the two requests.
      expect(seen[1]).toEqual(seen[0]);
      expect(transcript.all()).toContainEqual(
        expect.objectContaining({
          type: "provider_retry",
          attempt: 1,
          maxAttempts: 1,
          code: "PROVIDER_NETWORK",
        }),
      );
      expect(transcript.all().some((event) => event.type === "turn_continuation")).toBe(
        false,
      );
    });

    it("retries rate limiting and unavailable gateways by status", async () => {
      let calls = 0;
      const generate: GenerateFn = async () => {
        calls += 1;
        if (calls === 1) {
          throw Object.assign(new Error("POST /chat/completions failed: 503"), {
            code: "PROVIDER_ERROR",
            status: 503,
          });
        }
        return { message: { role: "assistant", content: "done" }, finishReason: "stop" };
      };
      const result = await new TurnOrchestrator({
        generate,
        tools: [],
        transcript: new Transcript(),
        maxProviderRetries: 1,
        providerRetryBaseDelayMs: 0,
      }).runTurn("go");
      expect(result.stopReason).toBe("completed");
      expect(calls).toBe(2);
    });

    it("stops as provider_error once the allowance is spent", async () => {
      let calls = 0;
      const generate: GenerateFn = async () => {
        calls += 1;
        throw networkError();
      };
      const result = await new TurnOrchestrator({
        generate,
        tools: [],
        transcript: new Transcript(),
        maxProviderRetries: 2,
        providerRetryBaseDelayMs: 0,
      }).runTurn("go");
      expect(result.stopReason).toBe("provider_error");
      expect(calls).toBe(3);
    });

    it("never retries an answer that will be the same next time", async () => {
      let calls = 0;
      const generate: GenerateFn = async () => {
        calls += 1;
        throw Object.assign(new Error("POST /chat/completions failed: 401"), {
          code: "PROVIDER_ERROR",
          status: 401,
        });
      };
      const result = await new TurnOrchestrator({
        generate,
        tools: [],
        transcript: new Transcript(),
        maxProviderRetries: 3,
        providerRetryBaseDelayMs: 0,
      }).runTurn("go");
      expect(result.stopReason).toBe("provider_error");
      expect(calls).toBe(1);
    });

    it("answers a Stop during the back-off with cancelled, not another request", async () => {
      const controller = new AbortController();
      let calls = 0;
      const generate: GenerateFn = async () => {
        calls += 1;
        setTimeout(() => controller.abort(), 10);
        throw networkError();
      };
      const result = await new TurnOrchestrator({
        generate,
        tools: [],
        transcript: new Transcript(),
        maxProviderRetries: 1,
        providerRetryBaseDelayMs: 60_000,
      }).runTurn("go", undefined, controller.signal);
      expect(result.stopReason).toBe("cancelled");
      expect(calls).toBe(1);
    });
  });

  it("reports degenerate_output when the host aborts a looping generation", async () => {
    const generate: GenerateFn = async () => {
      throw new DegenerateOutputError({
        period: 250,
        repeats: 12,
        span: 3000,
        sample: "Wait, I'll also check `SalReportDTO.java`. ",
        tail: "Wait, I'll also check `SalReportDTO.java`. ".repeat(12),
      });
    };
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [],
      transcript,
    }).runTurn("go");

    expect(result.stopReason).toBe("degenerate_output");
    expect(result.detail).toContain("repeated 12 times");
    const last = transcript.all().at(-1);
    expect(last).toMatchObject({
      type: "turn_stopped",
      reason: "degenerate_output",
    });
  });

  // The thresholds this detector runs on cannot be calibrated from a verdict:
  // every archived hit says what the detector concluded and none says what it
  // saw. The evidence event is what makes a threshold sweep possible at all.
  it("records the inspected window of a hit that ends the turn", async () => {
    const generate: GenerateFn = async () => {
      throw new DegenerateOutputError({
        kind: "verbatim",
        channel: "reasoning",
        period: 250,
        repeats: 12,
        span: 3000,
        sample: "Wait, I'll also check `SalReportDTO.java`. ",
        tail: "Wait, I'll also check `SalReportDTO.java`. ".repeat(12),
      });
    };
    const transcript = new Transcript();
    await new TurnOrchestrator({ generate, tools: [], transcript }).runTurn("go");

    expect(transcript.all()).toContainEqual(
      expect.objectContaining({
        type: "degeneration_detected",
        kind: "verbatim",
        channel: "reasoning",
        repeats: 12,
        recovered: false,
        tail: "Wait, I'll also check `SalReportDTO.java`. ".repeat(12),
      }),
    );
  });

  // A hit the turn recovers from never reaches turn_stopped, and those are
  // precisely the false positives worth studying: the generation was aborted
  // and the turn went on to succeed anyway.
  it("records a hit that the turn then recovers from", async () => {
    let calls = 0;
    const generate: GenerateFn = async () => {
      calls += 1;
      if (calls === 1) throw new DegenerateOutputError(repetitionHit());
      return {
        message: { role: "assistant", content: "recovered" },
        finishReason: "stop",
      };
    };
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [],
      transcript,
      maxDegenerateOutputRetries: 1,
    }).runTurn("go");

    expect(result.stopReason).toBe("completed");
    const evidence = transcript
      .all()
      .filter((event) => event.type === "degeneration_detected");
    expect(evidence).toHaveLength(1);
    expect(evidence[0]).toMatchObject({ recovered: true, kind: "verbatim" });
    // Order matters for anyone reading the archive: the hit is why the
    // continuation was injected, so it must precede it.
    const types = transcript.all().map((event) => event.type);
    expect(types.indexOf("degeneration_detected")).toBeLessThan(
      types.indexOf("turn_continuation"),
    );
  });

  it("cancels mutating calls when no confirmation hook is provided", async () => {
    const { generate } = scriptedGenerate([
      toolCallMessage("fake_tool", {}),
      { role: "assistant", content: "ok, I stopped" },
    ]);
    const transcript = new Transcript();
    const orchestrator = new TurnOrchestrator({
      generate,
      tools: [fakeAdapter({ readonly: false })],
      transcript,
      budget: { stopAfterRepeatedFailure: 10 },
    });

    await orchestrator.runTurn("go");
    const finished = transcript
      .all()
      .find((e) => e.type === "tool_call_finished");
    if (finished?.type === "tool_call_finished") {
      expect(finished.outcome.status).toBe("cancelled");
      if (finished.outcome.status === "cancelled") {
        expect(finished.outcome.error.code).toBe("POLICY_DENIED");
      }
    } else {
      throw new Error("missing tool_call_finished event");
    }
  });

  it("injects new LSP errors before the model's next generation", async () => {
    const snapshots: DiagnosticSnapshot[] = [
      { state: "available", diagnostics: [] },
      {
        state: "available",
        diagnostics: [
          {
            message: "Type 'string' is not assignable to type 'number'",
            range: {
              start: { line: 4, character: 2 },
              end: { line: 4, character: 8 },
            },
            source: "ts",
            code: 2322,
          },
        ],
      },
    ];
    const reader = vi.fn(async () => snapshots.shift()!);
    const selfCorrection = new LspSelfCorrection(reader, {
      enabled: true,
      settleMs: 0,
      maxAttempts: 2,
      maxDiagnostics: 20,
    });
    const { generate, calls } = scriptedGenerate([
      toolCallMessage("edit_file", TEST_EDIT),
      { role: "assistant", content: "corrected" },
    ]);
    const transcript = new Transcript();

    await new TurnOrchestrator({
      generate,
      tools: [mutatingPatchAdapter()],
      transcript,
      policy: () => ({ ruling: "allowed", reason: "test" }),
      selfCorrection,
    }).runTurn("change it");

    const feedback = calls[1]!.at(-1);
    expect(feedback).toMatchObject({ role: "user" });
    expect(feedback?.content).toContain("<host-lsp-error>");
    expect(feedback?.content).toContain("src/a.ts:5:3");
    expect(transcript.all()).toContainEqual(
      expect.objectContaining({
        type: "change_diagnostics",
        callId: "c1",
        status: "errors",
        attempt: 1,
      }),
    );
  });

  it("records a clean semantic check without adding a provider message", async () => {
    const reader = vi.fn(async () => ({ state: "available" as const, diagnostics: [] }));
    const { generate, calls } = scriptedGenerate([
      toolCallMessage("edit_file", TEST_EDIT),
      { role: "assistant", content: "done" },
    ]);
    const transcript = new Transcript();
    await new TurnOrchestrator({
      generate,
      tools: [mutatingPatchAdapter()],
      transcript,
      policy: () => ({ ruling: "allowed", reason: "test" }),
      selfCorrection: new LspSelfCorrection(reader, {
        enabled: true,
        settleMs: 0,
        maxAttempts: 2,
        maxDiagnostics: 20,
      }),
    }).runTurn("change it");

    expect(calls[1]!.at(-1)).toMatchObject({ role: "tool" });
    expect(transcript.all()).toContainEqual(
      expect.objectContaining({ type: "change_diagnostics", status: "clean" }),
    );
  });

  it("keeps a verified mutation successful when diagnostics are unavailable", async () => {
    const reader = vi.fn(async () => ({
      state: "unavailable" as const,
      diagnostics: [],
      detail: "server offline",
    }));
    const { generate } = scriptedGenerate([
      toolCallMessage("edit_file", TEST_EDIT),
      { role: "assistant", content: "done" },
    ]);
    const transcript = new Transcript();
    await new TurnOrchestrator({
      generate,
      tools: [mutatingPatchAdapter()],
      transcript,
      policy: () => ({ ruling: "allowed", reason: "test" }),
      selfCorrection: new LspSelfCorrection(reader, {
        enabled: true,
        settleMs: 0,
        maxAttempts: 2,
        maxDiagnostics: 20,
      }),
    }).runTurn("change it");

    expect(transcript.all()).toContainEqual(
      expect.objectContaining({
        type: "tool_call_finished",
        outcome: expect.objectContaining({ status: "succeeded" }),
      }),
    );
    expect(transcript.all()).toContainEqual(
      expect.objectContaining({ type: "change_diagnostics", status: "unavailable" }),
    );
  });

  it("does not post-check an edit that review undoes", async () => {
    const reader = vi.fn(async () => ({ state: "available" as const, diagnostics: [] }));
    const { generate } = scriptedGenerate([
      toolCallMessage("edit_file", TEST_EDIT),
      { role: "assistant", content: "undone" },
    ]);
    const transcript = new Transcript();
    await new TurnOrchestrator({
      generate,
      tools: [mutatingPatchAdapter()],
      transcript,
      policy: () => ({ ruling: "allowed", reason: "test" }),
      reviewOutcome: async (_request, _spec, outcome) => ({
        status: "cancelled",
        observations: outcome.observations,
        changedPaths: [],
        error: { code: "USER_UNDONE", message: "undone" },
      }),
      selfCorrection: new LspSelfCorrection(reader, {
        enabled: true,
        settleMs: 0,
        maxAttempts: 2,
        maxDiagnostics: 20,
      }),
    }).runTurn("change it");

    // Baseline is captured before execution, but no post-write provider read
    // or misleading LSP event happens after the final reviewed outcome says
    // no change was kept.
    expect(reader).toHaveBeenCalledTimes(1);
    expect(transcript.all()).not.toContainEqual(
      expect.objectContaining({ type: "change_diagnostics" }),
    );
  });

  it("exposes update_plan as a host tool and re-anchors its verified snapshot", async () => {
    const generated: Array<{ messages: ChatMessage[]; tools: string[] }> = [];
    const script: ChatMessage[] = [
      toolCallMessage("update_plan", {
        items: [
          { id: "inspect", title: "Inspect code", status: "done" },
          { id: "verify", title: "Run tests", status: "in_progress" },
        ],
        explanation: "Inspection completed",
      }),
      { role: "assistant", content: "continuing with the current plan" },
    ];
    const generate: GenerateFn = async (messages, tools) => {
      generated.push({
        messages: [...messages],
        tools: tools.map((tool) => tool.function.name),
      });
      return {
        message: script.shift()!,
        finishReason: script.length === 1 ? "tool_calls" : "stop",
      };
    };
    const transcript = new Transcript();
    await new TurnOrchestrator({ generate, tools: [], transcript }).runTurn("work");

    expect(generated[0]!.tools).toContain("update_plan");
    expect(generated[1]!.messages.at(-1)?.content).toContain("Host plan revision 1");
    expect(generated[1]!.messages.at(-1)?.content).toContain(
      "[in_progress] verify: Run tests",
    );
    expect(transcript.all()).toContainEqual(
      expect.objectContaining({
        type: "plan_updated",
        revision: 1,
        items: expect.arrayContaining([
          expect.objectContaining({ id: "inspect", status: "done" }),
        ]),
      }),
    );
    expect(transcript.all()).toContainEqual(
      expect.objectContaining({
        type: "tool_call_finished",
        outcome: expect.objectContaining({ status: "succeeded" }),
      }),
    );
  });

  it("reports an unchanged plan as no progress and lets the model verify instead", async () => {
    const activePlan = {
      items: [
        { id: "inspect", title: "Inspect existing UI", status: "done" },
        { id: "verify", title: "Verify existing behavior", status: "in_progress" },
      ],
    };
    const { generate, calls } = scriptedGenerate([
      toolCallMessage("update_plan", activePlan, "plan-1"),
      toolCallMessage("update_plan", activePlan, "plan-2"),
      toolCallMessage("fake_tool", {}, "verify-1"),
      toolCallMessage(
        "update_plan",
        {
          items: activePlan.items.map((item) => ({ ...item, status: "done" })),
          explanation: "Existing implementation verified",
        },
        "plan-3",
      ),
      { role: "assistant", content: "The existing implementation is verified." },
    ]);
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [fakeAdapter({})],
      transcript,
    }).runTurn("Add a feature that may already exist");

    expect(result.stopReason).toBe("completed");
    expect(
      calls[2]!.find(
        (message) =>
          message.role === "tool" &&
          typeof message.content === "string" &&
          message.content.includes("PLAN_UNCHANGED"),
      ),
    ).toBeDefined();
    expect(
      transcript.all().filter((event) => event.type === "plan_updated"),
    ).toHaveLength(2);
  });

  it("restores an initial plan into the first provider request", async () => {
    const { generate, calls } = scriptedGenerate([
      { role: "assistant", content: "resumed" },
    ]);
    await new TurnOrchestrator({
      generate,
      tools: [],
      transcript: new Transcript(),
      initialPlan: {
        revision: 7,
        items: [{ id: "finish", title: "Finish the migration", status: "pending" }],
      },
    }).runTurn("continue");
    expect(calls[0]!.at(-1)?.content).toContain("Host plan revision 7");
    expect(calls[0]!.at(-1)?.content).toContain("finish: Finish the migration");
  });

  it("restores an empty plan reminder when a session resumes", async () => {
    const initialHistory: ChatMessage[] = [
      { role: "user", content: "previous request" },
      { role: "assistant", content: "previous answer" },
    ];
    const { generate, calls } = scriptedGenerate([
      { role: "assistant", content: "resumed" },
    ]);
    await new TurnOrchestrator({
      generate,
      tools: [],
      transcript: new Transcript(),
      initialHistory,
      initialPlan: { revision: 7, items: [] },
    }).runTurn("continue");

    expect(calls).toHaveLength(1);
    expect(calls[0]?.slice(0, -1)).toEqual([
      ...initialHistory,
      { role: "user", content: "continue" },
    ]);
    expect(calls[0]?.at(-1)?.content).toContain(
      "Host plan revision 7 is empty; previous plan reminders no longer apply.",
    );
  });

  // The spend warning measures THE TURN. Surviving it turns into a lie: the
  // new turn starts from zero and the model reads that it already spent 160k.
  it("does not drag the spend warning into the next turn", async () => {
    const calls: ChatMessage[][] = [];
    const generate: GenerateFn = async (messages): Promise<GenerateResult> => {
      calls.push([...messages]);
      return {
        message: { role: "assistant", content: "done" },
        finishReason: "stop",
        metrics: { promptTokens: 160_000, completionTokens: 10 },
      };
    };
    const orchestrator = new TurnOrchestrator({
      generate,
      tools: [],
      transcript: new Transcript(),
    });

    await orchestrator.runTurn("primo turno, costoso");
    // The first turn crossed the warning threshold: the note starts here.
    expect(calls).toHaveLength(1);

    await orchestrator.runTurn("secondo turno, appena cominciato");
    expect(calls).toHaveLength(2);
    expect(calls[1]!.at(-1)?.content ?? "").not.toContain("already cost");
  });

  it("reserves update_plan so an adapter cannot spoof host plan state", () => {
    expect(
      () =>
        new TurnOrchestrator({
          generate: async () => ({
            message: { role: "assistant", content: "never" },
            finishReason: "stop",
          }),
          tools: [fakeAdapter({ name: "update_plan" })],
          transcript: new Transcript(),
        }),
    ).toThrow(/update_plan is reserved/);
  });
});
