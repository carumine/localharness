import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { validateConfig, type LocalHarnessConfig } from "@localharness/core";
import { composeHostTools } from "../src/tools.js";

const names = (tools: ReturnType<typeof composeHostTools>) => tools.map((tool) => tool.spec.name);

describe("client privacy in the host tool composition", () => {
  it("holds a workspace inside privacy.clientRoots to the client web rules", async () => {
    const root = await mkdtemp(join(tmpdir(), "lh-client-root-"));
    const workspace = join(root, "client", "app");
    const config: LocalHarnessConfig = {
      ...validateConfig({ privacy: { dataClass: "public" } }),
      clientRoots: [root],
    };

    const inside = names(composeHostTools({ workspaceRoot: workspace, config }));
    expect(inside).not.toContain("web_search");
    expect(inside).not.toContain("web_fetch");

    const outside = names(composeHostTools({ workspaceRoot: tmpdir(), config }));
    expect(outside).toEqual(expect.arrayContaining(["web_search", "web_fetch"]));

    const asking = { ...config, tools: { ...config.tools, webPolicy: "ask" as const } };
    expect(names(composeHostTools({ workspaceRoot: workspace, config: asking }))).toContain("web_search");
  });

  it("keeps the direct client web policy behavior", () => {
    const asking = validateConfig({ privacy: { dataClass: "client" }, tools: { webPolicy: "ask" } });
    expect(names(composeHostTools({ workspaceRoot: tmpdir(), config: asking }))).toContain("web_search");

    const denied = validateConfig({ privacy: { dataClass: "client" }, tools: { webPolicy: "deny" } });
    expect(names(composeHostTools({ workspaceRoot: tmpdir(), config: denied }))).not.toContain("web_search");
  });
});
