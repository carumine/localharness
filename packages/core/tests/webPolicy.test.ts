/**
 * tools.webPolicy (found by a security review): the web tools were always
 * offered and admitted without asking, so a model could put workspace code in
 * a web_search. `deny` keeps them out of the catalogue (host/tools.ts), `ask`
 * confirms each call; `allow`, the default, is the old behaviour.
 *
 * Also the two model keys of the same review: requireListedModel and
 * unreachableHint.
 */

import { describe, expect, it } from "vitest";
import type { ToolSpec } from "@localharness/protocol";
import { ConfigError, policyFromConfig, validateConfig } from "../src/config.js";

const network = (name: string): ToolSpec => ({
  name,
  description: name,
  parameters: { type: "object", properties: {} },
  readonly: true,
  category: "network",
});

const rule = async (tools: Record<string, unknown>, name: string) =>
  policyFromConfig(validateConfig({ tools }).tools)({ id: "c1", name, arguments: {} }, network(name));

describe("tools.webPolicy", () => {
  it("allows the web tools by default, with the reason they always had", async () => {
    expect(validateConfig({}).tools.webPolicy).toBe("allow");
    for (const name of ["web_search", "web_fetch"]) {
      expect(await rule({}, name)).toEqual({ ruling: "allowed", reason: "network tool" });
    }
  });

  it("denies the web tools with deny", async () => {
    for (const name of ["web_search", "web_fetch"]) {
      expect(await rule({ webPolicy: "deny" }, name)).toEqual({ ruling: "denied", reason: "tools.webPolicy=deny" });
    }
  });

  it("asks before a web call with ask, whatever the other policies say", async () => {
    const tools = { webPolicy: "ask", fileWritesPolicy: "allow", terminalPolicy: "allow", mcpPolicy: "allow" };
    expect(await rule(tools, "web_search")).toEqual({
      ruling: "needs_confirmation",
      reason: "tools.webPolicy=ask",
    });
  });

  it("can disable search while allowing fetch without confirmation", async () => {
    const tools = { webPolicy: "allow", webSearchPolicy: "deny", webFetchPolicy: "allow" };
    const validated = validateConfig({ tools }).tools;
    expect(validated.webSearchPolicy).toBe("deny");
    expect(validated.webFetchPolicy).toBe("allow");
    expect(await rule(tools, "web_search")).toEqual({
      ruling: "denied",
      reason: "tools.webSearchPolicy=deny",
    });
    expect(await rule(tools, "web_fetch")).toEqual({ ruling: "allowed", reason: "network tool" });
  });

  it("keeps webPolicy deny as a global barrier", async () => {
    const tools = { webPolicy: "deny", webSearchPolicy: "allow", webFetchPolicy: "allow" };
    for (const name of ["web_search", "web_fetch"]) {
      expect(await rule(tools, name)).toEqual({ ruling: "denied", reason: "tools.webPolicy=deny" });
    }
  });

  it("rejects an unknown value, and points networkPolicy at it", () => {
    expect(() => validateConfig({ tools: { webPolicy: "blocked" } })).toThrow(ConfigError);
    expect(() => validateConfig({ tools: { networkPolicy: "deny" } })).toThrow(/tools\.webPolicy/);
  });
});

describe("model.requireListedModel and model.unreachableHint", () => {
  it("are absent by default", () => {
    const model = validateConfig({}).model;
    expect(model).not.toHaveProperty("requireListedModel");
    expect(model).not.toHaveProperty("unreachableHint");
  });

  it("are read when set", () => {
    const model = validateConfig({
      model: { model: "coder-model", requireListedModel: true, unreachableHint: " Start the model server first. " },
    }).model;
    expect(model.requireListedModel).toBe(true);
    expect(model.unreachableHint).toBe("Start the model server first.");
  });

  it("takes an empty hint as no hint", () => {
    expect(validateConfig({ model: { unreachableHint: "" } }).model).not.toHaveProperty("unreachableHint");
  });

  it("needs a model name to require", () => {
    expect(() => validateConfig({ model: { requireListedModel: true } })).toThrow(/needs "model.model"/);
    expect(() => validateConfig({ model: { model: "m", requireListedModel: "yes" } })).toThrow(ConfigError);
  });

  it("bounds the hint", () => {
    expect(() => validateConfig({ model: { unreachableHint: "x".repeat(301) } })).toThrow(/at most 300/);
  });
});
