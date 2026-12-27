import { describe, expect, it } from "vitest";
import {
  DEFAULT_CONFIG,
  type LocalHarnessConfig,
  validateConfig,
} from "@localharness/core";
import {
  profileOrchestratorOptions,
} from "../src/orchestration.js";
import { TURN_GUARDS } from "../src/autotune.js";

function config(overrides: Partial<LocalHarnessConfig> = {}): LocalHarnessConfig {
  return { ...structuredClone(DEFAULT_CONFIG), ...overrides };
}

describe("profileOrchestratorOptions", () => {
  it("derives every profile-driven option from the active config", () => {
    const base = config();
    const options = profileOrchestratorOptions(base, () => 65_536);

    expect(options).toEqual({
      maxMalformedToolCallRetries: TURN_GUARDS.malformedToolCallRetries,
      maxDegenerateOutputRetries: TURN_GUARDS.degenerateOutputRetries,
      maxProviderRetries: TURN_GUARDS.providerRetries,
      maxToolCallsPerGeneration: TURN_GUARDS.maxToolCallsPerGeneration,
      // On by default: no profile has to ask for one tool result not to take
      // more than a fifth of the window.
      toolResultContextShare: TURN_GUARDS.toolResultContextShare,
      contextHandoff: { style: "compact" },
      getContextSize: expect.any(Function),
      budget: {
        stopAfterRepeatedFailure: TURN_GUARDS.stopAfterRepeatedFailure,
        maxIdenticalCalls: TURN_GUARDS.maxIdenticalCalls,
      },
      turnCost: base.agent.turnCost,
    });
    expect(options.getContextSize?.()).toBe(65_536);
  });

  it("does not derive a tail reminder from the profile", () => {
    const base = validateConfig({ agent: { reanchorPolicy: true } });
    expect(base.retiredKeys).toEqual(["agent.reanchorPolicy"]);
    const options = profileOrchestratorOptions(base, () => undefined);

    // The plan reminder is composed in core, not passed through these options.
    expect("tailReminder" in options).toBe(false);
  });

  // Same reason as the per-generation ceiling: if the spend thresholds stay in
  // the config and not in the options, re-arming the stop has no effect and
  // every host keeps running with the disarmed default.
  it("carries the turn cost limits through, armed or not", () => {
    const base = config();
    expect(
      profileOrchestratorOptions(base, () => undefined).turnCost,
    ).toEqual({ warnTokens: 150_000, stopTokens: 0 });

    base.agent.turnCost = { warnTokens: 150_000, stopTokens: 500_000 };
    expect(
      profileOrchestratorOptions(base, () => undefined).turnCost?.stopTokens,
    ).toBe(500_000);
  });

  // The old agent numbers remain valid configuration until part 3 removes the
  // sections, but they no longer tune a host turn.
  it("ignores a legacy per-generation ceiling", () => {
    const base = config();
    base.agent.maxToolCallsPerGeneration = 6;

    expect(
      profileOrchestratorOptions(base, () => undefined).maxToolCallsPerGeneration,
    ).toBe(TURN_GUARDS.maxToolCallsPerGeneration);
  });

  it("ignores legacy degenerate-output retry allowances, zero included", () => {
    const base = config();
    base.agent.degenerateOutputRetries = 0;
    expect(
      profileOrchestratorOptions(base, () => undefined).maxDegenerateOutputRetries,
    ).toBe(TURN_GUARDS.degenerateOutputRetries);

    base.agent.degenerateOutputRetries = 2;
    expect(
      profileOrchestratorOptions(base, () => undefined).maxDegenerateOutputRetries,
    ).toBe(TURN_GUARDS.degenerateOutputRetries);
  });

  // Retired profile keys are reported and ignored. Direct callers can still
  // construct orchestrator options with the runtime policy.
  it("reports retired routing profiles", () => {
    const enabled = validateConfig({
      agent: { toolRouting: { enabled: true, include: ["read_file"] } },
    });
    expect(enabled.retiredKeys).toEqual(["agent.toolRouting"]);

    const disabled = validateConfig({
      agent: { toolRouting: { enabled: false, include: ["read_file"] } },
    });
    expect(disabled.retiredKeys).toEqual(["agent.toolRouting"]);
  });

  it("reads the context size at every call, not once at construction", () => {
    let probed: number | undefined;
    const options = profileOrchestratorOptions(config(), () => probed);

    expect(options.getContextSize?.()).toBe(undefined);
    probed = 32_768;
    expect(options.getContextSize?.()).toBe(32_768);
  });
});
