import { describe, expect, it } from "vitest";
import {
  DEFAULT_CONFIG,
  type LocalHarnessConfig,
  validateConfig,
} from "@localharness/core";
import {
  profileOrchestratorOptions,
} from "../src/orchestration.js";

function config(overrides: Partial<LocalHarnessConfig> = {}): LocalHarnessConfig {
  return { ...structuredClone(DEFAULT_CONFIG), ...overrides };
}

describe("profileOrchestratorOptions", () => {
  it("derives every profile-driven option from the active config", () => {
    const base = config();
    const options = profileOrchestratorOptions(base, () => 65_536);

    expect(options).toEqual({
      maxMalformedToolCallRetries: base.editing.malformedToolCallRetries,
      maxDegenerateOutputRetries: 1,
      maxProviderRetries: 1,
      maxToolCallsPerGeneration: base.agent.maxToolCallsPerGeneration,
      // On by default: no profile has to ask for one tool result not to take
      // more than a fifth of the window.
      toolResultContextShare: 0.2,
      getContextSize: expect.any(Function),
      budget: base.agent,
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

  // The per-generation ceiling must reach CLI, web, editor and benchmark from
  // a single place: if it stays in the config and not in the options, every
  // host applies the default and the user's configuration has no effect.
  it("carries a custom per-generation ceiling through to the orchestrator", () => {
    const base = config();
    base.agent.maxToolCallsPerGeneration = 6;

    expect(
      profileOrchestratorOptions(base, () => undefined).maxToolCallsPerGeneration,
    ).toBe(6);
  });

  // The option once existed in core and the bench armed it, but no host
  // passed it: the guard aborted every loop and no turn ever retried.
  it("carries the degenerate-output retry allowance, zero included", () => {
    const base = config();
    base.agent.degenerateOutputRetries = 0;
    expect(
      profileOrchestratorOptions(base, () => undefined).maxDegenerateOutputRetries,
    ).toBe(0);

    base.agent.degenerateOutputRetries = 2;
    expect(
      profileOrchestratorOptions(base, () => undefined).maxDegenerateOutputRetries,
    ).toBe(2);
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
