import { describe, expect, it } from "vitest";
import {
  TURN_PHASE_TRANSITIONS,
  TurnPhaseMachine,
} from "../src/turn/stateMachine.js";

describe("TurnPhaseMachine", () => {
  it("accepts generation, verified tool execution and completion", () => {
    const turn = new TurnPhaseMachine();
    expect(turn.move("human_input")).toBe("generating");
    expect(turn.move("provider_message")).toBe("evaluating");
    expect(turn.move("tool_batch")).toBe("executing");
    expect(turn.move("next_generation")).toBe("generating");
    expect(turn.move("provider_message")).toBe("evaluating");
    expect(turn.move("stop")).toBe("stopped");
  });

  it("defines recovery from every phase where the orchestrator spends one", () => {
    const sources = TURN_PHASE_TRANSITIONS
      .filter((transition) => transition.event === "recovery")
      .map((transition) => transition.from)
      .sort();
    expect(sources).toEqual(["evaluating", "executing", "generating"]);
  });

  it("rejects a tool batch before a provider message", () => {
    const turn = new TurnPhaseMachine();
    turn.move("human_input");
    expect(() => turn.move("tool_batch")).toThrow(
      "invalid turn transition: generating --tool_batch--> ?",
    );
  });
});
