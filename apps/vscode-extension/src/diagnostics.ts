/**
 * "LocalHarness: Show Support Report" — what the extension knows about the
 * running session, in the shared vocabulary of the support report.
 *
 * Two halves, deliberately separate: a projection that turns session facts
 * into the host-agnostic state (pure, testable without an editor) and the
 * command that shows the redacted text in the output channel and only then
 * offers to save it. Nothing is sent anywhere: LocalHarness has no telemetry, and
 * a support artifact the user has not read is not a voluntary one.
 */

import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import * as vscode from "vscode";
import type { LocalHarnessConfig } from "@localharness/core";
import {
  defaultDiagnosticReportPath,
  diagnosticCapabilities,
  hostDiagnosticReport,
  nonSensitiveConfigSummary,
  renderDiagnosticReport,
  type DiagnosticServerStatus,
  type DiagnosticSessionState,
} from "@localharness/host";

/** What the provider and its live session hold when the command runs. */
export interface VsCodeSessionFacts {
  profile: string;
  config: LocalHarnessConfig;
  apiBase: string;
  /** Did the startup probe get an answer? Undefined before it ran. */
  endpointReachable?: boolean;
  /** False only when the endpoint listed ids and the configured one is absent. */
  modelCompatible?: boolean;
  /** HTTP status of the last transport failure observed on a generation. */
  httpStatus?: number;
  contextSize?: number;
  supportsImages: boolean;
  /** MCP servers that failed to connect; LSP comes from the editor itself. */
  mcpFailures: readonly string[];
  /** Startup recovery finished a publication left by a previous window. */
  recoveryExecuted: boolean;
  lastStopReason?: string;
}

/** Project the session onto the host-agnostic state the report is built from. */
export function vsCodeDiagnosticState(
  facts: VsCodeSessionFacts,
): DiagnosticSessionState {
  const servers: DiagnosticServerStatus[] = Object.keys(
    facts.config.mcp?.servers ?? {},
  ).map((name) => ({
    name,
    kind: "mcp",
    code: facts.mcpFailures.includes(name) ? "unavailable" : "running",
  }));
  return {
    profile: facts.profile,
    ...(facts.config.model.model ? { model: facts.config.model.model } : {}),
    endpoint: facts.apiBase,
    capabilities: diagnosticCapabilities(facts.config, {
      supportsImages: facts.supportsImages,
      ...(facts.contextSize === undefined ? {} : { contextSize: facts.contextSize }),
    }),
    // Language servers are the editor's, not ours: this host launches none of
    // its own, and reporting a status for them would be a claim about VS Code.
    servers,
    ...(facts.lastStopReason ? { lastStopReason: facts.lastStopReason } : {}),
    recoveryExecuted: facts.recoveryExecuted,
    effectiveConfig: nonSensitiveConfigSummary(facts.config, facts.contextSize),
    // An invalid catalog renders an inert view instead of a chat, so a session
    // that can be reported on loaded a valid one.
    configValid: true,
    ...(facts.endpointReachable === undefined
      ? {}
      : { endpointReachable: facts.endpointReachable }),
    ...(facts.modelCompatible === undefined
      ? {}
      : { modelCompatible: facts.modelCompatible }),
    ...(facts.httpStatus === undefined ? {} : { httpStatus: facts.httpStatus }),
  };
}

/** Byte identity of the extension bundle actually loaded by this window. */
async function bundleBuildId(extensionUri: vscode.Uri): Promise<string> {
  try {
    const bytes = await readFile(
      vscode.Uri.joinPath(extensionUri, "dist", "extension.js").fsPath,
    );
    return createHash("sha256").update(bytes).digest("hex").slice(0, 16);
  } catch {
    return "bundle-unreadable";
  }
}

/**
 * Show the redacted report, then offer to save it.
 *
 * The order is the promise: the text reaches the output channel before any
 * file exists, so what a user attaches to an issue is what they have already
 * seen — redaction list included.
 */
export async function runVsCodeDiagnosticReport(
  context: vscode.ExtensionContext,
  output: vscode.OutputChannel,
  facts: VsCodeSessionFacts | undefined,
): Promise<void> {
  if (!facts) {
    void vscode.window.showWarningMessage(
      "LocalHarness: open the chat view first — the support report describes a running session.",
    );
    return;
  }
  const buildId = await bundleBuildId(context.extensionUri);
  const report = hostDiagnosticReport(
    {
      host: "vscode",
      version: String(context.extension?.packageJSON?.version ?? "unknown"),
      buildId,
      hostVersion: vscode.version,
      artifactHash: buildId,
    },
    vsCodeDiagnosticState(facts),
  );
  const text = renderDiagnosticReport(report);
  output.clear();
  output.appendLine(text);
  output.show(true);
  const choice = await vscode.window.showInformationMessage(
    `LocalHarness support report ready (cause: ${report.cause}). It is shown in the LocalHarness Support output channel.`,
    "Save as file…",
    "Copy",
  );
  if (choice === "Copy") {
    await vscode.env.clipboard.writeText(text);
    return;
  }
  if (choice !== "Save as file…") return;
  const target = await vscode.window.showSaveDialog({
    defaultUri: vscode.Uri.file(defaultDiagnosticReportPath("vscode")),
    filters: { Text: ["txt"] },
  });
  if (!target) return;
  try {
    await writeFile(target.fsPath, `${text}\n`, "utf8");
    void vscode.window.showInformationMessage(
      `LocalHarness: support report saved to ${target.fsPath}`,
    );
  } catch (error) {
    void vscode.window.showErrorMessage(
      `LocalHarness: could not save the support report — ${String(error)}`,
    );
  }
}
