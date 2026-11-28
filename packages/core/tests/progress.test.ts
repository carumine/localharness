import type {
  ChatMessage,
  RawExecution,
  ToolAdapter,
  ToolOutcome,
  Verification,
} from "@localharness/protocol";
import { describe, expect, it } from "vitest";
import {
  TurnOrchestrator,
  type GenerateFn,
  type GenerateResult,
} from "../src/orchestrator.js";
import { Transcript } from "../src/transcript.js";
import { TurnProgressTracker } from "../src/turn/progress.js";

function succeeded(changed = false): ToolOutcome {
  return {
    status: "succeeded",
    observations: [],
    changedPaths: changed
      ? [{ path: "src/a.ts", expectedKind: "file", operation: "update" }]
      : [],
    verification: { status: "success", details: "verified" },
  };
}

function failed(code: string, changed = false): ToolOutcome {
  return {
    status: "failed",
    observations: [],
    changedPaths: changed
      ? [{ path: "src/a.ts", expectedKind: "file", operation: "update" }]
      : [],
    error: { code, message: `${code} detail` },
  };
}

function adapter(name: string, changed = false): ToolAdapter {
  return {
    spec: {
      name,
      description: "test tool",
      parameters: { type: "object", properties: {} },
      readonly: name === "read_file",
    },
    async execute(): Promise<RawExecution> {
      return {
        observations: [],
        changedPaths: changed
          ? [{ path: "src/a.ts", expectedKind: "file", operation: "update" }]
          : [],
      };
    },
    async verify(): Promise<Verification> {
      return { status: "success", details: "verified" };
    },
  };
}

function call(name: string, id: string): ChatMessage {
  return {
    role: "assistant",
    content: "",
    tool_calls: [
      { id, type: "function", function: { name, arguments: "{}" } },
    ],
  };
}

const done: ChatMessage = { role: "assistant", content: "done" };

function scriptedGenerate(script: ChatMessage[]): {
  generate: GenerateFn;
  toolCounts: number[];
} {
  const toolCounts: number[] = [];
  const generate: GenerateFn = async (
    _messages,
    tools,
  ): Promise<GenerateResult> => {
    toolCounts.push(tools.length);
    const message = script.shift();
    if (!message) throw new Error("script exhausted");
    return { message, finishReason: message.tool_calls ? "tool_calls" : "stop" };
  };
  return { generate, toolCounts };
}

describe("TurnProgressTracker", () => {
  it("raises and consumes an inspection checkpoint at the configured threshold", () => {
    const progress = new TurnProgressTracker({
      maxReadOnlyCallsBeforeProgressNudge: 2,
    });

    progress.record("read_file", true, succeeded());
    expect(progress.pendingCheckpoint()).toBeUndefined();
    progress.record("search_text", true, succeeded());

    const checkpoint = progress.pendingCheckpoint();
    expect(checkpoint).toEqual({
      inspectionLoop: true,
      postMutationLoop: false,
    });
    progress.consumeCheckpoint(checkpoint!);
    expect(progress.pendingCheckpoint()).toBeUndefined();
  });

  it("forces a tool-free generation after the configured post-mutation nudge", () => {
    const progress = new TurnProgressTracker({
      maxPostMutationNoChangeCallsBeforeProgressNudge: 2,
      forceToolFreeFinalAfterPostMutationNudges: 1,
    });

    expect(progress.record("edit_file", false, succeeded(true)).mutated).toBe(
      true,
    );
    progress.record("run_command", false, succeeded());
    progress.record("run_command", false, succeeded());

    const checkpoint = progress.pendingCheckpoint();
    expect(checkpoint).toEqual({
      inspectionLoop: false,
      postMutationLoop: true,
    });
    expect(progress.consumeCheckpoint(checkpoint!)).toEqual({
      forceToolFree: true,
    });
    expect(progress.toolsEnabled).toBe(false);
  });

  it("does not treat TypeScript build metadata as fresh implementation progress", () => {
    const progress = new TurnProgressTracker({
      maxPostMutationNoChangeCallsBeforeProgressNudge: 1,
    });
    progress.record("edit_file", false, succeeded(true));
    const recorded = progress.record("run_command", false, {
      status: "succeeded",
      observations: [],
      changedPaths: [
        {
          path: "apps/web/tsconfig.tsbuildinfo",
          expectedKind: "file",
          operation: "update",
        },
      ],
      verification: { status: "success", details: "exit code 0" },
    });

    expect(progress.pendingCheckpoint()).toMatchObject({
      postMutationLoop: true,
    });
    expect(recorded.changedPaths).toEqual([]);
  });

  it("treats changed paths from a failed call as evidence the workspace changed", () => {
    const progress = new TurnProgressTracker({
      maxPostMutationNoChangeCallsBeforeProgressNudge: 1,
    });

    expect(progress.record("write", false, failed("EWRITE", true))).toMatchObject({
      mutated: false,
      changedPaths: ["src/a.ts"],
    });
    progress.record("run_command", false, succeeded());

    expect(progress.pendingCheckpoint()).toMatchObject({
      postMutationLoop: true,
    });
  });

  it("does not consume a checkpoint merely by observing it", () => {
    const progress = new TurnProgressTracker({
      maxReadOnlyCallsBeforeProgressNudge: 1,
    });
    progress.record("read_file", true, succeeded());

    expect(progress.pendingCheckpoint()).toEqual(progress.pendingCheckpoint());
    expect(progress.toolsEnabled).toBe(true);
  });
});

describe("TurnProgressTracker integration", () => {
  it("adds an inspection continuation when the readonly threshold is reached", async () => {
    const transcript = new Transcript();
    const { generate } = scriptedGenerate([call("read_file", "r1"), done]);
    const orchestrator = new TurnOrchestrator({
      generate,
      tools: [adapter("read_file")],
      transcript,
      maxReadOnlyCallsBeforeProgressNudge: 1,
      maxProgressNudges: 1,
    });

    expect((await orchestrator.runTurn("inspect")).stopReason).toBe("completed");
    expect(transcript.all()).toContainEqual(
      expect.objectContaining({
        type: "turn_continuation",
        reason: "inspection_progress",
      }),
    );
  });

  it("advertises no tools after the configured post-mutation checkpoint", async () => {
    const transcript = new Transcript();
    const { generate, toolCounts } = scriptedGenerate([
      call("edit_file", "p1"),
      call("run_command", "v1"),
      done,
    ]);
    const orchestrator = new TurnOrchestrator({
      generate,
      tools: [adapter("edit_file", true), adapter("run_command")],
      transcript,
      policy: () => ({ ruling: "allowed", reason: "test" }),
      maxPostMutationNoChangeCallsBeforeProgressNudge: 1,
      forceToolFreeFinalAfterPostMutationNudges: 1,
      maxProgressNudges: 1,
    });

    expect((await orchestrator.runTurn("edit and verify")).stopReason).toBe(
      "completed",
    );
    expect(toolCounts).toEqual([3, 3, 0]);
  });
});
