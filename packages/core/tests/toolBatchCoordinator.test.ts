import type {
  ChatMessage,
  RawExecution,
  ToolAdapter,
  ToolCall,
  Verification,
  WorkspaceWarning,
} from "@localharness/protocol";
import { describe, expect, it, vi } from "vitest";
import { LoopBudget } from "../src/budget.js";
import { Transcript } from "../src/transcript.js";
import type { RecheckWarningsFn } from "../src/turn/options.js";
import { TurnProgressTracker } from "../src/turn/progress.js";
import {
  RecoveryAllowance,
  type RecoveryLimits,
} from "../src/turn/recovery.js";
import {
  StagnationBudget,
  type StagnationLimits,
} from "../src/turn/stagnation.js";
import { ToolBatchCoordinator } from "../src/turn/toolBatchCoordinator.js";
import { ToolCallPipeline } from "../src/turn/toolCallPipeline.js";
import { WarningGate } from "../src/turn/warningGate.js";

const DANGLING: WorkspaceWarning = {
  id: "dangling_routes|src/routes.ts|old",
  kind: "dangling_routes",
  severity: "blocking",
  message: "The old route is no longer defined.",
  paths: ["src/routes.ts"],
  subjects: ["old"],
};

function call(id: string, name: string, args = "{}"): ToolCall {
  return { id, type: "function", function: { name, arguments: args } };
}

function adapter(options: {
  name: string;
  readonly?: boolean;
  raw?: RawExecution;
  warnings?: WorkspaceWarning[];
}): ToolAdapter {
  return {
    spec: {
      name: options.name,
      description: "batch test tool",
      parameters: { type: "object", properties: {} },
      readonly: options.readonly ?? false,
    },
    async execute(): Promise<RawExecution> {
      return (
        options.raw ?? {
          observations: [],
          changedPaths: [],
          ...(options.warnings ? { warnings: options.warnings } : {}),
        }
      );
    },
    async verify(): Promise<Verification> {
      return { status: "success", details: "verified" };
    },
  };
}

function setup(options: {
  adapters?: readonly ToolAdapter[];
  recovery?: RecoveryLimits;
  progress?: ConstructorParameters<typeof TurnProgressTracker>[0];
  recheckWarnings?: RecheckWarningsFn;
  stagnation?: StagnationLimits;
} = {}): {
  coordinator: ToolBatchCoordinator;
  transcript: Transcript;
  history: ChatMessage[];
  progress: TurnProgressTracker;
} {
  const transcript = new Transcript();
  const history: ChatMessage[] = [];
  const toolsByName = new Map(
    (options.adapters ?? []).map((item) => [item.spec.name, item]),
  );
  const budget = new LoopBudget({ stopAfterRepeatedFailure: 10 });
  budget.reset();
  const pipeline = new ToolCallPipeline(
    {
      transcript,
      policy: () => ({ ruling: "allowed", reason: "batch unit test" }),
    },
    budget,
    toolsByName,
    history,
  );
  const progress = new TurnProgressTracker(options.progress ?? {});
  const warnings = new WarningGate({
    transcript,
    ...(options.recheckWarnings
      ? { recheckWarnings: options.recheckWarnings }
      : {}),
  });
  return {
    coordinator: new ToolBatchCoordinator({
      pipeline,
      toolsByName,
      progress,
      warnings,
      recovery: new RecoveryAllowance(options.recovery ?? {}),
      // Unarmed unless a case says otherwise: with no limits every ceiling is
      // disabled, so these cases measure the coordinator alone.
      stagnation: new StagnationBudget(options.stagnation),
    }),
    transcript,
    history,
    progress,
  };
}

describe("ToolBatchCoordinator", () => {
  it("returns a malformed-call recovery and balances undispatched siblings", async () => {
    const { coordinator, transcript, history } = setup({
      recovery: { malformed_tool_call: 1 },
    });

    const decision = await coordinator.run([
      call("bad", "missing", "[1,2]"),
      call("sibling", "missing"),
    ]);

    expect(decision).toMatchObject({
      kind: "recover",
      reason: "malformed_tool_call",
      attempt: 1,
    });
    expect(
      transcript.all().filter((event) => event.type === "tool_call_proposed"),
    ).toHaveLength(2);
    expect(transcript.all()).toContainEqual(
      expect.objectContaining({
        type: "tool_call_finished",
        callId: "sibling",
        outcome: expect.objectContaining({
          status: "cancelled",
          error: expect.objectContaining({ code: "TURN_STOPPED" }),
        }),
      }),
    );
    expect(history.filter((message) => message.role === "tool")).toHaveLength(2);
  });

  // A tool that read its arguments and refused them has said why, exactly.
  // "Your arguments were malformed or truncated" on top of that is false, and
  // cancelling the rest of the batch throws away calls that were fine.
  it("leaves a tool's own INVALID_ARGS refusal as an ordinary failure", async () => {
    const refusing = adapter({
      name: "search",
      readonly: true,
      raw: {
        observations: [],
        changedPaths: [],
        error: { code: "INVALID_ARGS", message: "end_line must be >= start_line" },
      },
    });
    const sibling = adapter({ name: "read", readonly: true });
    const execute = vi.spyOn(sibling, "execute");
    const { coordinator, transcript } = setup({
      adapters: [refusing, sibling],
      recovery: { malformed_tool_call: 1 },
    });

    const decision = await coordinator.run([
      call("refused", "search"),
      call("sibling", "read"),
    ]);

    expect(decision).toMatchObject({ kind: "next_generation" });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(transcript.all()).toContainEqual(
      expect.objectContaining({
        type: "tool_call_finished",
        callId: "refused",
        outcome: expect.objectContaining({
          status: "failed",
          error: expect.objectContaining({ code: "INVALID_ARGS" }),
        }),
      }),
    );
  });

  it("turns an inspection checkpoint into a typed recovery decision", async () => {
    const read = adapter({ name: "read_file", readonly: true });
    const { coordinator, progress } = setup({
      adapters: [read],
      recovery: { inspection_progress: 1 },
      progress: { maxReadOnlyCallsBeforeProgressNudge: 1 },
    });

    const decision = await coordinator.run([call("read", "read_file")]);

    expect(decision).toMatchObject({
      kind: "recover",
      reason: "inspection_progress",
      attempt: 1,
    });
    expect(progress.pendingCheckpoint()).toBeUndefined();
  });

  it("opens and rechecks warnings after the mutation that raised them", async () => {
    const patch = adapter({
      name: "edit_file",
      raw: {
        observations: [],
        changedPaths: [
          { path: "src/routes.ts", expectedKind: "file", operation: "update" },
        ],
        warnings: [DANGLING],
      },
    });
    const recheckWarnings = vi.fn(async () => [] as readonly string[]);
    const { coordinator, transcript } = setup({
      adapters: [patch],
      recheckWarnings,
    });

    await expect(
      coordinator.run([call("patch", "edit_file")]),
    ).resolves.toMatchObject({
      kind: "next_generation",
      safeForContextEpoch: true,
    });
    expect(recheckWarnings).toHaveBeenCalledWith([DANGLING]);
    const warningEvents = transcript
      .all()
      .filter(
        (event) =>
          event.type === "warning_opened" || event.type === "warning_resolved",
      );
    expect(warningEvents.map((event) => event.type)).toEqual([
      "warning_opened",
      "warning_resolved",
    ]);
  });

  it("marks a batch with a failed outcome unsafe for context epochs", async () => {
    const { coordinator } = setup();

    await expect(
      coordinator.run([call("missing", "unknown_tool")]),
    ).resolves.toEqual({
      kind: "next_generation",
      safeForContextEpoch: false,
    });
  });

  it("withholds a verified patch when a later call of the same batch fails", async () => {
    // The batch is the unit of trust: a patch that landed before an unrelated
    // failure is real, but the workspace the batch left behind is not one the
    // host may summarize away.
    const patch = adapter({
      name: "edit_file",
      raw: {
        observations: [],
        changedPaths: [
          { path: "src/routes.ts", expectedKind: "file", operation: "update" },
        ],
      },
    });
    const { coordinator } = setup({ adapters: [patch] });

    await expect(
      coordinator.run([
        call("patch", "edit_file"),
        call("missing", "unknown_tool"),
      ]),
    ).resolves.toEqual({
      kind: "next_generation",
      safeForContextEpoch: false,
    });
  });

  it("withholds a verified patch while a blocking warning stays open", async () => {
    const patch = adapter({
      name: "edit_file",
      raw: {
        observations: [],
        changedPaths: [
          { path: "src/routes.ts", expectedKind: "file", operation: "update" },
        ],
        warnings: [DANGLING],
      },
    });
    const { coordinator } = setup({
      adapters: [patch],
      // The detector still reports the finding: nothing resolved it.
      recheckWarnings: async () => [DANGLING.id],
    });

    await expect(
      coordinator.run([call("patch", "edit_file")]),
    ).resolves.toEqual({
      kind: "next_generation",
      safeForContextEpoch: false,
    });
  });

  it("withholds an edit_file whose changed paths were only observed", async () => {
    const patch = adapter({
      name: "edit_file",
      raw: {
        observations: [],
        changedPaths: [
          { path: "src/routes.ts", expectedKind: "file", operation: "update" },
        ],
        changedPathsOrigin: "observed",
      },
    });
    const { coordinator } = setup({ adapters: [patch] });

    await expect(
      coordinator.run([call("patch", "edit_file")]),
    ).resolves.toEqual({
      kind: "next_generation",
      safeForContextEpoch: true,
    });
  });
});
