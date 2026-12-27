import { describe, expect, it } from "vitest";
import { DEFAULT_BUDGET, LoopBudget } from "../src/budget.js";

describe("LoopBudget defaults", () => {
  it("keeps a bounded but increased allowance for identical calls", () => {
    expect(DEFAULT_BUDGET.stopAfterRepeatedFailure).toBe(20);
    expect(DEFAULT_BUDGET.maxIdenticalCalls).toBe(20);
    const budget = new LoopBudget();
    const args = JSON.stringify({ path: "stable.ts" });

    for (let call = 1; call <= 20; call++) {
      expect(budget.checkBeforeCall("read_file", args), `call ${call}`).toBeNull();
      budget.recordOutcome(true);
    }
    expect(budget.checkBeforeCall("read_file", args)).toMatchObject({
      reason: "budget_identical_calls",
    });
  });

  // The within-generation duplicate collapse has always been insensitive to
  // property order; this breaker compared serialized text, so re-emitting the
  // same call with its keys swapped reset the very counter that exists to
  // notice the repetition. No adapter can observe key order.
  it("treats reordered arguments as the same call", () => {
    const budget = new LoopBudget({ maxIdenticalCalls: 6 });
    for (let call = 1; call <= 6; call++) {
      const args =
        call % 2 === 0
          ? '{"path":"a.ts","start":1}'
          : '{"start":1,"path":"a.ts"}';
      expect(budget.checkBeforeCall("read_file", args), `call ${call}`).toBeNull();
      budget.recordOutcome(true);
    }
    expect(
      budget.checkBeforeCall("read_file", '{"path":"a.ts","start":1}'),
    ).toMatchObject({ reason: "budget_identical_calls" });
  });

  it("keeps genuinely different arguments apart", () => {
    const budget = new LoopBudget();
    for (let call = 1; call <= 10; call++) {
      expect(
        budget.checkBeforeCall("read_file", `{"path":"file${call}.ts"}`),
        `call ${call}`,
      ).toBeNull();
      budget.recordOutcome(true);
    }
  });

  it("allows recovery attempts before stopping a genuine failure streak", () => {
    const budget = new LoopBudget();

    for (let attempt = 1; attempt < DEFAULT_BUDGET.stopAfterRepeatedFailure; attempt++) {
      expect(budget.recordOutcome(false), `attempt ${attempt}`).toBeNull();
    }
    expect(budget.recordOutcome(false)).toEqual({
      reason: "budget_repeated_failures",
      detail:
        "20 consecutive tool failures (stopAfterRepeatedFailure=20)",
    });
  });

  // Recorded runs: a codebase-analysis turn died at 24 successful, distinct,
  // non-repeated reads; a feature turn died at 65 reads after
  // eight successful patches. Counting calls is not detecting a loop.
  it("never stops a turn for the number of distinct calls it makes", () => {
    const budget = new LoopBudget();
    for (let call = 1; call <= 2_000; call++) {
      const readonly = call % 3 !== 0;
      const violation = budget.checkBeforeCall(
        readonly ? "read_file" : "edit_file",
        JSON.stringify({ path: `f${call}.ts` }),
        readonly,
      );
      expect(violation, `call ${call}`).toBeNull();
      budget.recordOutcome(true, !readonly);
    }
  });

  it("charges an unknown tool like any other call, with no depth to run out of", () => {
    const budget = new LoopBudget();
    for (let call = 1; call <= 200; call++) {
      expect(budget.checkBeforeCall("unknown_tool", JSON.stringify({ n: call }))).toBeNull();
      budget.recordOutcome(true);
    }
  });

  // It used to end the turn at the first repetition, whatever
  // maxIdenticalCalls said: three turns in five of one run closed that way.
  it("refuses an identical retry of a failed call without stopping the turn", () => {
    const budget = new LoopBudget();
    const args = JSON.stringify({ path: "missing.ts" });
    const failure = { code: "ENOENT", message: "no such file: missing.ts" };

    expect(budget.checkBeforeCall("read_file", args)).toBeNull();
    expect(budget.recordOutcome(false, false, { failure })).toBeNull();

    const first = budget.checkBeforeCall("read_file", args);
    expect(first).toEqual({ refusal: "identical_failed_call", original: failure, repeats: 1 });
    // The refusal is itself a failed call; it must not replace what the real
    // attempt reported.
    expect(budget.recordOutcome(false)).toBeNull();
    expect(budget.checkBeforeCall("read_file", args)).toEqual({
      refusal: "identical_failed_call",
      original: failure,
      repeats: 2,
    });
  });

  it("ends a failed call that never changes at the identical-call ceiling", () => {
    const budget = new LoopBudget({ maxIdenticalCalls: 3, stopAfterRepeatedFailure: 50 });
    const args = JSON.stringify({ path: "missing.ts" });

    expect(budget.checkBeforeCall("read_file", args)).toBeNull();
    budget.recordOutcome(false);
    for (const attempt of [2, 3]) {
      expect(budget.checkBeforeCall("read_file", args), `attempt ${attempt}`).toMatchObject({
        refusal: "identical_failed_call",
      });
      budget.recordOutcome(false);
    }
    expect(budget.checkBeforeCall("read_file", args)).toMatchObject({
      reason: "budget_identical_calls",
    });
  });

  it("counts refused retries towards the consecutive-failure stop", () => {
    const budget = new LoopBudget({ stopAfterRepeatedFailure: 3, maxIdenticalCalls: 50 });
    const args = JSON.stringify({ path: "missing.ts" });

    budget.checkBeforeCall("read_file", args);
    expect(budget.recordOutcome(false)).toBeNull();
    budget.checkBeforeCall("read_file", args);
    expect(budget.recordOutcome(false)).toBeNull();
    budget.checkBeforeCall("read_file", args);
    expect(budget.recordOutcome(false)).toMatchObject({ reason: "budget_repeated_failures" });
  });

  it("runs the failed call again once the workspace has changed", () => {
    const budget = new LoopBudget();
    const args = JSON.stringify({ path: "generated.ts" });

    expect(budget.checkBeforeCall("read_file", args, true)).toBeNull();
    budget.recordOutcome(false);
    expect(budget.checkBeforeCall("edit_file", '{"patch":"fix"}')).toBeNull();
    budget.recordOutcome(true, true);
    expect(budget.checkBeforeCall("read_file", args, true)).toBeNull();
  });

  // Refusing is a claim that the call would fail the same way. Of a command
  // that is not the host's to make: a build killed at its timeout passes on
  // the second run, a server that was down is up.
  describe("calls that reach outside the workspace", () => {
    const build = JSON.stringify({ command: "npm run build" });
    const EXTERNAL = true;

    it("runs a failed command again instead of refusing it", () => {
      const budget = new LoopBudget();

      expect(budget.checkBeforeCall("run_command", build, false, EXTERNAL)).toBeNull();
      budget.recordOutcome(false, false, { failure: { code: "TIMEOUT", message: "killed" } });
      expect(budget.checkBeforeCall("run_command", build, false, EXTERNAL)).toBeNull();
    });

    it("still ends a command repeated past the identical-call ceiling", () => {
      const budget = new LoopBudget({ maxIdenticalCalls: 3, stopAfterRepeatedFailure: 50 });

      for (const attempt of [1, 2, 3]) {
        expect(budget.checkBeforeCall("run_command", build, false, EXTERNAL), `attempt ${attempt}`).toBeNull();
        budget.recordOutcome(false);
      }
      expect(budget.checkBeforeCall("run_command", build, false, EXTERNAL)).toMatchObject({
        reason: "budget_identical_calls",
      });
    });

    // await_process_output caps one wait at two minutes and tells the model to
    // re-arm it: the same call again is the intended use, not a loop.
    it("does not count re-arming a watch on a running process as a repeated call", () => {
      const budget = new LoopBudget({ maxIdenticalCalls: 3 });
      const watch = JSON.stringify({ id: "proc-1", timeout_ms: 120_000 });

      for (let wait = 1; wait <= 10; wait++) {
        expect(budget.checkBeforeCall("await_process_output", watch, true, EXTERNAL), `wait ${wait}`).toBeNull();
        budget.recordOutcome(true);
      }
    });

    it("still counts failed commands towards the consecutive-failure stop", () => {
      const budget = new LoopBudget({ stopAfterRepeatedFailure: 2, maxIdenticalCalls: 50 });

      budget.checkBeforeCall("run_command", build, false, EXTERNAL);
      expect(budget.recordOutcome(false)).toBeNull();
      budget.checkBeforeCall("run_command", build, false, EXTERNAL);
      expect(budget.recordOutcome(false)).toMatchObject({ reason: "budget_repeated_failures" });
    });

    // `npm install` changes nothing the footprint tracks, and the patch that
    // could not find its lines may find them once a formatter has run.
    it("forgets earlier failures once a command has run, whatever it reported", () => {
      const budget = new LoopBudget();
      const patch = JSON.stringify({ patch: "same" });

      expect(budget.checkBeforeCall("edit_file", patch)).toBeNull();
      budget.recordOutcome(false);
      expect(budget.checkBeforeCall("edit_file", patch)).toMatchObject({
        refusal: "identical_failed_call",
      });
      budget.recordOutcome(false);

      budget.checkBeforeCall("run_command", '{"command":"npm install"}', false, EXTERNAL);
      budget.recordOutcome(true, false);
      expect(budget.checkBeforeCall("edit_file", patch)).toBeNull();
    });

    it("forgets earlier failures when a failed call reports changed paths", () => {
      const budget = new LoopBudget();
      const read = JSON.stringify({ path: "dist/out.js" });

      expect(budget.checkBeforeCall("read_file", read, true)).toBeNull();
      budget.recordOutcome(false);
      // A local tool that failed halfway: the workspace may have moved.
      budget.checkBeforeCall("edit_file", '{"patch":"half"}');
      budget.recordOutcome(false, false, { pathsChanged: true });
      expect(budget.checkBeforeCall("read_file", read, true)).toBeNull();
    });
  });

  it("allows the same readonly call after a verified workspace mutation", () => {
    const budget = new LoopBudget();
    const readArgs = JSON.stringify({ path: "changed.ts" });

    expect(budget.checkBeforeCall("read_file", readArgs)).toBeNull();
    expect(budget.recordOutcome(true)).toBeNull();
    expect(budget.checkBeforeCall("edit_file", '{"patch":"change"}')).toBeNull();
    expect(budget.recordOutcome(true, true)).toBeNull();
    expect(budget.checkBeforeCall("read_file", readArgs)).toBeNull();
  });
});
