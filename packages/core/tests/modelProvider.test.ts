import { describe, expect, it } from "vitest";
import { resolveProfile, validateConfig } from "../src/config.js";

const unsupportedMessage = "this profile uses a provider LocalHarness no longer supports";

const localProfile = {
  model: { apiBase: "http://127.0.0.1:8080/v1", model: "local-model" },
};

const legacyProviderProfile = {
  model: {
    provider: "anthropic",
    model: "claude-opus-5-5",
    apiKeyEnv: "ANTHROPIC_API_KEY",
  },
};

describe("model.provider", () => {
  it("supports only openai and reports the retired provider clearly", () => {
    expect(validateConfig({}).model.provider).toBeUndefined();
    expect(validateConfig({ model: { provider: "openai" } }).model.provider).toBe("openai");
    expect(() => validateConfig({ model: { provider: "gemini" } })).toThrow(/provider/);
    expect(() => validateConfig(legacyProviderProfile)).toThrow(unsupportedMessage);
    expect(() => validateConfig({ model: { provider: "anthropic" } })).toThrow(unsupportedMessage);
  });

  it("loads a normal profile beside an inactive Anthropic profile and retired delegation keys", () => {
    const document = {
      profiles: {
        local: {
          ...localProfile,
          delegate: { profiles: ["legacy"], maxCalls: "old" },
          tools: { delegationPolicy: "not-a-current-policy" },
        },
        legacy: legacyProviderProfile,
      },
    };

    const resolved = resolveProfile(document, "local");
    expect(resolved.name).toBe("local");
    expect(resolved.config.model.apiBase).toBe(localProfile.model.apiBase);
    expect(resolved.config).not.toHaveProperty("delegate");
    expect(resolved.config.tools).not.toHaveProperty("delegationPolicy");
    expect(resolved.config.retiredKeys).toEqual(
      expect.arrayContaining(["delegate", "tools.delegationPolicy"]),
    );
  });

  it("rejects the Anthropic profile only when it is selected", () => {
    const document = {
      defaultProfile: "local",
      profiles: { local: localProfile, legacy: legacyProviderProfile },
    };
    expect(resolveProfile(document).name).toBe("local");
    expect(() => resolveProfile(document, "legacy")).toThrow(unsupportedMessage);
    expect(() => resolveProfile({ ...document, defaultProfile: "legacy" })).toThrow(unsupportedMessage);
  });

  it("does not defer unrelated validation errors in inactive profiles", () => {
    const document = {
      profiles: {
        local: localProfile,
        broken: { tools: { webPolicy: "not-a-policy" } },
      },
    };
    expect(() => resolveProfile(document, "local")).toThrow(/profile "broken"/);
  });
});
