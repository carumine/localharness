/**
 * delegate_task and consult_expert hand work, and workspace content, to another
 * model. They used to be admitted like a web search, always, even with every
 * policy at "deny" (found by a security review). Now they have their own
 * policy, tools.delegationPolicy, "ask" by default.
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

describe("tools.delegationPolicy", () => {
  it("asks by default for delegation and consultation", async () => {
    for (const name of ["delegate_task", "consult_expert"]) {
      expect(await rule({}, name)).toEqual({
        ruling: "needs_confirmation",
        reason: "tools.delegationPolicy=ask",
      });
    }
  });

  it("is honoured when set to deny, even though the tools are in the network category", async () => {
    expect((await rule({ delegationPolicy: "deny" }, "consult_expert")).ruling).toBe("denied");
    expect((await rule({ delegationPolicy: "allow" }, "delegate_task")).ruling).toBe("allowed");
  });

  it("is not lifted by the other policies", async () => {
    const all = { fileWritesPolicy: "allow", terminalPolicy: "allow", mcpPolicy: "allow" };
    expect((await rule(all, "consult_expert")).ruling).toBe("needs_confirmation");
  });

  it("leaves the web tools as they were", async () => {
    expect(await rule({ delegationPolicy: "deny" }, "web_search")).toEqual({
      ruling: "allowed",
      reason: "network tool",
    });
  });

  it("rejects an unknown value", () => {
    expect(() => validateConfig({ tools: { delegationPolicy: "always" } })).toThrow(ConfigError);
  });
});
