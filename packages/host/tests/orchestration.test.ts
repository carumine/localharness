import { describe, expect, it } from "vitest";
import {
  DEFAULT_CONFIG,
  DEFAULT_TAIL_REMINDER,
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
    // An empty environment: the credential values of the real one would end
    // up in this object (and in a failure diff).
    const options = profileOrchestratorOptions(base, () => 65_536, {});

    expect(options).toEqual({
      // Off by default: the digest cost ~2,100 bytes on every
      // generation for a benefit that was never measurable, and the
      // architectural premise (Gemma's sliding window) left with the model.
      tailReminder: undefined,
      maxMalformedToolCallRetries: base.editing.malformedToolCallRetries,
      maxDegenerateOutputRetries: 1,
      maxProviderRetries: 1,
      maxToolCallsPerGeneration: base.agent.maxToolCallsPerGeneration,
      contextEpoch: undefined,
      // On by default: no profile has to ask for one tool result not to take
      // more than a fifth of the window.
      toolResultContextShare: 0.2,
      getContextSize: expect.any(Function),
      budget: base.agent,
      turnCost: base.agent.turnCost,
      // Exact reasoning for a rebuild: on, from the environment, never a key.
      reasoningReplay: {},
    });
    expect(options.getContextSize?.()).toBe(65_536);
  });

  it("carries the digest only when the profile switches it back on", () => {
    // It stays switchable for anyone serving a model with an aggressive
    // sliding window: that premise makes the spend sensible again.
    const base = config();
    base.agent.reanchorPolicy = true;
    expect(profileOrchestratorOptions(base, () => undefined).tailReminder).toBe(
      DEFAULT_TAIL_REMINDER,
    );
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

  it("arms the progress checkpoint only from the profile", () => {
    const base = config();
    const disarmed = profileOrchestratorOptions(base, () => undefined);
    expect(disarmed).not.toHaveProperty("maxReadOnlyCallsBeforeProgressNudge");
    expect(disarmed).not.toHaveProperty("maxProgressNudges");

    base.agent.progressNudge = { afterReadOnlyCalls: 40, maxNudges: 1 };
    const armed = profileOrchestratorOptions(base, () => undefined);
    expect(armed.maxReadOnlyCallsBeforeProgressNudge).toBe(40);
    expect(armed.maxProgressNudges).toBe(1);
  });

  it("carries an opt-in context epoch policy through unchanged", () => {
    const base = config();
    base.agent.contextEpoch = {
      triggerRatio: 0.9,
      minimumReclaimBytes: 4096,
      minimumGeneration: 3,
      minimumGenerationGap: 6,
    };

    expect(
      profileOrchestratorOptions(base, () => undefined).contextEpoch,
    ).toEqual(base.agent.contextEpoch);
  });

  it("carries an opt-in tool routing allowlist through unchanged", () => {
    const base = config();
    base.agent.toolRouting = { include: ["read_file", "search_text"] };
    expect(
      profileOrchestratorOptions(base, () => undefined).toolRouting,
    ).toEqual({ include: ["read_file", "search_text"] });
  });

  it("leaves tool routing undefined when the profile does not enable it", () => {
    const base = config();
    expect(base.agent.toolRouting).toBeUndefined();
    expect(
      profileOrchestratorOptions(base, () => undefined).toolRouting,
    ).toBeUndefined();
  });

  // The same validated document must reach the orchestrator options that every
  // host spreads, so CLI, web and editor advertise the identical catalog.
  it("propagates a validated routing profile to the orchestrator options", () => {
    const enabled = validateConfig({
      agent: { toolRouting: { enabled: true, include: ["read_file"] } },
    });
    expect(
      profileOrchestratorOptions(enabled, () => undefined).toolRouting,
    ).toEqual({ include: ["read_file"] });

    const disabled = validateConfig({
      agent: { toolRouting: { enabled: false, include: ["read_file"] } },
    });
    expect(
      profileOrchestratorOptions(disabled, () => undefined).toolRouting,
    ).toBeUndefined();
  });

  it("drops the tail reminder when re-anchoring is disabled", () => {
    const base = config();
    base.agent.reanchorPolicy = false;

    expect(profileOrchestratorOptions(base, () => undefined).tailReminder).toBe(
      undefined,
    );
  });

  it("reads the context size at every call, not once at construction", () => {
    let probed: number | undefined;
    const options = profileOrchestratorOptions(config(), () => probed);

    expect(options.getContextSize?.()).toBe(undefined);
    probed = 32_768;
    expect(options.getContextSize?.()).toBe(32_768);
  });
});
