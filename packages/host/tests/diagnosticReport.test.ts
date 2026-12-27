import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, TURN_GUARDS, handoffTriggerFor, maxOutputTokensFor } from "@localharness/core";
import { ProviderError } from "@localharness/provider-llamacpp";
import { retiredKeysNotice } from "../src/retiredKeysNotice.js";
import {
  buildDiagnosticReport,
  classifyDiagnosticCause,
  hostDiagnosticReport,
  nonSensitiveConfigSummary,
  observeProviderFailure,
  renderDiagnosticReport,
  type DiagnosticCauseFacts,
  type DiagnosticFacts,
} from "../src/diagnosticReport.js";

const SENTINEL = "sk-sentinel-9f8e7d6c5b4a";

function facts(overrides: Partial<DiagnosticFacts> = {}): DiagnosticFacts {
  return {
    version: "0.12.0",
    buildId: "abc1234",
    host: "cli",
    os: "win32",
    arch: "x64",
    profile: "locale",
    model: "qwen-coder",
    endpoint: "http://user:pass@127.0.0.1:8080/v1?token=xyz",
    capabilities: ["tools", "vision"],
    servers: [{ name: "typescript-lsp", kind: "lsp", code: "running" }],
    lastStopReason: "completed",
    errorCodes: [],
    recoveryExecuted: false,
    effectiveConfig: { "agent.maxToolCallsPerGeneration": 8 },
    secretValues: [SENTINEL],
    ...overrides,
  };
}

describe("redaction of the diagnostic report", () => {
  it("never leaves an occurrence of the sentinel secret in the text", () => {
    const report = buildDiagnosticReport(
      facts({
        profile: `profile-${SENTINEL}`,
        effectiveConfig: { "model.apiBase": `http://x/${SENTINEL}` },
      }),
    );
    const text = renderDiagnosticReport(report);
    expect(text).not.toContain(SENTINEL);
    expect(JSON.stringify(report)).not.toContain(SENTINEL);
  });

  it("redacts endpoint credentials and records that it did", () => {
    const report = buildDiagnosticReport(facts());
    expect(report.endpoint).not.toContain("user:pass");
    expect(report.endpoint).not.toContain("token=xyz");
    expect(report.redactions.length).toBeGreaterThan(0);
  });

  it("says explicitly when nothing required redaction", () => {
    const report = buildDiagnosticReport(
      facts({ endpoint: undefined, secretValues: [] }),
    );
    const text = renderDiagnosticReport(report);
    expect(text).toContain("nothing required redaction");
  });
});

describe("cause code shared across hosts", () => {
  const CASES: Array<[string, DiagnosticCauseFacts, string]> = [
    ["invalid config", { configValid: false }, "CONFIG_INVALID"],
    ["unreachable endpoint", { endpointReachable: false }, "PROVIDER_UNREACHABLE"],
    ["auth rejected 401", { httpStatus: 401 }, "PROVIDER_AUTH_REJECTED"],
    ["auth rejected 403", { httpStatus: 403 }, "PROVIDER_AUTH_REJECTED"],
    ["incompatible model", { modelCompatible: false }, "MODEL_INCOMPATIBLE"],
    ["pending recovery", { recoveryPending: true }, "RECOVERY_PENDING"],
    ["budget stop", { stopReason: "budget_cost" }, "STOP_BUDGET"],
    ["no evidence at all", {}, "UNKNOWN"],
  ];

  it.each(CASES)("%s -> %s", (_label, causeFacts, expected) => {
    expect(classifyDiagnosticCause(causeFacts)).toBe(expected);
  });

  it("gives the same code on CLI, Web and VS Code for the same bug", () => {
    const causeFacts: DiagnosticCauseFacts = {
      endpointReachable: false,
      recoveryPending: true,
    };
    const hosts = ["cli", "web", "vscode"];
    const codes = hosts.map((host) =>
      buildDiagnosticReport(facts({ host }), causeFacts).cause,
    );
    expect(new Set(codes).size).toBe(1);
    expect(codes[0]).toBe("PROVIDER_UNREACHABLE");
  });
});

describe("the report a host builds from its session state", () => {
  const identity = { host: "cli", version: "0.12.0", buildId: "deadbeef" };

  it("derives os, arch and the transport error codes itself", () => {
    const report = hostDiagnosticReport(
      identity,
      { profile: "locale", httpStatus: 401, endpointReachable: true },
      {},
    );
    expect(report.os).toBe(process.platform);
    expect(report.arch).toBe(process.arch);
    expect(report.errorCodes).toContain("provider_http_401");
    expect(report.cause).toBe("PROVIDER_AUTH_REJECTED");
  });

  it("names the same failure identically whichever host observed it", () => {
    const state = { endpointReachable: false, modelCompatible: false };
    const reports = ["cli", "web", "vscode"].map((host) =>
      hostDiagnosticReport({ ...identity, host }, state, {}),
    );
    const codes = reports.map((report) => report.cause);
    expect(new Set(codes)).toEqual(new Set(["PROVIDER_UNREACHABLE"]));
    for (const report of reports) {
      expect(report.errorCodes).toEqual([
        "provider_unreachable",
        "model_not_listed",
      ]);
    }
  });

  it("strips a secret held in the environment, not only a declared one", () => {
    const report = hostDiagnosticReport(
      identity,
      { profile: `locale-${SENTINEL}` },
      { LOCALHARNESS_API_KEY: SENTINEL },
    );
    expect(renderDiagnosticReport(report)).not.toContain(SENTINEL);
    expect(JSON.stringify(report)).not.toContain(SENTINEL);
  });

  it("reports absence as absence, never as a negative answer", () => {
    const report = hostDiagnosticReport(identity, {}, {});
    expect(report.cause).toBe("UNKNOWN");
    expect(report.errorCodes).toEqual([]);
    expect(report.endpoint).toBeUndefined();
  });
});

describe("what a failed generation proves about the endpoint", () => {
  it("reads a status as an answer, so the endpoint is reachable", () => {
    expect(observeProviderFailure(new ProviderError("nope", 401))).toEqual({
      httpStatus: 401,
      endpointReachable: true,
    });
  });

  it("reads a transport error without status as nothing answering", () => {
    expect(observeProviderFailure(new ProviderError("socket died"))).toEqual({
      endpointReachable: false,
    });
    const refused = new TypeError("fetch failed");
    (refused as { cause?: unknown }).cause = { code: "ECONNREFUSED" };
    expect(observeProviderFailure(refused)).toEqual({ endpointReachable: false });
  });

  it("says nothing about the endpoint when the failure was not the transport", () => {
    expect(observeProviderFailure(new Error("degenerate output"))).toBeUndefined();
    expect(observeProviderFailure(new TypeError("bad argument"))).toBeUndefined();
  });
});

describe("the configuration a report may carry", () => {
  it("keeps policies and budgets and no endpoint, key or path", () => {
    const summary = nonSensitiveConfigSummary(
      {
        ...DEFAULT_CONFIG,
        model: { ...DEFAULT_CONFIG.model, apiKey: SENTINEL },
      },
      65_536,
      2_048,
    );
    const text = JSON.stringify(summary);
    expect(text).not.toContain(SENTINEL);
    expect(text).not.toContain(DEFAULT_CONFIG.model.apiBase);
    expect(summary["tools.fileWritesPolicy"]).toBe(
      DEFAULT_CONFIG.tools.fileWritesPolicy,
    );
    expect(summary["turn.maxIdenticalCalls"]).toBe(TURN_GUARDS.maxIdenticalCalls);
    // A degenerate_output stop is explained by these two: whether the guard
    // was on, and how many fresh generations it was allowed before ending.
    expect(summary["turn.textLoopGuard"]).toBe(true);
    expect(summary["turn.degenerateOutputRetries"]).toBe(
      TURN_GUARDS.degenerateOutputRetries,
    );
    expect(summary["response.maxOutputTokens"]).toBe(maxOutputTokensFor(65_536));
    expect(summary["context.handoffTrigger"]).toBe(handoffTriggerFor(65_536));
    expect(summary["reasoning.budgetTokens"]).toBe(2_048);

    const withoutOptionalValues = nonSensitiveConfigSummary(DEFAULT_CONFIG);
    expect(withoutOptionalValues["context.handoffTrigger"]).toBeUndefined();
    expect(withoutOptionalValues["reasoning.budgetTokens"]).toBeUndefined();
  });

  it("uses the startup notice for retired keys, or none when there are none", () => {
    const config = { ...DEFAULT_CONFIG, retiredKeys: ["mirror", "browser"] };

    expect(nonSensitiveConfigSummary(config)["config.retiredKeys"]).toBe(
      retiredKeysNotice(config),
    );
    expect(nonSensitiveConfigSummary(DEFAULT_CONFIG)["config.retiredKeys"]).toBe("none");
  });
});
