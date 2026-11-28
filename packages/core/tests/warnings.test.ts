/**
 * A warning the detector still finds is not a finished turn.
 *
 * The scenario replayed here is the one recorded in the README's Patch-warnings section for 09/08: the
 * host warned that the app navigates to segments no route defines, the model
 * ran a verifier that does not cover navigation, the verifier passed, and the
 * turn closed as `completed` with every menu broken. Each test below fixes one
 * link of that chain.
 */

import { describe, expect, it } from "vitest";
import type {
  ChatMessage,
  RawExecution,
  ToolAdapter,
  TranscriptEvent,
  Verification,
  WorkspaceWarning,
} from "@localharness/protocol";
import { Transcript } from "../src/transcript.js";
import {
  TurnOrchestrator,
  type GenerateFn,
  type GenerateResult,
} from "../src/orchestrator.js";
import {
  WarningLedger,
  unresolvedWarningsDetail,
  unresolvedWarningsMessage,
} from "../src/turn/warnings.js";

const DANGLING: WorkspaceWarning = {
  id: "dangling_routes|src/app/routes.ts|accessi,piani",
  kind: "dangling_routes",
  severity: "blocking",
  message:
    "Note: this workspace navigates to 'accessi', 'piani', but no route now defines those paths.",
  paths: ["src/app/routes.ts"],
  subjects: ["accessi", "piani"],
};

const RELAXED: WorkspaceWarning = {
  id: "relaxed_match|src/a.ts|src/a.ts",
  kind: "relaxed_match",
  severity: "advisory",
  message: "Relaxed match: 1 hunk(s) in src/a.ts matched across blank line(s)",
  paths: ["src/a.ts"],
  subjects: ["src/a.ts"],
};

/** An edit tool that reports the given warnings on every successful call. */
function warningPatchAdapter(warnings: WorkspaceWarning[]): ToolAdapter {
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
          { path: "src/app/routes.ts", expectedKind: "file", operation: "update" },
        ],
        warnings,
      };
    },
    async verify(): Promise<Verification> {
      return { status: "success", details: "content hash verified" };
    },
  };
}

/** The visible verifier of the 09/08 run: it passes, and covers nothing. */
function passingVerifier(): ToolAdapter {
  return {
    spec: {
      name: "run_command",
      description: "test verifier",
      parameters: { type: "object", properties: {} },
      readonly: false,
      category: "terminal",
    },
    async execute(): Promise<RawExecution> {
      return { observations: [], changedPaths: [] };
    },
    async verify(): Promise<Verification> {
      return { status: "success", details: "exit code 0" };
    },
  };
}

function scriptedGenerate(script: ChatMessage[]): GenerateFn {
  return async (): Promise<GenerateResult> => {
    const message = script.shift();
    if (!message) throw new Error("script exhausted");
    return { message, finishReason: message.tool_calls ? "tool_calls" : "stop" };
  };
}

function call(name: string, id = "c1"): ChatMessage {
  return {
    role: "assistant",
    content: "",
    tool_calls: [{ id, type: "function", function: { name, arguments: "{}" } }],
  };
}

const done: ChatMessage = {
  role: "assistant",
  content: "Done. plans -> planRoutes, access -> accessRoutes.",
};

function collect(): { transcript: Transcript; events: TranscriptEvent[] } {
  const events: TranscriptEvent[] = [];
  return { transcript: new Transcript((event) => events.push(event)), events };
}

describe("blocking warnings", () => {
  it("refuses to record the 09/08 sequence as completed", async () => {
    const { transcript, events } = collect();
    const orchestrator = new TurnOrchestrator({
      generate: scriptedGenerate([
        call("edit_file"),
        call("run_command", "c2"),
        done,
        done,
      ]),
      tools: [warningPatchAdapter([DANGLING]), passingVerifier()],
      transcript,
      policy: () => ({ ruling: "allowed", reason: "test" }),
      // Still there, every time it is asked.
      recheckWarnings: async (warnings) => warnings.map((w) => w.id),
    });

    const result = await orchestrator.runTurn("turn the page into a routed shell");

    expect(result.stopReason).toBe("unresolved_warnings");
    expect(result.detail).toContain("dangling_routes");
    // The model was pushed once before the turn ended, and told plainly that
    // restating the warning is not an answer.
    const continuation = events.find(
      (event) =>
        event.type === "turn_continuation" && event.reason === "unresolved_warnings",
    );
    expect(continuation).toBeDefined();
    expect(events.some((event) => event.type === "warning_opened")).toBe(true);
    expect(events.some((event) => event.type === "warning_resolved")).toBe(false);
  });

  it("closes when a later edit makes the detector stop finding it", async () => {
    const { transcript, events } = collect();
    let edits = 0;
    const orchestrator = new TurnOrchestrator({
      generate: scriptedGenerate([call("edit_file"), call("edit_file", "c2"), done]),
      tools: [warningPatchAdapter([DANGLING])],
      transcript,
      policy: () => ({ ruling: "allowed", reason: "test" }),
      // The second edit renames the segments: from then on the check is silent.
      recheckWarnings: async (warnings) => {
        edits += 1;
        return edits >= 2 ? [] : warnings.map((w) => w.id);
      },
    });

    const result = await orchestrator.runTurn("fix the route names");

    expect(result.stopReason).toBe("completed");
    const resolved = events.filter((event) => event.type === "warning_resolved");
    expect(resolved).toHaveLength(1);
  });

  it("lets a human accept what the model could not resolve", async () => {
    const { transcript, events } = collect();
    const orchestrator = new TurnOrchestrator({
      generate: scriptedGenerate([call("edit_file"), done, done]),
      tools: [warningPatchAdapter([DANGLING])],
      transcript,
      policy: () => ({ ruling: "allowed", reason: "test" }),
      recheckWarnings: async (warnings) => warnings.map((w) => w.id),
      acknowledgeWarning: async () => "accepted by the test user",
    });

    const result = await orchestrator.runTurn("routes");

    expect(result.stopReason).toBe("completed");
    const acknowledged = events.find(
      (event) => event.type === "warning_acknowledged",
    );
    expect(acknowledged).toMatchObject({
      warningId: DANGLING.id,
      detail: "accepted by the test user",
    });
    // Accepted is not resolved, and the transcript never says it was.
    expect(events.some((event) => event.type === "warning_resolved")).toBe(false);
  });

  it("never holds a turn open on an advisory warning", async () => {
    const { transcript, events } = collect();
    const orchestrator = new TurnOrchestrator({
      generate: scriptedGenerate([call("edit_file"), done]),
      tools: [warningPatchAdapter([RELAXED])],
      transcript,
      policy: () => ({ ruling: "allowed", reason: "test" }),
      recheckWarnings: async (warnings) => warnings.map((w) => w.id),
    });

    const result = await orchestrator.runTurn("edit");

    expect(result.stopReason).toBe("completed");
    expect(events.some((event) => event.type === "warning_opened")).toBe(true);
  });

  it("keeps the old report-only behavior when the host cannot re-check", async () => {
    // Without a re-check the host cannot tell a fixed defect from an ignored
    // one, and stopping on a warning it could never close would be a verdict
    // with no evidence behind it.
    const { transcript } = collect();
    const orchestrator = new TurnOrchestrator({
      generate: scriptedGenerate([call("edit_file"), done]),
      tools: [warningPatchAdapter([DANGLING])],
      transcript,
      policy: () => ({ ruling: "allowed", reason: "test" }),
    });

    expect((await orchestrator.runTurn("edit")).stopReason).toBe("completed");
  });

  it("raises nothing when the edit did not survive verification", async () => {
    const { transcript, events } = collect();
    const failing: ToolAdapter = {
      ...warningPatchAdapter([DANGLING]),
      async verify(): Promise<Verification> {
        return { status: "failure", details: "postcondition not met" };
      },
    };
    const orchestrator = new TurnOrchestrator({
      generate: scriptedGenerate([call("edit_file"), done]),
      tools: [failing],
      transcript,
      policy: () => ({ ruling: "allowed", reason: "test" }),
      recheckWarnings: async (warnings) => warnings.map((w) => w.id),
    });

    const result = await orchestrator.runTurn("edit");

    expect(result.stopReason).toBe("completed");
    expect(events.some((event) => event.type === "warning_opened")).toBe(false);
  });

  it("forgets its warnings when a new human turn begins", async () => {
    const { transcript } = collect();
    const orchestrator = new TurnOrchestrator({
      generate: scriptedGenerate([call("edit_file"), done, done, done]),
      tools: [warningPatchAdapter([DANGLING])],
      transcript,
      policy: () => ({ ruling: "allowed", reason: "test" }),
      recheckWarnings: async (warnings) => warnings.map((w) => w.id),
    });

    expect((await orchestrator.runTurn("edit")).stopReason).toBe(
      "unresolved_warnings",
    );
    // A second turn that changes nothing has nothing to answer for.
    expect((await orchestrator.runTurn("thanks")).stopReason).toBe("completed");
  });
});

describe("WarningLedger", () => {
  it("treats a warning seen twice as one defect, not two", () => {
    const ledger = new WarningLedger();
    expect(ledger.open([DANGLING])).toHaveLength(1);
    expect(ledger.open([DANGLING])).toHaveLength(0);
    expect(ledger.blocking()).toHaveLength(1);
  });

  it("stamps a warning with the revision that caused it", () => {
    const ledger = new WarningLedger();
    ledger.advanceRevision();
    ledger.advanceRevision();
    ledger.open([DANGLING]);
    expect(ledger.openEntries()[0]?.openedAtRevision).toBe(2);
  });

  it("closes only what the re-check no longer reports", () => {
    const ledger = new WarningLedger();
    ledger.open([DANGLING, RELAXED]);
    expect(ledger.resolveMissing([RELAXED.id])).toEqual([DANGLING.id]);
    expect(ledger.blocking()).toHaveLength(0);
    expect(ledger.openWarnings()).toEqual([RELAXED]);
  });

  it("does not reopen a resolved warning the detector reports again", () => {
    // Same id means the same defect. A detector that contradicts itself is a
    // detector bug, not a second problem to chase.
    const ledger = new WarningLedger();
    ledger.open([DANGLING]);
    ledger.resolveMissing([]);
    expect(ledger.open([DANGLING])).toHaveLength(0);
    expect(ledger.blocking()).toHaveLength(0);
  });

  it("acknowledges only an open warning, and only once", () => {
    const ledger = new WarningLedger();
    ledger.open([DANGLING]);
    expect(ledger.acknowledge(DANGLING.id)).toBe(true);
    expect(ledger.acknowledge(DANGLING.id)).toBe(false);
    expect(ledger.acknowledge("unknown")).toBe(false);
    expect(ledger.blocking()).toHaveLength(0);
  });
});

describe("host messages", () => {
  it("tells the model that repeating the warning does not close it", () => {
    const ledger = new WarningLedger();
    ledger.open([DANGLING]);
    const message = unresolvedWarningsMessage(ledger.blocking());
    expect(message).toContain(DANGLING.message);
    expect(message).toContain("Restating the warning");
    expect(message).toContain("re-runs the detector");
  });

  it("names the kinds and paths in the stop detail", () => {
    const ledger = new WarningLedger();
    ledger.open([DANGLING]);
    const detail = unresolvedWarningsDetail(ledger.blocking());
    expect(detail).toContain("dangling_routes");
    expect(detail).toContain("src/app/routes.ts");
    expect(detail).toContain("not recorded as completed");
  });
});
