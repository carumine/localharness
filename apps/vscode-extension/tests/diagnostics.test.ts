/**
 * The support report as the extension produces it: shown first, saved only if
 * the user says so, and never carrying a secret out of the editor.
 */

import { mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import * as vscode from "vscode";
import { DEFAULT_CONFIG, type LocalHarnessConfig } from "@localharness/core";
import { hostDiagnosticReport, renderDiagnosticReport } from "@localharness/host";
import {
  runVsCodeDiagnosticReport,
  vsCodeDiagnosticState,
  type VsCodeSessionFacts,
} from "../src/diagnostics.js";
import { resetWindowStub, windowMock } from "../src/test/vscodeStub.js";

const SENTINEL = "sk-vscode-sentinel-77aa11";

function facts(overrides: Partial<VsCodeSessionFacts> = {}): VsCodeSessionFacts {
  const config: LocalHarnessConfig = {
    ...DEFAULT_CONFIG,
    mcp: { servers: { files: { command: "npx", args: ["mcp-files"] } } },
  };
  return {
    profile: "locale",
    config,
    apiBase: "http://127.0.0.1:8080/v1",
    supportsImages: true,
    contextSize: 65_536,
    mcpFailures: [],
    recoveryExecuted: false,
    ...overrides,
  };
}

function context(): vscode.ExtensionContext {
  return {
    extensionUri: vscode.Uri.file(join(process.cwd(), "does-not-exist")),
    extension: { packageJSON: { version: "0.12.0" } },
  } as unknown as vscode.ExtensionContext;
}

beforeEach(() => {
  resetWindowStub();
});

describe("the extension's view of its own session", () => {
  it("reports MCP servers by name and status and claims nothing about LSP", () => {
    const state = vsCodeDiagnosticState(facts({ mcpFailures: ["files"] }));
    expect(state.servers).toEqual([
      { name: "files", kind: "mcp", code: "unavailable" },
    ]);
    expect(state.capabilities).toContain("vision");
    expect(state.capabilities).toContain("n_ctx=65536");
  });

  it("carries the observed transport failure into the shared cause", () => {
    const report = hostDiagnosticReport(
      { host: "vscode", version: "0.12.0", buildId: "test" },
      vsCodeDiagnosticState(facts({ endpointReachable: true, httpStatus: 401 })),
      {},
    );
    expect(report.cause).toBe("PROVIDER_AUTH_REJECTED");
    expect(report.errorCodes).toContain("provider_http_401");
  });

  it("keeps the endpoint credentials out of the rendered report", () => {
    const text = renderDiagnosticReport(
      hostDiagnosticReport(
        { host: "vscode", version: "0.12.0", buildId: "test" },
        vsCodeDiagnosticState(
          facts({ apiBase: `https://gw.example/v1?key=${SENTINEL}` }),
        ),
        { LOCALHARNESS_API_KEY: SENTINEL },
      ),
    );
    expect(text).not.toContain(SENTINEL);
  });
});

describe("the support report command", () => {
  it("refuses to describe a session that does not exist", async () => {
    const output = vscode.window.createOutputChannel("LocalHarness Support");
    await runVsCodeDiagnosticReport(context(), output, undefined);
    expect(windowMock.notifications.at(-1)?.level).toBe("warning");
    expect(output.lines).toEqual([]);
  });

  it("shows the report before offering to save it, and writes nothing on a dismissal", async () => {
    const output = vscode.window.createOutputChannel("LocalHarness Support");
    const directory = await mkdtemp(join(tmpdir(), "localharness-support-"));
    windowMock.saveDialog = vscode.Uri.file(join(directory, "report.txt"));
    // The dialog is dismissed: the report is on screen, the file is not.
    windowMock.answer = () => undefined;

    await runVsCodeDiagnosticReport(context(), output, facts());

    expect(output.lines.join("\n")).toContain("LocalHarness diagnostic 0.12.0");
    expect(await readdir(directory)).toEqual([]);
  });

  it("saves exactly the text it displayed when the user asks for a file", async () => {
    const output = vscode.window.createOutputChannel("LocalHarness Support");
    const directory = await mkdtemp(join(tmpdir(), "localharness-support-"));
    const target = join(directory, "report.txt");
    windowMock.saveDialog = vscode.Uri.file(target);
    windowMock.answer = (notification) =>
      notification.items.find((item) => item === "Save as file…");

    await runVsCodeDiagnosticReport(context(), output, facts());

    const saved = await readFile(target, "utf8");
    expect(saved.trim()).toBe(output.lines.join("\n").trim());
    expect(saved).toContain("Redacted before saving");
  });

  it("copies the same text instead of saving when the user asks for the clipboard", async () => {
    const output = vscode.window.createOutputChannel("LocalHarness Support");
    windowMock.answer = (notification) =>
      notification.items.find((item) => item === "Copy");

    await runVsCodeDiagnosticReport(context(), output, facts());

    expect(windowMock.clipboard).toHaveLength(1);
    expect(windowMock.clipboard[0]!.trim()).toBe(output.lines.join("\n").trim());
  });
});
