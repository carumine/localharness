/**
 * The `web:` section only controls private-network access. Fetch limits are
 * fixed constants; an old `web.fetch` section is retired and reported instead
 * of being validated or silently changing the transport behavior.
 */

import { describe, expect, it } from "vitest";
import { ConfigError, DEFAULT_CONFIG, validateConfig } from "../src/config.js";

const web = (body: Record<string, unknown>) =>
  validateConfig({ web: body }).web;

describe("web section", () => {
  it("needs nothing written: an absent section takes the defaults", () => {
    expect(validateConfig({}).web).toEqual({ allowPrivateNetwork: false });
    expect(validateConfig({}).web).toEqual(DEFAULT_CONFIG.web);
  });

  it("keeps private addresses blocked unless asked otherwise", () => {
    expect(web({})?.allowPrivateNetwork).toBe(false);
    expect(web({ allowPrivateNetwork: true })?.allowPrivateNetwork).toBe(true);
  });

  it("loads old fetch limits without validating them and reports the key", () => {
    const config = validateConfig({
      web: { fetch: { maxBytes: 1, timeoutMs: "old", maxRedirects: 50 } },
    });
    expect(config.web).toEqual(DEFAULT_CONFIG.web);
    expect(config.retiredKeys).toEqual(["web.fetch"]);
  });

  it("rejects an unknown current key rather than ignoring a typo", () => {
    expect(() => web({ allowPrivateNetworks: true })).toThrow(ConfigError);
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
