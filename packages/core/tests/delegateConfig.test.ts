/**
 * The `delegate:` section decides which profiles the model may hand work to.
 * Absent means no worker; the host never picks one.
 */

import { describe, expect, it } from "vitest";
import { validateConfig } from "../src/config.js";

const delegate = (body: Record<string, unknown>) => validateConfig({ delegate: body }).delegate;

describe("delegate section", () => {
  it("is absent by default", () => {
    expect(validateConfig({}).delegate).toBeUndefined();
  });

  it("defaults the bounds around the named profiles, read-only", () => {
    expect(delegate({ profiles: ["glm", "qwen36", "glm"] })).toEqual({
      profiles: ["glm", "qwen36"],
      maxCalls: 4,
      maxGenerations: 24,
      timeoutMs: 1_200_000,
      allowWrites: false,
    });
  });

  it("refuses a section without profiles", () => {
    expect(() => delegate({})).toThrow(/will not pick a worker/);
    expect(() => delegate({ profiles: [] })).toThrow(/at least one profile/);
    expect(() => delegate({ profiles: [""] })).toThrow(/non-empty/);
  });

  it("bounds the budgets and rejects unknown keys", () => {
    expect(() => delegate({ profiles: ["a"], maxGenerations: 0 })).toThrow();
    expect(() => delegate({ profiles: ["a"], timeoutMs: 1 })).toThrow();
    expect(() => delegate({ profiles: ["a"], allowWrite: true })).toThrow();
    expect(delegate({ profiles: ["a"], allowWrites: true })?.allowWrites).toBe(true);
  });
});

describe("model.provider", () => {
  it("defaults to absent and accepts anthropic", () => {
    expect(validateConfig({}).model.provider).toBeUndefined();
    expect(
      validateConfig({ model: { provider: "anthropic", model: "claude-opus-5-5", apiKeyEnv: "ANTHROPIC_API_KEY" } }).model.provider,
    ).toBe("anthropic");
    // Without its own key variable a remote provider would fall back to
    // LOCALHARNESS_API_KEY or to ambient SDK credentials.
    expect(() => validateConfig({ model: { provider: "anthropic", model: "claude-opus-5-5" } })).toThrow(/apiKeyEnv/);
    expect(() => validateConfig({ model: { provider: "gemini" } })).toThrow();
  });
});
