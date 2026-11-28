/**
 * The `storage:` section: absent, the validated config is exactly what it was
 * before the section existed; present, it is checked strictly.
 */

import { describe, expect, it } from "vitest";
import { validateConfig } from "../src/config/validate.js";

describe("storage config", () => {
  it("leaves a config without the section unchanged", () => {
    const config = validateConfig({ model: { apiBase: "http://127.0.0.1:8080" } });
    expect("storage" in config).toBe(false);
  });

  it("fills the missing fields with today's behaviour", () => {
    expect(validateConfig({ storage: { recording: "off" } }).storage).toEqual({
      recording: "off",
      encryption: "off",
    });
    expect(
      validateConfig({ storage: { encryption: "required", keyEnv: "LOCALHARNESS_STORAGE_KEY" } }).storage,
    ).toEqual({ recording: "on", encryption: "required", keyEnv: "LOCALHARNESS_STORAGE_KEY" });
  });

  it("rejects typos, unknown values, an empty section and a keyEnv without encryption", () => {
    expect(() => validateConfig({ storage: { recordng: "off" } })).toThrow();
    expect(() => validateConfig({ storage: { recording: "maybe" } })).toThrow(/off, on, ask/);
    expect(() => validateConfig({ storage: { encryption: "on" } })).toThrow(/off, required/);
    expect(() => validateConfig({ storage: {} })).toThrow(/at least one/);
    expect(() => validateConfig({ storage: { keyEnv: "X_KEY" } })).toThrow(/only meaningful/);
    expect(() => validateConfig({ storage: { encryption: "required", keyEnv: "not a name" } })).toThrow(
      /environment variable name/,
    );
  });
});
