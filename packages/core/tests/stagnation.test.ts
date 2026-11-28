/**
 * P3 anti-thrashing ceilings: total failures across interleaved successes, and
 * generations that produce neither a change nor a new observation. Every
 * ceiling is opt-in — the benchmark evidence found no threshold that separates
 * persistence that succeeds from persistence that does not — so the default
 * profile must behave exactly as it did before this existed.
 */

import { describe, expect, it } from "vitest";
import type {
  ChatMessage,
  RawExecution,
  ToolAdapter,
  Verification,
} from "@localharness/protocol";
import type { LoopBudgetConfig } from "../src/budget.js";
import { Transcript } from "../src/transcript.js";
import { StagnationBudget } from "../src/turn/stagnation.js";
import {
  TurnOrchestrator,
  type GenerateFn,
  type PolicyFn,
  type StagnationLimits,
} from "../src/orchestrator.js";

describe("StagnationBudget", () => {
  it("never stops when no ceiling is configured", () => {
    const budget = new StagnationBudget(undefined);
    for (let i = 0; i < 100; i += 1) {
      expect(budget.recordCall("read x", "failed", false)).toBeNull();
      expect(budget.endGeneration()).toBeNull();
    }
  });

  it("counts total failures, not consecutive ones", () => {
    const budget = new StagnationBudget({ maxFailedCalls: 3 });
    expect(budget.recordCall("a", "failed", false)).toBeNull();
    // A success between failures resets LoopBudget's streak but not this.
    expect(budget.recordCall("b", "succeeded", false)).toBeNull();
    expect(budget.recordCall("c", "failed", false)).toBeNull();
    expect(budget.recordCall("d", "succeeded", false)).toBeNull();
    const violation = budget.recordCall("e", "failed", false);
    expect(violation).toMatchObject({ reason: "budget_stagnation" });
    expect(violation?.detail).toContain("3 failed tool calls");
  });

  it("treats a generation with a new successful call as productive", () => {
    const budget = new StagnationBudget({ maxSterileGenerations: 2 });
    budget.recordCall("read a", "succeeded", false);
    expect(budget.endGeneration()).toBeNull();
    budget.recordCall("read b", "succeeded", false);
    expect(budget.endGeneration()).toBeNull();
  });

  it("stops after the configured run of generations that repeat known work", () => {
    const budget = new StagnationBudget({ maxSterileGenerations: 2 });
    budget.recordCall("read a", "succeeded", false);
    expect(budget.endGeneration()).toBeNull();
    budget.recordCall("read a", "succeeded", false); // first sterile
    expect(budget.endGeneration()).toBeNull();
    budget.recordCall("read a", "succeeded", false); // second sterile
    expect(budget.endGeneration()).toMatchObject({
      reason: "budget_stagnation",
    });
  });

  it("counts a generation of pure failures as sterile", () => {
    const budget = new StagnationBudget({ maxSterileGenerations: 1 });
    budget.recordCall("build", "failed", false);
    expect(budget.endGeneration()).toMatchObject({
      reason: "budget_stagnation",
    });
  });

  it("does not misreport cancellations as failed calls", () => {
    const budget = new StagnationBudget({ maxFailedCalls: 1 });
    expect(budget.recordCall("denied", "cancelled", false)).toBeNull();
    expect(budget.endGeneration()).toBeNull();
  });

  it("rejects invalid limits at the programmatic boundary", () => {
    for (const limits of [
      {},
      { maxFailedCalls: 0 },
      { maxSterileGenerations: 1.5 },
      { maxFailedCallsSinceMutation: 0 },
      { maxFailedCallsSinceMutation: 2.5 },
    ]) {
      expect(() => new StagnationBudget(limits)).toThrow();
    }
  });

  it("one productive generation clears the run", () => {
    const budget = new StagnationBudget({ maxSterileGenerations: 2 });
    budget.recordCall("read a", "succeeded", false);
    budget.endGeneration();
    budget.recordCall("read a", "succeeded", false); // sterile
    budget.endGeneration();
    budget.recordCall("read b", "succeeded", false); // productive again
    budget.endGeneration();
    budget.recordCall("read a", "succeeded", false); // sterile, but the run restarted
    expect(budget.endGeneration()).toBeNull();
  });

  it("a verified mutation makes re-reading the same thing productive again", () => {
    const budget = new StagnationBudget({ maxSterileGenerations: 2 });
    budget.recordCall("read a", "succeeded", false);
    budget.endGeneration();
    // The patch changed the file, so the previous answer is stale and asking
    // for it again is new information rather than a repeat.
    budget.recordCall("patch a", "succeeded", true);
    budget.endGeneration();
    budget.recordCall("read a", "succeeded", false);
    expect(budget.endGeneration()).toBeNull();
    budget.recordCall("read a", "succeeded", false); // now it really is a repeat
    expect(budget.endGeneration()).toBeNull();
    budget.recordCall("read a", "succeeded", false);
    expect(budget.endGeneration()).toMatchObject({
      reason: "budget_stagnation",
    });
  });
});


/**
 * The debt ceiling: failures standing since the work last demonstrably moved.
 *
 * The total ceiling could not be given a default because it charges a turn for
 * failures it already recovered from; every threshold that stopped the 572k
 * runaway also killed two tasks that passed after 13 failures spread across
 * many verified mutations. This counter asks the narrower question those tasks
 * answer differently: how much has failed since the LAST time anything moved.
 */
describe("StagnationBudget failure debt since the last verified mutation", () => {
  it("stops on a run of failures from the start of the turn", () => {
    const budget = new StagnationBudget({ maxFailedCallsSinceMutation: 3 });
    expect(budget.recordCall("a", "failed", false)).toBeNull();
    expect(budget.recordCall("b", "failed", false)).toBeNull();
    const violation = budget.recordCall("c", "failed", false);
    expect(violation).toMatchObject({ reason: "budget_stagnation" });
    expect(violation?.detail).toContain("3 failed tool calls since the last verified mutation");
    expect(violation?.detail).toContain("maxFailedCallsSinceMutation=3");
  });

  it("does not spend the debt on a cancelled call", () => {
    const budget = new StagnationBudget({ maxFailedCallsSinceMutation: 2 });
    expect(budget.recordCall("denied", "cancelled", false)).toBeNull();
    expect(budget.recordCall("sibling", "cancelled", false)).toBeNull();
    expect(budget.recordCall("denied again", "cancelled", false)).toBeNull();
    // Three non-successes, and the ceiling named after failures is untouched.
    expect(budget.recordCall("a", "failed", false)).toBeNull();
    expect(budget.recordCall("b", "failed", false)).toMatchObject({
      reason: "budget_stagnation",
    });
  });

  it("does not clear the debt on a success that changed nothing", () => {
    const budget = new StagnationBudget({ maxFailedCallsSinceMutation: 3 });
    budget.recordCall("a", "failed", false);
    budget.recordCall("b", "failed", false);
    // A read that works proves the model can call a tool, not that the task
    // advanced. Treating it as payment is exactly the false positive the
    // total ceiling produces, moved one level down.
    expect(budget.recordCall("read", "succeeded", false)).toBeNull();
    expect(budget.recordCall("c", "failed", false)).toMatchObject({
      reason: "budget_stagnation",
    });
  });

  it("clears the debt on a verified mutation", () => {
    const budget = new StagnationBudget({ maxFailedCallsSinceMutation: 3 });
    budget.recordCall("a", "failed", false);
    budget.recordCall("b", "failed", false);
    expect(budget.recordCall("patch", "succeeded", true)).toBeNull();
    expect(budget.recordCall("c", "failed", false)).toBeNull();
    expect(budget.recordCall("d", "failed", false)).toBeNull();
    expect(budget.recordCall("e", "failed", false)).toMatchObject({
      reason: "budget_stagnation",
    });
  });

  it("defers a debt stop until failed workspace changes are reconciled", () => {
    const budget = new StagnationBudget({ maxFailedCallsSinceMutation: 2 });
    expect(budget.recordCall("generator", "failed", false, ["src/generated.js"])).toBeNull();
    // The numerical ceiling is reached, but stopping here would strand the
    // generated file left by the failed command.
    expect(budget.recordCall("check", "failed", false)).toBeNull();
    // Verified cleanup touches the outstanding path and clears the debt.
    expect(
      budget.recordCall("cleanup", "succeeded", true, ["src/generated.js"]),
    ).toBeNull();
    expect(budget.recordCall("next-a", "failed", false)).toBeNull();
    expect(budget.recordCall("next-b", "failed", false)).toMatchObject({
      reason: "budget_stagnation",
    });
  });

  it("lets the total ceiling stop immediately after verified cleanup", () => {
    const budget = new StagnationBudget({ maxFailedCalls: 2 });
    expect(budget.recordCall("generator", "failed", false, ["dist/generated.js"])).toBeNull();
    expect(budget.recordCall("check", "failed", false)).toBeNull();
    expect(
      budget.recordCall("cleanup", "succeeded", true, ["dist/generated.js"]),
    ).toMatchObject({ reason: "budget_stagnation" });
  });

  it("does not clear the safety barrier by mutating an unrelated path", () => {
    const budget = new StagnationBudget({ maxFailedCalls: 1 });
    expect(budget.recordCall("generator", "failed", false, ["dist/generated.js"])).toBeNull();
    expect(budget.recordCall("other", "succeeded", true, ["src/feature.ts"])).toBeNull();
    expect(
      budget.recordCall("cleanup", "succeeded", true, ["dist/generated.js"]),
    ).toMatchObject({ reason: "budget_stagnation" });
  });

  it("lets many total failures pass while every cycle ends in a mutation", () => {
    const budget = new StagnationBudget({ maxFailedCallsSinceMutation: 3 });
    let failures = 0;
    for (let cycle = 0; cycle < 6; cycle += 1) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        failures += 1;
        expect(budget.recordCall(`fail ${cycle}.${attempt}`, "failed", false)).toBeNull();
      }
      expect(budget.recordCall(`patch ${cycle}`, "succeeded", true)).toBeNull();
    }
    // Twelve failures, well past any total ceiling this bench could justify,
    // and the turn is still advancing.
    expect(failures).toBe(12);
    // Only the run that follows the LAST mutation ends it.
    expect(budget.recordCall("x", "failed", false)).toBeNull();
    expect(budget.recordCall("y", "failed", false)).toBeNull();
    expect(budget.recordCall("z", "failed", false)).toMatchObject({
      reason: "budget_stagnation",
    });
  });

  it("keeps the total ceiling behaving exactly as before", () => {
    const budget = new StagnationBudget({ maxFailedCalls: 3 });
    budget.recordCall("a", "failed", false);
    // A mutation clears the debt counter but must not forgive the total.
    budget.recordCall("patch", "succeeded", true);
    budget.recordCall("b", "failed", false);
    const violation = budget.recordCall("c", "failed", false);
    expect(violation?.detail).toBe(
      "3 failed tool calls in this turn (maxFailedCalls=3)",
    );
  });

  it("stops on whichever of the two ceilings is reached first", () => {
    // Debt first: the total is armed high enough never to fire.
    const debtFirst = new StagnationBudget({
      maxFailedCalls: 10,
      maxFailedCallsSinceMutation: 2,
    });
    debtFirst.recordCall("a", "failed", false);
    expect(debtFirst.recordCall("b", "failed", false)?.detail).toContain(
      "maxFailedCallsSinceMutation=2",
    );

    // Total first: mutations keep clearing the debt, so only the total can end
    // the turn, and it must name itself rather than the ceiling that never hit.
    const totalFirst = new StagnationBudget({
      maxFailedCalls: 3,
      maxFailedCallsSinceMutation: 2,
    });
    totalFirst.recordCall("a", "failed", false);
    totalFirst.recordCall("patch 1", "succeeded", true);
    totalFirst.recordCall("b", "failed", false);
    totalFirst.recordCall("patch 2", "succeeded", true);
    expect(totalFirst.recordCall("c", "failed", false)?.detail).toContain(
      "maxFailedCalls=3",
    );
  });
});

/** A tool that always succeeds and never changes the workspace. */
function reader(): ToolAdapter {
  return {
    spec: {
      name: "reader",
      description: "Reads.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: [],
      },
      readonly: true,
    },
    async execute(): Promise<RawExecution> {
      return {
        observations: [{ timestamp: "t", message: "content", source: "stdout" }],
        changedPaths: [],
      };
    },
    async verify(): Promise<Verification> {
      return { status: "success", details: "read" };
    },
  };
}

function breaker(): ToolAdapter {
  return {
    ...reader(),
    spec: {
      ...reader().spec,
      name: "breaker",
      readonly: false,
    },
    async execute(): Promise<RawExecution> {
      return {
        observations: [],
        changedPaths: [],
        error: { code: "EXIT_NONZERO", message: "exit 1" },
      };
    },
  };
}

/**
 * A tool whose call either fails or lands a verified change, chosen by the
 * argument. Both branches report the same changed path, so a test can prove
 * that only the SUCCEEDING one clears the debt: a failed patch may well have
 * touched the file, and touching is not advancing.
 */
function editor(): ToolAdapter {
  return {
    spec: {
      name: "editor",
      description: "Edits.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" }, ok: { type: "boolean" } },
        required: [],
      },
      readonly: false,
    },
    async execute(args): Promise<RawExecution> {
      const ok = (args as { ok?: boolean }).ok === true;
      const changedPaths = [
        {
          path: String((args as { path?: string }).path ?? "src/a.ts"),
          expectedKind: "file" as const,
          operation: "update" as const,
        },
      ];
      return ok
        ? { observations: [], changedPaths }
        : {
            observations: [],
            changedPaths,
            error: { code: "EXIT_NONZERO", message: "patch rejected" },
          };
    },
    async verify(): Promise<Verification> {
      return { status: "success", details: "written" };
    },
  };
}

/**
 * A build that only refreshes TypeScript's incremental metadata. The progress
 * tracker deliberately refuses to read this as advancement, and the debt
 * counter must inherit that refusal rather than re-deciding it.
 */
function buildOnly(): ToolAdapter {
  return {
    spec: {
      name: "run_command",
      description: "Runs a build.",
      parameters: {
        type: "object",
        properties: { command: { type: "string" } },
        required: [],
      },
      readonly: false,
    },
    async execute(): Promise<RawExecution> {
      return {
        observations: [],
        changedPaths: [
          {
            path: "dist/tsconfig.tsbuildinfo",
            expectedKind: "file",
            operation: "update",
          },
        ],
      };
    },
    async verify(): Promise<Verification> {
      return { status: "success", details: "built" };
    },
  };
}

function call(id: string, args: string, name = "reader"): ChatMessage {
  return {
    role: "assistant",
    content: "",
    tool_calls: [{ id, type: "function", function: { name, arguments: args } }],
  };
}

const breakerCall = (id: string, path: string) =>
  call(id, JSON.stringify({ path }), "breaker");

/** Grants what a real host would ask a human about; see runTurn below. */
const ALLOW_MUTATIONS: PolicyFn = () => ({
  ruling: "allowed",
  reason: "test fixture",
});

async function runTurn(options: {
  adapter?: ToolAdapter;
  adapters?: ToolAdapter[];
  script: ChatMessage[];
  stagnation?: StagnationLimits;
  transcript?: Transcript;
  budget?: Partial<LoopBudgetConfig>;
}) {
  const script = [...options.script];
  const generate: GenerateFn = async () => {
    const message = script.shift() ?? { role: "assistant", content: "done" };
    return { message, finishReason: message.tool_calls ? "tool_calls" : "stop" };
  };
  return new TurnOrchestrator({
    generate,
    tools: options.adapters ?? [options.adapter!],
    transcript: options.transcript ?? new Transcript(),
    systemMessage: "system",
    // Without a host policy a mutating tool is DENIED, and a denial is
    // cancelled rather than failed. That is correct behavior, and it would
    // silently turn every ceiling test below into a test of nothing.
    ...(options.adapters || options.adapter?.spec.readonly === false
      ? { policy: ALLOW_MUTATIONS }
      : {}),
    ...(options.stagnation ? { stagnation: options.stagnation } : {}),
    ...(options.budget ? { budget: options.budget } : {}),
  }).runTurn("work");
}

describe("stagnation ceilings inside a turn", () => {
  const repeats = [
    call("c1", '{"path":"a"}'),
    call("c2", '{"path":"a"}'),
    call("c3", '{"path":"a"}'),
    call("c4", '{"path":"a"}'),
  ];

  it("stops a turn that keeps asking for what it already knows", async () => {
    const result = await runTurn({
      adapter: reader(),
      script: repeats,
      stagnation: { maxSterileGenerations: 2 },
    });
    expect(result.stopReason).toBe("budget_stagnation");
    expect(result.detail).toContain("no new observation");
  });

  it("leaves the same turn alone when no ceiling is armed", async () => {
    const result = await runTurn({ adapter: reader(), script: repeats });
    expect(result.stopReason).toBe("completed");
  });

  it("stops on the total failure ceiling even with distinct arguments", async () => {
    // Distinct arguments on purpose: LoopBudget's identical-call and
    // consecutive-failure breakers must not be what stops this turn.
    const result = await runTurn({
      adapter: breaker(),
      script: [
        breakerCall("c1", "a"),
        breakerCall("c2", "b"),
        breakerCall("c3", "c"),
      ],
      stagnation: { maxFailedCalls: 3 },
    });
    expect(result.stopReason).toBe("budget_stagnation");
    expect(result.detail).toContain("3 failed tool calls");
  });

  it("lets the loop budget keep its own reason when it stops first", async () => {
    // Byte-identical repeats past the ceiling: the identical-call breaker
    // stops the turn before execution, and that is the reason the transcript
    // must carry.
    const result = await runTurn({
      adapter: breaker(),
      script: [breakerCall("c1", "a"), breakerCall("c2", "a")],
      stagnation: { maxFailedCalls: 2 },
      budget: { maxIdenticalCalls: 1 },
    });
    expect(result.stopReason).toBe("budget_identical_calls");
  });

  it("charges a refused repetition like the failure it repeats", async () => {
    // Below the identical-call ceiling the repetition is answered without
    // running. It is still a call that got the model nowhere.
    const result = await runTurn({
      adapter: breaker(),
      script: [breakerCall("c1", "a"), breakerCall("c2", "a")],
      stagnation: { maxFailedCalls: 2 },
    });
    expect(result.stopReason).toBe("budget_stagnation");
    expect(result.detail).toContain("2 failed tool calls");
  });

  it("does not replace a same-call loop-budget stop with stagnation", async () => {
    const result = await runTurn({
      adapter: breaker(),
      script: [
        breakerCall("c1", "a"),
        breakerCall("c2", "b"),
        breakerCall("c3", "c"),
        breakerCall("c4", "d"),
        breakerCall("c5", "e"),
        breakerCall("c6", "f"),
      ],
      stagnation: { maxFailedCalls: 6 },
    });
    expect(result.stopReason).toBe("budget_repeated_failures");
  });
});

/**
 * The turn-level contract. These run the real orchestrator so that "verified
 * mutation" is whatever TurnProgressTracker actually reports, not a second
 * definition maintained here: if the tracker ever stops calling something a
 * mutation, these fail rather than drifting quietly.
 */
describe("failure debt since mutation inside a turn", () => {
  const editorCall = (id: string, path: string, ok: boolean) =>
    call(id, JSON.stringify({ path, ok }), "editor");

  it("stops on a run of failures and names the ceiling that fired", async () => {
    const transcript = new Transcript();
    const result = await runTurn({
      adapter: breaker(),
      transcript,
      script: [
        breakerCall("c1", "a.ts"),
        breakerCall("c2", "b.ts"),
        breakerCall("c3", "c.ts"),
      ],
      stagnation: { maxFailedCallsSinceMutation: 3 },
    });
    expect(result.stopReason).toBe("budget_stagnation");
    expect(result.detail).toBe(
      "3 failed tool calls since the last verified mutation " +
        "(maxFailedCallsSinceMutation=3)",
    );
    const stopped = transcript
      .all()
      .filter((event) => event.type === "turn_stopped");
    expect(stopped).toHaveLength(1);
    expect(stopped[0]).toMatchObject({
      reason: "budget_stagnation",
      detail: result.detail,
    });
  });

  it("a verified mutation buys the turn a fresh budget", async () => {
    const result = await runTurn({
      adapters: [breaker(), editor()],
      script: [
        breakerCall("c1", "a.ts"),
        breakerCall("c2", "b.ts"),
        editorCall("c3", "c.ts", true), // the workspace actually moved
        breakerCall("c4", "d.ts"),
        breakerCall("c5", "e.ts"),
      ],
      stagnation: { maxFailedCallsSinceMutation: 3 },
    });
    // Five failures would have blown any total ceiling low enough to be
    // useful; the debt after the mutation is only two.
    expect(result.stopReason).toBe("completed");
  });

  it("does not strand paths changed by a failed call", async () => {
    // The first call reaches neither safety nor progress: it failed, but left a
    // file behind. Even after the numerical ceiling is crossed, the turn must
    // remain alive until a verified cleanup touches that path.
    const result = await runTurn({
      adapters: [editor(), breaker()],
      script: [
        editorCall("c1", "generated.js", false),
        breakerCall("c2", "check-a"),
        breakerCall("c3", "check-b"),
        editorCall("c4", "generated.js", true),
      ],
      stagnation: { maxFailedCallsSinceMutation: 3 },
    });
    expect(result.stopReason).toBe("completed");
  });

  it("does not accept a build side effect as payment", async () => {
    // run_command touching only .tsbuildinfo is excluded by the progress
    // tracker. The debt counter inherits that decision instead of repeating it.
    const result = await runTurn({
      adapters: [breaker(), buildOnly()],
      script: [
        breakerCall("c1", "a.ts"),
        breakerCall("c2", "b.ts"),
        call("c3", '{"command":"tsc -b"}', "run_command"),
        breakerCall("c4", "c.ts"),
      ],
      stagnation: { maxFailedCallsSinceMutation: 3 },
    });
    expect(result.stopReason).toBe("budget_stagnation");
    expect(result.detail).toContain("3 failed tool calls since the last verified mutation");
  });

  it("does not accept a read-only success as payment", async () => {
    const result = await runTurn({
      adapters: [breaker(), reader()],
      script: [
        breakerCall("c1", "a.ts"),
        breakerCall("c2", "b.ts"),
        call("c3", '{"path":"notes.md"}'),
        breakerCall("c4", "c.ts"),
      ],
      stagnation: { maxFailedCallsSinceMutation: 3 },
    });
    expect(result.stopReason).toBe("budget_stagnation");
  });

  it("leaves the turn alone when the ceiling is not armed", async () => {
    const result = await runTurn({
      adapter: breaker(),
      script: [
        breakerCall("c1", "a.ts"),
        breakerCall("c2", "b.ts"),
        breakerCall("c3", "c.ts"),
      ],
    });
    expect(result.stopReason).toBe("completed");
  });

  it("gives every new turn a fresh budget", async () => {
    // A budget that survived a human message would punish the second request
    // for the first one's failures. The orchestrator is reused deliberately.
    const script: ChatMessage[] = [
      breakerCall("c1", "a.ts"),
      breakerCall("c2", "b.ts"),
      breakerCall("c3", "c.ts"),
    ];
    const generate: GenerateFn = async () => {
      const message = script.shift() ?? { role: "assistant", content: "done" };
      return { message, finishReason: message.tool_calls ? "tool_calls" : "stop" };
    };
    const orchestrator = new TurnOrchestrator({
      generate,
      tools: [breaker()],
      transcript: new Transcript(),
      systemMessage: "system",
      policy: ALLOW_MUTATIONS,
      stagnation: { maxFailedCallsSinceMutation: 2 },
    });
    const first = await orchestrator.runTurn("work");
    expect(first.stopReason).toBe("budget_stagnation");
    // One failure is left in the script: under a leaked budget it would be the
    // third strike and stop the turn immediately.
    const second = await orchestrator.runTurn("try again");
    expect(second.stopReason).toBe("completed");
  });
});
