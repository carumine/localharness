/**
 * `/diagnostics`: what the CLI knows about the running session, in the shared
 * vocabulary of the support report.
 *
 * The projection is kept here, away from the session loop, so it can be tested
 * without a terminal and so the CLI's answer to "what failed" is visibly the
 * same shape the extension produces. Nothing is invented: a
 * value this host cannot determine stays undefined rather than becoming a
 * confident "no".
 */

import type { LocalHarnessConfig } from "@localharness/core";
import {
  diagnosticCapabilities,
  nonSensitiveConfigSummary,
  type DiagnosticServerStatus,
  type DiagnosticSessionState,
} from "@localharness/host";

/** What the session loop holds when the command is typed. */
export interface CliSessionFacts {
  profile: string;
  config: LocalHarnessConfig;
  apiBase: string;
  /** Did the last startup/switch probe get an answer? Undefined before it ran. */
  endpointReachable?: boolean;
  /** False only when the endpoint listed ids and the configured one is absent. */
  modelCompatible?: boolean;
  /** HTTP status of the last transport failure observed on a generation. */
  httpStatus?: number;
  contextSize?: number;
  supportsImages: boolean;
  /** Names of the language servers that failed to start this session. */
  lspFailures: readonly string[];
  /** Names of the MCP servers that failed to connect this session. */
  mcpFailures: readonly string[];
  /** Startup recovery finished a publication left by a previous run. */
  recoveryExecuted: boolean;
  lastStopReason?: string;
}

/** Configured servers by name and status code — never their payloads. */
export function cliServerStatuses(
  facts: CliSessionFacts,
): DiagnosticServerStatus[] {
  const statuses: DiagnosticServerStatus[] = [];
  for (const name of Object.keys(facts.config.lsp?.servers ?? {})) {
    statuses.push({
      name,
      kind: "lsp",
      code: facts.lspFailures.includes(name) ? "unavailable" : "running",
    });
  }
  for (const name of Object.keys(facts.config.mcp?.servers ?? {})) {
    statuses.push({
      name,
      kind: "mcp",
      code: facts.mcpFailures.includes(name) ? "unavailable" : "running",
    });
  }
  return statuses;
}

/** Project the session onto the host-agnostic state the report is built from. */
export function cliDiagnosticState(
  facts: CliSessionFacts,
): DiagnosticSessionState {
  const capabilities = diagnosticCapabilities(facts.config, {
    supportsImages: facts.supportsImages,
    ...(facts.contextSize === undefined ? {} : { contextSize: facts.contextSize }),
  });
  return {
    profile: facts.profile,
    ...(facts.config.model.model ? { model: facts.config.model.model } : {}),
    endpoint: facts.apiBase,
    capabilities,
    servers: cliServerStatuses(facts),
    ...(facts.lastStopReason ? { lastStopReason: facts.lastStopReason } : {}),
    recoveryExecuted: facts.recoveryExecuted,
    effectiveConfig: nonSensitiveConfigSummary(facts.config, facts.contextSize),
    // The configuration is valid by construction here: an invalid one stops
    // the CLI before a session exists, so this command could not be typed.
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
