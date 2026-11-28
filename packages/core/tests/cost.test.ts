import { describe, expect, it } from "vitest";
import {
  COST_STOP_TOKENS,
  COST_WARN_TOKENS,
  DEFAULT_TURN_COST,
  TurnCost,
} from "../src/turn/cost.js";

const usage = (promptTokens: number) => ({ promptTokens }) as never;

/**
 * The stop is disarmed by default: the tests on the
 * measured threshold therefore go through a TurnCost that arms it explicitly,
 * which is also what you get by writing `agent.turnCost.stopTokens: 500000`.
 */
const armed = () =>
  new TurnCost({ warnTokens: COST_WARN_TOKENS, stopTokens: COST_STOP_TOKENS });

describe("turn cost", () => {
  it("sums the prompt tokens of every generation", () => {
    const cost = new TurnCost();
    cost.add(usage(1_000));
    cost.add(usage(2_500));
    expect(cost.spent).toBe(3_500);
  });

  it("ignores missing or nonsensical metrics instead of guessing", () => {
    const cost = new TurnCost();
    cost.add(undefined);
    cost.add({} as never);
    cost.add(usage(-5));
    cost.add({ promptTokens: Number.NaN } as never);
    expect(cost.spent).toBe(0);
    expect(cost.pressure()).toBe("none");
  });

  it("stays quiet while the turn costs what a successful turn costs", () => {
    const cost = new TurnCost();
    // The bench's median success costs 68k: it must see nothing.
    cost.add(usage(136_000));
    expect(cost.pressure()).toBe("none");
    expect(cost.exhausted()).toBeUndefined();
  });

  it("stops none of the measured successes, not even the most expensive", () => {
    // The five successes the first calibration (220k) would have killed. The
    // most expensive is 480,883: the threshold sits above them ALL, or the
    // guard buys compute time and pays for it in completed tasks.
    for (const misurato of [480_883, 338_160, 288_708, 275_997, 226_405]) {
      const cost = armed();
      cost.add(usage(misurato));
      expect(cost.pressure()).not.toBe("stop");
      expect(cost.exhausted()).toBeUndefined();
    }
  });

  it("reports the pressure without telling the model anything", () => {
    // The warning to the model was removed: it pushed towards
    // cutting corners, and whether an expensive turn is worth it is the user's
    // decision. The pressure stays observable by the host — that is what it is
    // for — but is no longer injected into the prompt.
    const cost = armed();
    cost.add(usage(COST_WARN_TOKENS));
    expect(cost.pressure()).toBe("warn");
    // The warning is not a stop: the turn continues.
    expect(cost.exhausted()).toBeUndefined();
  });

  it("stops the turn past the limit, and says so with the numbers", () => {
    const cost = armed();
    cost.add(usage(COST_STOP_TOKENS));
    expect(cost.pressure()).toBe("stop");
    const detail = cost.exhausted();
    expect(detail).toContain("500,000");
    expect(detail).toContain("not converging");
  });

  // The runaways no other guard terminated: on the bench they only ended
  // because the campaign timeout cancelled them, and that timeout does not
  // exist in real use. These are what the threshold must catch, WHEN armed.
  it("stops the runaways nothing else terminated", () => {
    for (const misurato of [835_873, 603_338, 576_320, 542_154, 521_814]) {
      const cost = armed();
      cost.add(usage(misurato));
      expect(cost.pressure()).toBe("stop");
    }
  });

  it("lets run the runaways that already have a terminator", () => {
    // At 250k a turn may be a runaway or it may be the Python benchmark task that
    // succeeds at 226k. The guard cannot tell them apart and must not try:
    // a loop is stopped by budget_identical_calls, a filled context by the
    // context guard. This is the last net, not the first.
    const cost = armed();
    cost.add(usage(250_000));
    expect(cost.pressure()).toBe("warn");
    expect(cost.exhausted()).toBeUndefined();
  });

  it("accepts custom thresholds, for engines with different costs", () => {
    const cost = new TurnCost({ warnTokens: 10, stopTokens: 20 });
    cost.add(usage(12));
    expect(cost.pressure()).toBe("warn");
    cost.add(usage(12));
    expect(cost.pressure()).toBe("stop");
  });
});

describe("the disarmed stop", () => {
  it("is the default: no spend, on its own, closes a turn", () => {
    expect(DEFAULT_TURN_COST.stopTokens).toBe(0);
    // The most expensive runaway measured, plus an order of magnitude.
    for (const speso of [500_000, 835_873, 8_358_730]) {
      const cost = new TurnCost();
      cost.add(usage(speso));
      expect(cost.pressure()).toBe("warn");
      expect(cost.exhausted()).toBeUndefined();
    }
  });

  it("with the stop disarmed the pressure is visible but stops nothing", () => {
    // This used to check that the warning did not promise an ending that would
    // never arrive. With the warning removed, the fact that matters remains:
    // nobody closes the turn, and whoever observes it knows.
    const cost = new TurnCost();
    cost.add(usage(COST_WARN_TOKENS));
    expect(cost.pressure()).toBe("warn");
    expect(cost.exhausted()).toBeUndefined();
  });

  it("treats a nonsensical threshold as disarmed too", () => {
    for (const stopTokens of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const cost = new TurnCost({ warnTokens: 10, stopTokens });
      cost.add(usage(1_000_000));
      expect(cost.pressure()).toBe("warn");
    }
  });
});
