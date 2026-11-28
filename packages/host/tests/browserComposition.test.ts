/**
 * The browser in the shared composition: offered only with a `browser:`
 * section, a host-owned manager and a policy that is not deny; after the
 * artifacts and before the host's own adapters; the prompt block only where
 * the tools are; one manager per profile section; workers never get it.
 */

import { describe, expect, it } from "vitest";
import { validateConfig, type LocalHarnessConfig } from "@localharness/core";
import { browserManagerFor } from "../src/browser.js";
import { sessionPromptOptions } from "../src/memory.js";
import { composeHostTools } from "../src/tools.js";

const BROWSER_TOOLS = [
  "browser_open",
  "browser_snapshot",
  "browser_click",
  "browser_type",
  "browser_select",
  "browser_upload",
  "browser_wait",
  "browser_logs",
  "browser_screenshot",
  "browser_report",
  "browser_close",
];

const names = (config: LocalHarnessConfig, withManager = true) => {
  const browserManager = withManager ? browserManagerFor(undefined, "/workspace", config) : undefined;
  return composeHostTools({ workspaceRoot: "/workspace", config, ...(browserManager ? { browserManager } : {}) }).map(
    (tool) => tool.spec.name,
  );
};

describe("browser tools in the composition", () => {
  it("are absent without the section, without a manager, and with browserPolicy deny", () => {
    expect(names(validateConfig({})).filter((name) => name.startsWith("browser_"))).toEqual([]);
    const enabled = validateConfig({ browser: { enabled: true } });
    expect(names(enabled, false).filter((name) => name.startsWith("browser_"))).toEqual([]);
    const denied = validateConfig({ browser: { enabled: true }, tools: { browserPolicy: "deny" } });
    expect(browserManagerFor(undefined, "/workspace", denied)).toBeUndefined();
    expect(names(denied).filter((name) => name.startsWith("browser_"))).toEqual([]);
  });

  it("are the eleven tools, after artifact_publish, all in the browser category", () => {
    const config = validateConfig({ browser: { enabled: true }, artifacts: { enabled: true } });
    const all = names(config);
    expect(all.filter((name) => name.startsWith("browser_"))).toEqual(BROWSER_TOOLS);
    expect(all.indexOf("browser_open")).toBe(all.indexOf("artifact_publish") + 1);
    const manager = browserManagerFor(undefined, "/workspace", config)!;
    const tools = composeHostTools({ workspaceRoot: "/workspace", config, browserManager: manager });
    for (const tool of tools.filter((candidate) => candidate.spec.name.startsWith("browser_"))) {
      expect(tool.spec.category).toBe("browser");
    }
    expect(tools.find((tool) => tool.spec.name === "browser_snapshot")?.spec.readonly).toBe(true);
    expect(tools.find((tool) => tool.spec.name === "browser_click")?.spec.readonly).toBe(false);
  });

  it("keeps one manager while the section is the same and replaces it when it changes", () => {
    const config = validateConfig({ browser: { enabled: true } });
    const first = browserManagerFor(undefined, "/workspace", config);
    expect(browserManagerFor(first, "/workspace", validateConfig({ browser: { enabled: true } }))).toBe(first);
    const changed = browserManagerFor(first, "/workspace", validateConfig({ browser: { enabled: true, headless: false } }));
    expect(changed).not.toBe(first);
    expect(browserManagerFor(changed, "/workspace", validateConfig({}))).toBeUndefined();
  });

  it("adds the prompt block only where the tools are offered", () => {
    const config = validateConfig({ browser: { enabled: true } });
    const context = { workspaceRoot: "/workspace" };
    const without = sessionPromptOptions({ config, context });
    const withTools = sessionPromptOptions({ config, context, browserTools: true });
    expect(without.systemMessage).not.toContain("[Browser tests.");
    expect(withTools.systemMessage).toContain("[Browser tests. Host instructions for the browser_* tools.]");
    expect(withTools.systemMessage).toContain("browser_type secret=<NAME>");
  });
});
