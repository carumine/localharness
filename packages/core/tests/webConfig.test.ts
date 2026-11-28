/**
 * The `web:` section only tunes limits — the web tools are always on — so its
 * validation is tested for what it REFUSES: a typo, a limit outside the sane
 * band, and the two settings an older profile may still carry.
 */

import { describe, expect, it } from "vitest";
import { ConfigError, DEFAULT_CONFIG, validateConfig } from "../src/config.js";

const web = (body: Record<string, unknown>) =>
  validateConfig({ web: body }).web;

describe("web section", () => {
  it("needs nothing written: an absent section takes the defaults", () => {
    expect(validateConfig({}).web).toEqual({
      allowPrivateNetwork: false,
      fetch: { maxBytes: 2_097_152, timeoutMs: 15_000, maxRedirects: 3 },
    });
    expect(validateConfig({}).web).toEqual(DEFAULT_CONFIG.web);
  });

  it("defaults the limits an explicit section leaves out", () => {
    expect(web({})).toEqual(DEFAULT_CONFIG.web);
    expect(web({ fetch: { timeoutMs: 5_000 } })?.fetch).toEqual({
      maxBytes: 2_097_152,
      timeoutMs: 5_000,
      maxRedirects: 3,
    });
  });

  it("keeps private addresses blocked unless asked otherwise", () => {
    expect(web({})?.allowPrivateNetwork).toBe(false);
    expect(web({ allowPrivateNetwork: true })?.allowPrivateNetwork).toBe(true);
  });

  it("rejects an unknown key rather than ignoring a typo", () => {
    expect(() => web({ allowPrivateNetworks: true })).toThrow(ConfigError);
    expect(() => web({ fetch: { maxByte: 1_024 } })).toThrow(ConfigError);
    expect(() => validateConfig({ web: "on" })).toThrow(ConfigError);
  });

  it("tells a profile that still names a search service to drop it", () => {
    // Not "unknown key": that reads like a typo, and the user would go
    // looking for the right spelling of a section that no longer exists.
    expect(() =>
      web({ search: { backend: "searxng", endpoint: "http://127.0.0.1:8888" } }),
    ).toThrow(/"web.search" was removed: web_search needs no backend/);
    expect(() => web({ search: {} })).toThrow(ConfigError);
  });

  it("clamps the limits to a sane band instead of trusting the number", () => {
    expect(() => web({ fetch: { maxBytes: 1 } })).toThrow(ConfigError);
    expect(() => web({ fetch: { maxBytes: 999_999_999 } })).toThrow(ConfigError);
    expect(() => web({ fetch: { timeoutMs: 10 } })).toThrow(ConfigError);
    expect(() => web({ fetch: { maxRedirects: 50 } })).toThrow(ConfigError);
  });
});

describe("networkPolicy", () => {
  it("is gone: the web tools are admitted without a policy", () => {
    expect(validateConfig({}).tools).not.toHaveProperty("networkPolicy");
  });

  it("tells a profile that still sets it to delete the line", () => {
    // Above all for `deny`: accepted and ignored, it would be a file that
    // says the network is off while the model searches.
    for (const value of ["ask", "allow", "deny"]) {
      expect(() => validateConfig({ tools: { networkPolicy: value } })).toThrow(
        /"tools.networkPolicy" was removed/,
      );
    }
  });

  it("still rejects a typo in the tools section", () => {
    expect(() => validateConfig({ tools: { terminalPolciy: "allow" } })).toThrow(
      ConfigError,
    );
    expect(() => validateConfig({ tools: "all" })).toThrow(ConfigError);
  });
});
