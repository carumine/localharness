/**
 * browser_report: the outcome is the host's, the verdict the model's; secrets
 * masked; HTML self-contained (no remote resource, at most 12 images); files
 * declared and verified on disk.
 */

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BrowserConfig } from "@localharness/core";
import type { RawExecution, ToolAdapter } from "@localharness/protocol";
import { SecretStore } from "../src/browser/secrets.js";
import { BrowserSessionManager } from "../src/browser/session.js";
import { createBrowserTools } from "../src/browser/tools.js";
import { el, ScriptedCdpBrowser, type FakeNode } from "./fixtures/scriptedCdpBrowser.js";

const APP = "http://localhost:4300/login";
const PASSWORD = "Fake-Report-Pass-77";

let workspace: string;
let fake: ScriptedCdpBrowser;
let manager: BrowserSessionManager;
let tools: Map<string, ToolAdapter>;

const config: BrowserConfig = {
  headless: true,
  allowedOrigins: ["loopback"],
  allowLiteralPasswords: false,
  ignoreHttpsErrors: false,
  outputDir: "artifacts/browser",
  snapshotMaxChars: 6_000,
  settleMs: 30,
  settleMaxMs: 500,
  idleCloseMs: 600_000,
  extraInteractive: [],
};

async function call(name: string, args: Record<string, unknown> = {}): Promise<RawExecution & { text: string }> {
  const raw = await tools.get(name)!.execute(args);
  return { ...raw, text: raw.observations.map((o) => o.message).join("\n") };
}

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), "lh-report-"));
  fake = new ScriptedCdpBrowser().route(APP, () => {
    const root: FakeNode = { id: 1, role: "RootWebArea", name: "Login", children: [] };
    root.children!.push(
      el(2, "textbox", "Password", { tag: "input", type: "password", value: "", supplement: "password" }),
      el(3, "button", "Enter", {
        onClick: (browser) => {
          root.children!.push(el(30, "alert", `Logged in with ${browser.find(2)?.value ?? ""}`));
          browser.consoleError(`debug ${browser.find(2)?.value ?? ""}`);
          void browser.request("POST", "http://localhost:4300/api/session", { status: 500 });
        },
      }),
    );
    return { title: "Login", root };
  });
  manager = new BrowserSessionManager({
    workspaceRoot: workspace,
    config,
    secrets: SecretStore.fromEntries([["E2E_PASSWORD", PASSWORD]]),
    locate: () => ({ path: "/fake/chrome", tried: [] }),
    launch: fake.launch,
  });
  tools = new Map(createBrowserTools(manager, { secretNames: ["E2E_PASSWORD"] }).map((tool) => [tool.spec.name, tool]));
  await call("browser_open", { url: APP });
});

afterEach(async () => {
  await manager.closeAll();
  await rm(workspace, { recursive: true, force: true });
});

describe("browser_report", () => {
  it("computes the outcome from the journal and flags a verdict that differs", async () => {
    const snap = await call("browser_snapshot");
    const ref = (label: string) => /\[(e\d+)\]/u.exec(snap.text.split("\n").find((line) => line.includes(label)) ?? "")![1]!;
    await call("browser_type", { ref: ref('"Password"'), secret: "E2E_PASSWORD" });
    await call("browser_click", { ref: ref('"Enter"') });
    await call("browser_wait", { request: "POST /api/session", check: "session created", timeout_ms: 100 });
    const report = await call("browser_report", { title: "Login", summary: "Logged in fine.", verdict: "passed" });
    expect(report.error).toBeUndefined();
    expect(report.text).toMatch(/^report: artifacts\/browser\/\d{8}-\d{4}-localhost-4300-login\/report\.md and .*report\.html/u);
    expect(report.text).toContain("outcome (host): failed — 1 step failed, 1 of 1 checks failed");
    expect(report.text).toContain("it differs from the host's outcome");
    expect(report.text.length).toBeLessThanOrEqual(600);
    expect(report.changedPaths.map((change) => change.path.split("/").pop())).toEqual(["report.md", "report.html"]);
    expect(await tools.get("browser_report")!.verify({}, report)).toMatchObject({ status: "success" });

    const md = await readFile(join(workspace, report.changedPaths[0]!.path), "utf8");
    const html = await readFile(join(workspace, report.changedPaths[1]!.path), "utf8");
    expect(md).toContain("> **The host's outcome (failed) differs from the model's verdict (passed).**");
    expect(md).toContain("**FAILED**: session created");
    expect(md).toContain("POST /api/session 500");
    for (const text of [md, html]) {
      expect(text).not.toContain(PASSWORD);
      expect(text).toContain("[secret:E2E_PASSWORD]");
    }
    // Self-contained: no remote resource, no script.
    expect(html).not.toMatch(/(?:src|href)\s*=\s*["']?(?:https?:)?\/\//iu);
    expect(html).not.toMatch(/<script|<link/iu);
    expect(html).toContain('src="data:image/jpeg;base64,');
    expect(Buffer.byteLength(html)).toBeLessThan(8 * 1024 * 1024);
  });

  it("passes only with no failed step and every check passed, and says when nothing was checked", async () => {
    const unchecked = await call("browser_report", { title: "Smoke", summary: "Opened.", verdict: "passed" });
    expect(unchecked.text).toContain("outcome (host): passed — no step failed, but no check was recorded");
    await call("browser_wait", { text: "Enter", check: "button visible", timeout_ms: 200 });
    const checked = await call("browser_report", { title: "Smoke", summary: "Opened.", verdict: "failed" });
    expect(checked.text).toContain("outcome (host): passed — no step failed and all 1 checks passed");
    expect(checked.text).toContain("your verdict: failed — it differs");
    // Keeping only some steps leaves the others out of the outcome.
    const failedWait = await call("browser_wait", { text: "Nowhere", timeout_ms: 50 });
    expect(failedWait.error?.code).toBe("TIMEOUT");
    const kept = await call("browser_report", { title: "Smoke", summary: "x", verdict: "passed", steps: [1, 2] });
    expect(kept.text).toContain("outcome (host): passed");
  });

  it("embeds at most twelve screenshots and lists the rest", async () => {
    for (let i = 0; i < 14; i += 1) await call("browser_screenshot", { name: `shot ${i}` });
    const report = await call("browser_report", { title: "Many", summary: "Pictures.", verdict: "passed" });
    expect(report.text).toContain("12 screenshots embedded");
    const html = await readFile(join(workspace, report.changedPaths[1]!.path), "utf8");
    expect(html.match(/<img /gu)?.length).toBe(12);
    expect(html).toMatch(/\d+ more on disk/);
  });

  it("refuses a missing title or an unknown verdict", async () => {
    expect((await call("browser_report", { summary: "x", verdict: "passed" })).error?.code).toBe("INVALID_ARGS");
    expect((await call("browser_report", { title: "t", summary: "x", verdict: "great" })).error?.code).toBe("INVALID_ARGS");
    expect((await call("browser_report", { title: "t", summary: "x".repeat(2_001), verdict: "passed" })).error?.code).toBe("INVALID_ARGS");
  });
});
