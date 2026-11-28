import type {
  ChatMessage,
  RawExecution,
  ToolAdapter,
  ToolOutcome,
  Verification,
} from "@localharness/protocol";
import { CANCELLED_CODE } from "@localharness/protocol";
import { describe, expect, it, vi } from "vitest";
import { LoopBudget } from "../src/budget.js";
import { Transcript } from "../src/transcript.js";
import { ToolCallPipeline } from "../src/turn/toolCallPipeline.js";

interface AdapterControl {
  adapter: ToolAdapter;
  execute: ReturnType<typeof vi.fn>;
  verify: ReturnType<typeof vi.fn>;
}

function controlledAdapter(options: {
  name?: string;
  readonly?: boolean;
  category?: ToolAdapter["spec"]["category"];
  raw?: RawExecution;
  verification?: Verification;
} = {}): AdapterControl {
  const execute = vi.fn(async () =>
    options.raw ?? { observations: [], changedPaths: [] },
  );
  const verify = vi.fn(async () =>
    options.verification ?? { status: "success", details: "verified" },
  );
  return {
    execute,
    verify,
    adapter: {
      spec: {
        name: options.name ?? "fake_tool",
        description: "test tool",
        parameters: { type: "object", properties: {} },
        readonly: options.readonly ?? true,
        ...(options.category ? { category: options.category } : {}),
      },
      execute,
      verify,
    },
  };
}

function pipelineFor(
  adapters: readonly ToolAdapter[],
  hooks: ConstructorParameters<typeof ToolCallPipeline>[0] = {
    transcript: new Transcript(),
  },
): {
  pipeline: ToolCallPipeline;
  transcript: Transcript;
  history: ChatMessage[];
} {
  const transcript = hooks.transcript;
  const history: ChatMessage[] = [];
  const budget = new LoopBudget();
  budget.reset();
  return {
    pipeline: new ToolCallPipeline(
      hooks,
      budget,
      new Map(adapters.map((adapter) => [adapter.spec.name, adapter])),
      history,
    ),
    transcript,
    history,
  };
}

function finishedOutcome(transcript: Transcript): ToolOutcome {
  const event = transcript
    .all()
    .find((candidate) => candidate.type === "tool_call_finished");
  if (event?.type !== "tool_call_finished") {
    throw new Error("missing tool_call_finished event");
  }
  return event.outcome;
}

describe("ToolCallPipeline", () => {
  it("rejects non-object JSON before policy or execution", async () => {
    const controlled = controlledAdapter();
    const { pipeline, transcript, history } = pipelineFor([controlled.adapter]);

    await pipeline.handle("c1", "fake_tool", "[1,2]");

    expect(controlled.execute).not.toHaveBeenCalled();
    expect(finishedOutcome(transcript)).toMatchObject({
      status: "failed",
      error: { code: "INVALID_ARGS" },
    });
    expect(history.at(-1)).toMatchObject({ role: "tool", tool_call_id: "c1" });
  });

  it("normalizes arguments before they become transcript truth", async () => {
    const controlled = controlledAdapter();
    const transcript = new Transcript();
    const { pipeline } = pipelineFor([controlled.adapter], {
      transcript,
      normalizeArguments: async (_name, args) => ({ ...args, normalized: true }),
    });

    await pipeline.handle("c1", "fake_tool", '{"raw":true}');

    expect(controlled.execute).toHaveBeenCalledWith(
      { raw: true, normalized: true },
      { signal: undefined },
    );
    expect(transcript.all()[0]).toMatchObject({
      type: "tool_call_proposed",
      request: { arguments: { raw: true, normalized: true } },
    });
  });

  it("does not execute when reversible preparation fails", async () => {
    const controlled = controlledAdapter();
    const transcript = new Transcript();
    const { pipeline } = pipelineFor([controlled.adapter], {
      transcript,
      beforeExecute: async () => {
        throw new Error("snapshot unavailable");
      },
    });

    await pipeline.handle("c1", "fake_tool", "{}");

    expect(controlled.execute).not.toHaveBeenCalled();
    expect(finishedOutcome(transcript)).toMatchObject({
      status: "failed",
      error: { code: "PREPARE_FAILED" },
    });
  });

  // This repetition used to end the turn on the spot. Now the
  // call is answered with what the first attempt was told, and does not run.
  it("answers an identical retry of a failed call with the original error", async () => {
    const controlled = controlledAdapter({
      name: "edit_file",
      readonly: false,
      raw: {
        observations: [],
        changedPaths: [],
        error: { code: "INVALID_CONTEXT", message: "failed to find expected lines in a.ts" },
      },
    });
    const transcript = new Transcript();
    const { pipeline, history } = pipelineFor([controlled.adapter], {
      transcript,
      policy: () => ({ ruling: "allowed", reason: "test fixture" }),
    });

    const first = await pipeline.handle("c1", "edit_file", '{"patch":"same"}');
    const second = await pipeline.handle("c2", "edit_file", '{"patch":"same"}');

    expect(first.stop).toBeNull();
    expect(second.stop).toBeNull();
    expect(controlled.execute).toHaveBeenCalledTimes(1);
    expect(second.outcome).toMatchObject({
      status: "failed",
      error: { code: "REPEATED_FAILED_CALL" },
    });
    const told = history.at(-1);
    expect(told).toMatchObject({ role: "tool", tool_call_id: "c2" });
    expect(told?.content).toContain("not executed");
    expect(told?.content).toContain("INVALID_CONTEXT: failed to find expected lines in a.ts");
    // Every proposal has its outcome: nothing is left open in the transcript.
    const finished = transcript.all().filter((event) => event.type === "tool_call_finished");
    expect(finished).toHaveLength(2);

    // A different call is an ordinary call again.
    await pipeline.handle("c3", "edit_file", '{"patch":"changed"}');
    expect(controlled.execute).toHaveBeenCalledTimes(2);
  });

  // The refusal above says "it would fail the same way". Of a command the host
  // cannot say that: the build killed at its timeout passes on the second run.
  it("runs a failed command again when it is repeated, and tells no one otherwise", async () => {
    const command = controlledAdapter({
      name: "run_command",
      readonly: false,
      category: "terminal",
      raw: {
        observations: [],
        changedPaths: [],
        error: { code: "TIMEOUT", message: "command did not finish within 120000ms" },
      },
    });
    const { pipeline } = pipelineFor([command.adapter], {
      transcript: new Transcript(),
      policy: () => ({ ruling: "allowed", reason: "test fixture" }),
    });

    await pipeline.handle("c1", "run_command", '{"command":"npm run build"}');
    const second = await pipeline.handle("c2", "run_command", '{"command":"npm run build"}');

    expect(command.execute).toHaveBeenCalledTimes(2);
    expect(second.outcome).toMatchObject({ status: "failed", error: { code: "TIMEOUT" } });
  });

  it("gives a failed patch another run once a command has been executed", async () => {
    const patch = controlledAdapter({
      name: "edit_file",
      readonly: false,
      raw: {
        observations: [],
        changedPaths: [],
        error: { code: "INVALID_CONTEXT", message: "failed to find expected lines in a.ts" },
      },
    });
    const command = controlledAdapter({ name: "run_command", readonly: false, category: "terminal" });
    const { pipeline } = pipelineFor([patch.adapter, command.adapter], {
      transcript: new Transcript(),
      policy: () => ({ ruling: "allowed", reason: "test fixture" }),
    });

    await pipeline.handle("c1", "edit_file", '{"patch":"same"}');
    // Reports no changed path — a formatter writing where the footprint does
    // not look, an install — and may still have changed what the patch reads.
    await pipeline.handle("c2", "run_command", '{"command":"npx prettier --write ."}');
    const again = await pipeline.handle("c3", "edit_file", '{"patch":"same"}');

    expect(patch.execute).toHaveBeenCalledTimes(2);
    expect(again.outcome).toMatchObject({ error: { code: "INVALID_CONTEXT" } });
  });

  it("lets verification override a mechanically successful execution", async () => {
    const controlled = controlledAdapter({
      verification: { status: "failure", details: "hash mismatch" },
    });
    const { pipeline, transcript } = pipelineFor([controlled.adapter]);

    await pipeline.handle("c1", "fake_tool", "{}");

    expect(finishedOutcome(transcript)).toMatchObject({
      status: "failed",
      error: { code: "VERIFY_FAILED", message: "hash mismatch" },
    });
  });

  it("treats a missing confirmation hook as denial for mutations", async () => {
    const controlled = controlledAdapter({ readonly: false });
    const { pipeline, transcript } = pipelineFor([controlled.adapter]);

    await pipeline.handle("c1", "fake_tool", "{}");

    expect(controlled.execute).not.toHaveBeenCalled();
    expect(finishedOutcome(transcript)).toMatchObject({
      status: "cancelled",
      error: { code: "POLICY_DENIED" },
    });
  });

  it("preserves cancellation as cancellation rather than tool failure", async () => {
    const controlled = controlledAdapter({
      raw: {
        observations: [],
        changedPaths: [],
        error: { code: CANCELLED_CODE, message: "stopped" },
      },
    });
    const { pipeline, transcript } = pipelineFor([controlled.adapter]);

    await pipeline.handle("c1", "fake_tool", "{}");

    expect(controlled.verify).not.toHaveBeenCalled();
    expect(finishedOutcome(transcript)).toMatchObject({
      status: "cancelled",
      error: { code: CANCELLED_CODE },
    });
  });

  it("settles cost pressure with readonly evidence but cancels mutations", async () => {
    const read = controlledAdapter({ name: "read", readonly: true });
    const write = controlledAdapter({ name: "write", readonly: false });
    const { pipeline, transcript } = pipelineFor([read.adapter, write.adapter]);

    await pipeline.settleUnderPressure(
      [
        {
          id: "r1",
          type: "function",
          function: { name: "read", arguments: "{}" },
        },
        {
          id: "w1",
          type: "function",
          function: { name: "write", arguments: "{}" },
        },
      ],
      "budget_cost",
    );

    expect(read.execute).toHaveBeenCalledOnce();
    expect(write.execute).not.toHaveBeenCalled();
    const outcomes = transcript
      .all()
      .filter((event) => event.type === "tool_call_finished")
      .map((event) => event.outcome);
    expect(outcomes).toHaveLength(2);
    expect(outcomes[0]).toMatchObject({ status: "succeeded" });
    expect(outcomes[1]).toMatchObject({
      status: "cancelled",
      error: { code: "TURN_STOPPED" },
    });
  });
});
