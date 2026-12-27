/**
 * Support diagnostic report: one voluntary, redacted artifact a user can attach
 * to a bug report so configuration, provider, host, model and build are all
 * distinguishable — without sending the chat transcript.
 *
 * The cause classification is a pure function of observed facts, never of the
 * host that observed them: the same bug on CLI, Web and VS Code therefore
 * yields the same cause code even though each host renders it differently.
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  TURN_GUARDS,
  handoffTriggerFor,
  maxOutputTokensFor,
  type LocalHarnessConfig,
} from "@localharness/core";
import { ProviderError } from "@localharness/provider-llamacpp";
import { retiredKeysNotice } from "./retiredKeysNotice.js";

/** Remove credentials, query strings and fragments before an endpoint is shown. */
function redactedEndpoint(raw: string): string {
  try {
    const url = new URL(raw);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString().replace(/\/$/, "");
  } catch {
    return "<invalid endpoint>";
  }
}

/** Redact known secret values and common credential assignments in free text. */
function redactDiagnosticText(
  text: string,
  secretValues: readonly string[] = [],
): string {
  let safe = text;
  for (const secret of [...new Set(secretValues)].filter((value) => value.length >= 4)) {
    safe = safe.replaceAll(secret, "<redacted>");
  }
  safe = safe
    .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, "$1<redacted>@")
    .replace(
      /((?:api[_-]?key|token|secret|password)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,}\]]+)/gi,
      "$1<redacted>",
    );
  return safe.slice(0, 4_000);
}

/** Collect environment values whose names identify them as credentials. */
function environmentSecretValues(env: NodeJS.ProcessEnv): string[] {
  return Object.entries(env)
    .filter(([name, value]) =>
      Boolean(value) && /(?:api[_-]?key|token|secret|password)/i.test(name),
    )
    .map(([, value]) => value!);
}

/** A single LSP/MCP server as the diagnostic report may describe it. */
export interface DiagnosticServerStatus {
  name: string;
  kind: "lsp" | "mcp";
  /** A stable status code, e.g. "configured", "running", "unreachable". */
  code: string;
}

/**
 * The facts a host collects about the current session. Every field is
 * optional so a host that cannot determine a value reports absence rather
 * than guessing. Secrets must never be placed here directly; pass them in
 * `secretValues` so the builder can strip them.
 */
export interface DiagnosticFacts {
  /** Product version, e.g. "0.12.0". */
  version: string;
  /** Commit or build id of the running artifact. */
  buildId: string;
  /** Hash of the installed artifact, when the host can compute it. */
  artifactHash?: string;
  /** Which host produced the report: "cli" | "vscode". */
  host: string;
  /** Host runtime version, e.g. the VS Code version. */
  hostVersion?: string;
  os: string;
  arch: string;
  profile?: string;
  model?: string;
  /** Model endpoint; always redacted to host/path before display. */
  endpoint?: string;
  capabilities?: readonly string[];
  servers?: readonly DiagnosticServerStatus[];
  lastStopReason?: string;
  errorCodes?: readonly string[];
  recoveryExecuted?: boolean;
  /** Effective configuration restricted by the caller to non-sensitive keys. */
  effectiveConfig?: Record<string, unknown>;
  /** Secret values to strip wherever they appear, sentinels included. */
  secretValues?: readonly string[];
}

/** The structured, already-redacted diagnostic report. */
export interface DiagnosticReport {
  version: string;
  buildId: string;
  artifactHash?: string;
  host: string;
  hostVersion?: string;
  os: string;
  arch: string;
  profile?: string;
  model?: string;
  endpoint?: string;
  capabilities: readonly string[];
  servers: readonly DiagnosticServerStatus[];
  lastStopReason?: string;
  errorCodes: readonly string[];
  recoveryExecuted: boolean;
  effectiveConfig: Record<string, unknown>;
  /** Cause code shared across every host for the observed failure. */
  cause: DiagnosticCause;
  /** Explicit account of what the builder redacted. */
  redactions: readonly string[];
  generatedAt: string;
}

/** Stable cause codes; identical on CLI, Web and VS Code for the same bug. */
export type DiagnosticCause =
  | "CONFIG_INVALID"
  | "PROVIDER_UNREACHABLE"
  | "PROVIDER_AUTH_REJECTED"
  | "MODEL_INCOMPATIBLE"
  | "RECOVERY_PENDING"
  | "STOP_BUDGET"
  | "UNKNOWN";

/**
 * The observable facts that decide a cause. A host fills what it knows; the
 * classification depends only on these values, never on the host, so the
 * three surfaces cannot drift on what a given failure is called.
 */
export interface DiagnosticCauseFacts {
  configValid?: boolean;
  endpointReachable?: boolean;
  httpStatus?: number;
  modelCompatible?: boolean;
  recoveryPending?: boolean;
  stopReason?: string;
}

/** Map observed facts to the shared cause code. Pure and host-agnostic. */
export function classifyDiagnosticCause(
  facts: DiagnosticCauseFacts,
): DiagnosticCause {
  if (facts.configValid === false) return "CONFIG_INVALID";
  if (facts.endpointReachable === false) return "PROVIDER_UNREACHABLE";
  if (facts.httpStatus === 401 || facts.httpStatus === 403) {
    return "PROVIDER_AUTH_REJECTED";
  }
  if (facts.modelCompatible === false) return "MODEL_INCOMPATIBLE";
  if (facts.recoveryPending === true) return "RECOVERY_PENDING";
  if (
    facts.stopReason === "budget_cost" ||
    facts.stopReason === "budget" ||
    facts.stopReason === "budget_stagnation"
  ) {
    return "STOP_BUDGET";
  }
  return "UNKNOWN";
}

/**
 * Build the redacted report. The builder never trusts a field to be clean:
 * the endpoint is reduced to host/path, every free-text value is passed
 * through `redactDiagnosticText` with the known secrets, and each category
 * that was touched is recorded in `redactions` so the user can see exactly
 * what was withheld before saving.
 */
export function buildDiagnosticReport(
  facts: DiagnosticFacts,
  causeFacts: DiagnosticCauseFacts = {},
  now: () => Date = () => new Date(),
): DiagnosticReport {
  const secrets = facts.secretValues ?? [];
  const redactions = new Set<string>();

  const redact = (value: string, category: string): string => {
    const cleaned = redactDiagnosticText(value, secrets);
    if (cleaned !== value) redactions.add(category);
    return cleaned;
  };

  let endpoint: string | undefined;
  if (facts.endpoint) {
    endpoint = redactedEndpoint(facts.endpoint);
    if (endpoint !== facts.endpoint) redactions.add("endpoint credentials/query");
    endpoint = redact(endpoint, "endpoint");
  }

  const effectiveConfig: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(facts.effectiveConfig ?? {})) {
    if (typeof value === "string") {
      effectiveConfig[key] = redact(value, `config.${key}`);
    } else {
      effectiveConfig[key] = value;
    }
  }

  const servers = (facts.servers ?? []).map((server) => ({
    name: redact(server.name, "server name"),
    kind: server.kind,
    code: server.code,
  }));

  return {
    version: facts.version,
    buildId: facts.buildId,
    ...(facts.artifactHash ? { artifactHash: facts.artifactHash } : {}),
    host: facts.host,
    ...(facts.hostVersion ? { hostVersion: facts.hostVersion } : {}),
    os: facts.os,
    arch: facts.arch,
    ...(facts.profile ? { profile: redact(facts.profile, "profile") } : {}),
    ...(facts.model ? { model: redact(facts.model, "model") } : {}),
    ...(endpoint ? { endpoint } : {}),
    capabilities: [...(facts.capabilities ?? [])],
    servers,
    ...(facts.lastStopReason
      ? { lastStopReason: redact(facts.lastStopReason, "stop reason") }
      : {}),
    errorCodes: [...(facts.errorCodes ?? [])],
    recoveryExecuted: facts.recoveryExecuted ?? false,
    effectiveConfig,
    cause: classifyDiagnosticCause(causeFacts),
    redactions: [...redactions].sort(),
    generatedAt: now().toISOString(),
  };
}

/**
 * The configuration a bug report may carry: policies and budgets, which are
 * what explain a refusal, a stop or a truncated read. No endpoint, no key, no
 * path — those are either redacted elsewhere or absent by construction.
 *
 * Shared by every host so a report cannot describe the same profile with
 * different keys depending on which surface produced it.
 */
export function nonSensitiveConfigSummary(
  config: LocalHarnessConfig,
  contextSize: number | undefined = config.model.contextSize,
  reasoningBudgetTokens?: number,
): Record<string, unknown> {
  return {
    "tools.fileWritesPolicy": config.tools.fileWritesPolicy,
    "tools.terminalPolicy": config.tools.terminalPolicy,
    "tools.mcpPolicy": config.tools.mcpPolicy,
    "tools.sshPolicy": config.tools.sshPolicy,
    "turn.maxIdenticalCalls": TURN_GUARDS.maxIdenticalCalls,
    "turn.maxToolCallsPerGeneration": TURN_GUARDS.maxToolCallsPerGeneration,
    "turn.textLoopGuard": true,
    "turn.degenerateOutputRetries": TURN_GUARDS.degenerateOutputRetries,
    "turn.providerRetries": TURN_GUARDS.providerRetries,
    "turn.malformedToolCallRetries": TURN_GUARDS.malformedToolCallRetries,
    "tools.maxReadFileChars": TURN_GUARDS.maxReadFileChars,
    "config.retiredKeys": retiredKeysNotice(config) ?? "none",
    "response.maxOutputTokens": maxOutputTokensFor(contextSize),
    ...(contextSize === undefined
      ? {}
      : { "context.handoffTrigger": handoffTriggerFor(contextSize) }),
    ...(reasoningBudgetTokens === undefined
      ? {}
      : { "reasoning.budgetTokens": reasoningBudgetTokens }),
  };
}

/**
 * What this session can do, as observed rather than as hoped: vision only when
 * the probe or the profile settled it, n_ctx only when the server reported one.
 */
export function diagnosticCapabilities(
  config: LocalHarnessConfig,
  observed: { supportsImages: boolean; contextSize?: number },
): string[] {
  return [
    ...(observed.supportsImages ? ["vision"] : []),
    ...(observed.contextSize ? [`n_ctx=${observed.contextSize}`] : []),
    ...(config.lsp ? ["lsp"] : []),
    ...(config.mcp ? ["mcp"] : []),
    "web",
  ];
}

/** What a running host knows about itself, before any session exists. */
export interface DiagnosticHostIdentity {
  /** "cli" | "vscode"; free-form so a new surface cannot be blocked. */
  host: string;
  version: string;
  /** Commit or build id of the running artifact. */
  buildId: string;
  /** Host runtime version, e.g. the VS Code version. */
  hostVersion?: string;
  /** Hash of the installed artifact, when the host can compute it. */
  artifactHash?: string;
}

/**
 * What a host observed about the current session, in one shape every host fills.
 *
 * This is the whole point of the module: the surfaces present a report
 * differently, but they describe the session with the same vocabulary, so the
 * cause code cannot become a property of which host noticed the failure. A
 * field left undefined means "this host cannot determine it" — never "no".
 */
export interface DiagnosticSessionState {
  profile?: string;
  model?: string;
  /** Model endpoint; reduced to host/path before it is shown. */
  endpoint?: string;
  capabilities?: readonly string[];
  servers?: readonly DiagnosticServerStatus[];
  lastStopReason?: string;
  errorCodes?: readonly string[];
  /** A pending publication was finished by startup recovery in this run. */
  recoveryExecuted?: boolean;
  /** Restricted by the caller to non-sensitive keys. */
  effectiveConfig?: Record<string, unknown>;
  /** False when the configuration failed to load or validate. */
  configValid?: boolean;
  /** Whether the startup probe got an answer from the endpoint. */
  endpointReachable?: boolean;
  /** HTTP status of the last transport failure, when one was observed. */
  httpStatus?: number;
  /** False when the configured model id is absent from the endpoint catalog. */
  modelCompatible?: boolean;
  /** A recovery journal is still waiting to be resolved. */
  recoveryPending?: boolean;
}

/**
 * The report for one host and one session.
 *
 * Both halves — the facts and the cause — are derived here rather than by each
 * host, and the process supplies os/arch and the environment secrets to strip.
 */
export function hostDiagnosticReport(
  identity: DiagnosticHostIdentity,
  state: DiagnosticSessionState = {},
  env: NodeJS.ProcessEnv = process.env,
  now: () => Date = () => new Date(),
): DiagnosticReport {
  const facts: DiagnosticFacts = {
    version: identity.version,
    buildId: identity.buildId,
    ...(identity.artifactHash ? { artifactHash: identity.artifactHash } : {}),
    host: identity.host,
    ...(identity.hostVersion ? { hostVersion: identity.hostVersion } : {}),
    os: process.platform,
    arch: process.arch,
    ...(state.profile ? { profile: state.profile } : {}),
    ...(state.model ? { model: state.model } : {}),
    ...(state.endpoint ? { endpoint: state.endpoint } : {}),
    ...(state.capabilities ? { capabilities: state.capabilities } : {}),
    ...(state.servers ? { servers: state.servers } : {}),
    ...(state.lastStopReason ? { lastStopReason: state.lastStopReason } : {}),
    errorCodes: [...(state.errorCodes ?? []), ...transportErrorCodes(state)],
    ...(state.recoveryExecuted === undefined
      ? {}
      : { recoveryExecuted: state.recoveryExecuted }),
    ...(state.effectiveConfig ? { effectiveConfig: state.effectiveConfig } : {}),
    secretValues: environmentSecretValues(env),
  };
  const causeFacts: DiagnosticCauseFacts = {
    ...(state.configValid === undefined ? {} : { configValid: state.configValid }),
    ...(state.endpointReachable === undefined
      ? {}
      : { endpointReachable: state.endpointReachable }),
    ...(state.httpStatus === undefined ? {} : { httpStatus: state.httpStatus }),
    ...(state.modelCompatible === undefined
      ? {}
      : { modelCompatible: state.modelCompatible }),
    ...(state.recoveryPending === undefined
      ? {}
      : { recoveryPending: state.recoveryPending }),
    ...(state.lastStopReason ? { stopReason: state.lastStopReason } : {}),
  };
  return buildDiagnosticReport(facts, causeFacts, now);
}

/**
 * Transport failures, named identically wherever they were observed.
 *
 * Derived rather than written by each host: a bug report that says
 * `provider_http_401` on one surface and "auth error" on another is two bug
 * reports about the same defect.
 */
function transportErrorCodes(state: DiagnosticSessionState): string[] {
  const codes: string[] = [];
  if (state.httpStatus !== undefined) {
    codes.push(`provider_http_${state.httpStatus}`);
  }
  if (state.endpointReachable === false) codes.push("provider_unreachable");
  if (state.modelCompatible === false) codes.push("model_not_listed");
  if (state.recoveryPending === true) codes.push("recovery_journal_pending");
  return codes;
}

/** What one failed generation says about the endpoint, if anything. */
export interface ProviderFailureObservation {
  httpStatus?: number;
  endpointReachable?: boolean;
}

/**
 * Read a failed generation as evidence about the transport.
 *
 * A status means the server answered and is therefore reachable; a transport
 * error without one means nothing answered. Anything else — a degeneration
 * abort, a cancelled turn — is not evidence about the endpoint at all, and
 * returning undefined keeps it from being reported as one.
 */
export function observeProviderFailure(
  error: unknown,
): ProviderFailureObservation | undefined {
  if (error instanceof ProviderError) {
    return error.status === undefined
      ? { endpointReachable: false }
      : { httpStatus: error.status, endpointReachable: true };
  }
  // fetch() rejects with a TypeError whose cause carries the socket errno; a
  // refused or reset connection is the endpoint failing to be there.
  const cause = (error as { cause?: { code?: string } } | undefined)?.cause;
  if (
    error instanceof TypeError &&
    typeof cause?.code === "string" &&
    /^(ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|UND_ERR_(CONNECT|SOCKET))/.test(
      cause.code,
    )
  ) {
    return { endpointReachable: false };
  }
  return undefined;
}

/**
 * Byte identity of the file this process is actually running.
 *
 * A version string says what the source claimed; this says which bytes are
 * answering. An unreadable entry point is reported as such rather than
 * defaulting to something that looks like a build id.
 */
export async function artifactBuildId(
  entry: string | undefined = process.argv[1],
): Promise<string> {
  if (!entry) return "unknown";
  try {
    return createHash("sha256")
      .update(await readFile(entry))
      .digest("hex")
      .slice(0, 16);
  } catch {
    return "unreadable";
  }
}

/** The version declared by a package.json, or "unknown" if it cannot be read. */
export async function productVersion(packageJsonPath: string): Promise<string> {
  try {
    const parsed: unknown = JSON.parse(await readFile(packageJsonPath, "utf8"));
    const version = (parsed as { version?: unknown }).version;
    return typeof version === "string" ? version : "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Where a host offers to save the report: outside the workspace, so a
 * diagnostic artifact can never be committed by accident, and named by host
 * and instant so two reports never overwrite each other.
 */
export function defaultDiagnosticReportPath(
  host: string,
  now: Date = new Date(),
): string {
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  return join(homedir(), ".localharness", "diagnostics", `${host}-${stamp}.txt`);
}

/** Copyable text form of the report, safe to paste into a bug report. */
export function renderDiagnosticReport(report: DiagnosticReport): string {
  const lines: string[] = [
    `LocalHarness diagnostic ${report.version} (build ${report.buildId})`,
    ...(report.artifactHash ? [`Artifact: ${report.artifactHash}`] : []),
    `Host: ${report.host}${report.hostVersion ? ` ${report.hostVersion}` : ""}`,
    `OS: ${report.os} ${report.arch}`,
    ...(report.profile ? [`Profile: ${report.profile}`] : []),
    ...(report.model ? [`Model: ${report.model}`] : []),
    ...(report.endpoint ? [`Endpoint: ${report.endpoint}`] : []),
    `Cause: ${report.cause}`,
    ...(report.lastStopReason ? [`Last stop: ${report.lastStopReason}`] : []),
    ...(report.errorCodes.length > 0
      ? [`Errors: ${report.errorCodes.join(", ")}`]
      : []),
    `Recovery executed: ${report.recoveryExecuted ? "yes" : "no"}`,
    `Capabilities: ${report.capabilities.join(", ") || "none reported"}`,
    `Generated: ${report.generatedAt}`,
    "",
  ];

  if (report.servers.length > 0) {
    lines.push("LSP/MCP:");
    for (const server of report.servers) {
      lines.push(`  [${server.kind}] ${server.name}: ${server.code}`);
    }
    lines.push("");
  }

  if (Object.keys(report.effectiveConfig).length > 0) {
    lines.push("Effective configuration (non-sensitive):");
    for (const [key, value] of Object.entries(report.effectiveConfig)) {
      lines.push(`  ${key}: ${JSON.stringify(value)}`);
    }
    lines.push("");
  }

  lines.push(
    report.redactions.length > 0
      ? `Redacted before saving: ${report.redactions.join(", ")}`
      : "Redacted before saving: nothing required redaction",
  );

  // Final defence in depth: strip any known secret that survived composition.
  return redactDiagnosticText(lines.join("\n"));
}
