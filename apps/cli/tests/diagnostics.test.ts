import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, type LocalHarnessConfig } from "@localharness/core";
import { hostDiagnosticReport, renderDiagnosticReport } from "@localharness/host";
import {
  cliDiagnosticState,
  cliServerStatuses,
  type CliSessionFacts,
} from "../src/chat/diagnostics.js";

const SENTINEL = "sk-cli-sentinel-4b3a2c1d";

function config(overrides: Partial<LocalHarnessConfig> = {}): LocalHarnessConfig {
  return { ...DEFAULT_CONFIG, ...overrides };
}

function facts(overrides: Partial<CliSessionFacts> = {}): CliSessionFacts {
  return {
    profile: "locale",
    config: config(),
    apiBase: "http://127.0.0.1:8080/v1",
    supportsImages: false,
    lspFailures: [],
    mcpFailures: [],
    recoveryExecuted: false,
    ...overrides,
  };
}

describe("the CLI's view of its own session", () => {
  it("reports configured servers by name and status, never their payload", () => {
    const withServers = facts({
      config: config({
        lsp: {
          servers: {
            ts: { command: "typescript-language-server", args: ["--stdio"], extensions: [".ts"] },
            py: { command: "pylsp", args: [], extensions: [".py"] },
          },
        },
        mcp: { servers: { files: { command: "npx", args: ["mcp-files"] } } },
      }),
      lspFailures: ["py"],
    });
    expect(cliServerStatuses(withServers)).toEqual([
      { name: "ts", kind: "lsp", code: "running" },
      { name: "py", kind: "lsp", code: "unavailable" },
      { name: "files", kind: "mcp", code: "running" },
    ]);
  });

  it("leaves what it did not observe undefined rather than answering no", () => {
    const state = cliDiagnosticState(facts());
    expect(state.endpointReachable).toBeUndefined();
    expect(state.modelCompatible).toBeUndefined();
    expect(state.httpStatus).toBeUndefined();
    // A session that exists at all loaded a valid catalog; that much is known.
    expect(state.configValid).toBe(true);
  });

  it("carries the observed transport failure into the shared cause", () => {
    const state = cliDiagnosticState(
      facts({ endpointReachable: true, httpStatus: 401 }),
    );
    const report = hostDiagnosticReport(
      { host: "cli", version: "0.12.0", buildId: "test" },
      state,
      {},
    );
    expect(report.cause).toBe("PROVIDER_AUTH_REJECTED");
    expect(report.errorCodes).toContain("provider_http_401");
  });

  it("keeps the endpoint and the key out of the rendered report", () => {
    const state = cliDiagnosticState(
      facts({
        apiBase: `https://gateway.example/v1?key=${SENTINEL}`,
        config: config({
          model: { ...DEFAULT_CONFIG.model, apiKey: SENTINEL },
        }),
      }),
    );
    const text = renderDiagnosticReport(
      hostDiagnosticReport(
        { host: "cli", version: "0.12.0", buildId: "test" },
        state,
        { LOCALHARNESS_API_KEY: SENTINEL },
      ),
    );
    expect(text).not.toContain(SENTINEL);
    expect(text).toContain("https://gateway.example/v1");
  });
});
