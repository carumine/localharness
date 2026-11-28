import { describe, expect, it } from "vitest";
import { RecoveryAllowance } from "../src/turn/recovery.js";

describe("RecoveryAllowance", () => {
  it("numbers the attempts it hands out, so the transcript can report them", () => {
    const allowance = new RecoveryAllowance({ malformed_tool_call: 3 });

    expect(allowance.take("malformed_tool_call")).toBe(1);
    expect(allowance.take("malformed_tool_call")).toBe(2);
    expect(allowance.take("malformed_tool_call")).toBe(3);
    expect(allowance.take("malformed_tool_call")).toBeUndefined();
  });

  // A `max*` option the host did not pass counted as zero: an unconfigured
  // recovery path must never activate.
  it("treats a missing limit as zero", () => {
    const allowance = new RecoveryAllowance({});

    expect(allowance.take("degenerate_output")).toBeUndefined();
    expect(allowance.used("degenerate_output")).toBe(0);
  });

  it("keeps the reasons independent of each other", () => {
    const allowance = new RecoveryAllowance({
      degenerate_output: 1,
      inspection_progress: 2,
    });

    expect(allowance.take("degenerate_output")).toBe(1);
    expect(allowance.take("degenerate_output")).toBeUndefined();
    // One path's exhausted allowance does not touch the others.
    expect(allowance.take("inspection_progress")).toBe(1);
    expect(allowance.take("inspection_progress")).toBe(2);
  });

  // degenerate_output counts collapses IN A ROW: a productive iteration must
  // restore the full allowance, otherwise a long turn would stop because of
  // scattered failures rather than because it is stuck.
  it("restores the full allowance on reset, for consecutive reasons", () => {
    const allowance = new RecoveryAllowance({ degenerate_output: 2 });

    expect(allowance.take("degenerate_output")).toBe(1);
    expect(allowance.take("degenerate_output")).toBe(2);
    expect(allowance.take("degenerate_output")).toBeUndefined();

    allowance.reset("degenerate_output");

    expect(allowance.used("degenerate_output")).toBe(0);
    expect(allowance.take("degenerate_output")).toBe(1);
  });

  it("does not resurrect an exhausted reason when another one is reset", () => {
    const allowance = new RecoveryAllowance({
      degenerate_output: 1,
      budget_identical_call: 1,
    });
    allowance.take("degenerate_output");
    allowance.take("budget_identical_call");

    allowance.reset("degenerate_output");

    expect(allowance.take("budget_identical_call")).toBeUndefined();
  });
});
