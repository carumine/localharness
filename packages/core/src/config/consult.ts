/**
 * Validation of the `consult:` section — a stronger model the local model may
 * ask for advice on architecture, design and stuck problems.
 *
 * It follows `images:` and inherits its rule: absence means "no consultation",
 * never a service the user never wrote. The host does not guess a command or a
 * model, because a consultation sends a dossier of the workspace (the question,
 * the diff, the files the model names) to a paid, usually remote, service.
 *
 * Three consultants, one dossier: a command run as a separate process (the
 * Claude Code CLI in print mode, `claude -p`) with read-only tools, another
 * profile through a read-only worker loop, or the Claude Code extension of the
 * same VS Code window (`editor: claude-code`), where the user sees the request
 * and sends it. The answer is advice for the local model, never verification:
 * the tools and the tests remain the only judges of a change.
 */

import {
  ConfigError,
  optionalEnvironmentVariable,
  optionalLiteral,
  optionalNumber,
  optionalString,
} from "./primitives.js";
import type { ConsultConfig } from "./types.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export const CONSULT_KEYS = [
  "command",
  "profile",
  "editor",
  "session",
  "model",
  "maxCalls",
  "timeoutMs",
  "maxDiffChars",
  "mode",
  "apiKeyEnv",
  "retention",
  "baseUrl",
  "maxTokens",
] as const;

/** The default model of the abstract consultant: Claude, the only external consultant. */
export const DEFAULT_ABSTRACT_CONSULT_MODEL = "claude-opus-5-5";
/** Claude model ids only: the abstract consultant speaks the Anthropic Messages API. */
const CLAUDE_MODEL = /^claude-[a-z0-9][a-z0-9.-]*$/u;

/**
 * The abstract consultant: one request to the Anthropic Messages API, no
 * tools, no workspace, no diff. Its key is named, never written: `apiKeyEnv`.
 */
function buildAbstractConsult(consult: Record<string, unknown>): ConsultConfig {
  for (const key of ["command", "profile", "editor", "session"] as const) {
    if (consult[key] !== undefined) {
      throw new ConfigError(`"consult.${key}" has no place with "consult.mode: abstract": the abstract consultant never runs a process or reads the workspace`);
    }
  }
  // Accepted only as 0: the abstract consultant never sends a diff.
  optionalNumber(consult, "consult", "maxDiffChars", { integer: true, min: 0, max: 0 });
  const apiKeyEnv = optionalEnvironmentVariable(consult, "consult", "apiKeyEnv");
  if (apiKeyEnv === undefined) {
    throw new ConfigError(
      `"consult.apiKeyEnv" is required with "consult.mode: abstract": the name of the environment variable holding a commercial Anthropic API key (the key itself never goes in this file)`,
    );
  }
  const model = optionalString(consult, "consult", "model")?.trim() ?? DEFAULT_ABSTRACT_CONSULT_MODEL;
  if (!CLAUDE_MODEL.test(model)) {
    throw new ConfigError(`"consult.model" must be a Claude model id (for example "${DEFAULT_ABSTRACT_CONSULT_MODEL}") with "consult.mode: abstract"`);
  }
  const baseUrl = optionalString(consult, "consult", "baseUrl")?.trim();
  if (baseUrl !== undefined) {
    let parsed: URL;
    try {
      parsed = new URL(baseUrl);
    } catch {
      throw new ConfigError(`"consult.baseUrl" must be an https URL`);
    }
    if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") {
      throw new ConfigError(`"consult.baseUrl" must be an https URL without credentials`);
    }
  }
  const retention = optionalString(consult, "consult", "retention")?.trim();
  return {
    mode: "abstract",
    model,
    apiKeyEnv,
    ...(retention ? { retention } : {}),
    ...(baseUrl ? { baseUrl: baseUrl.replace(/\/+$/u, "") } : {}),
    maxCalls: optionalNumber(consult, "consult", "maxCalls", { integer: true, min: 1, max: 50 }) ?? 3,
    // One request, no tools: ten minutes is the ceiling of a long answer.
    timeoutMs: optionalNumber(consult, "consult", "timeoutMs", { integer: true, min: 30_000, max: 1_800_000 }) ?? 600_000,
    // Never a diff: the field exists for the other consultants.
    maxDiffChars: 0,
    maxTokens: optionalNumber(consult, "consult", "maxTokens", { integer: true, min: 1_000, max: 64_000 }) ?? 16_000,
  };
}

/**
 * Build the section, or `undefined` when the profile does not declare one.
 * `present` rather than an emptiness test: `consult: {}` is a request, and it
 * fails loudly instead of quietly giving the user no consultant.
 */
export function buildConsult(
  consult: Record<string, unknown>,
  present: boolean,
): ConsultConfig | undefined {
  if (!present) return undefined;

  const mode = optionalLiteral(consult, "consult", "mode", ["abstract"] as const);
  if (mode === "abstract") return buildAbstractConsult(consult);
  for (const key of ["apiKeyEnv", "retention", "baseUrl", "maxTokens"] as const) {
    if (consult[key] !== undefined) throw new ConfigError(`"consult.${key}" needs "consult.mode: abstract"`);
  }

  const command = optionalString(consult, "consult", "command")?.trim();
  const profile = optionalString(consult, "consult", "profile")?.trim();
  const editor = optionalString(consult, "consult", "editor")?.trim();
  const sources = [command, profile, editor].filter((value) => value);
  if (sources.length === 0) {
    throw new ConfigError(
      `"consult.mode: abstract" (with "consult.apiKeyEnv"), "consult.command" (for example "claude"), "consult.profile" or "consult.editor" is required: the host will not pick a paid service for you`,
    );
  }
  if (sources.length > 1) {
    throw new ConfigError(`"consult.command", "consult.profile" and "consult.editor" exclude each other`);
  }
  if (editor !== undefined && editor !== "claude-code") {
    throw new ConfigError(`"consult.editor" accepts "claude-code"`);
  }
  const session = optionalString(consult, "consult", "session")?.trim();
  if (session !== undefined && !editor) {
    throw new ConfigError(`"consult.session" needs "consult.editor"`);
  }
  if (session !== undefined && !UUID.test(session)) {
    throw new ConfigError(`"consult.session" is the UUID of a Claude Code session`);
  }
  const model = optionalString(consult, "consult", "model");
  if (editor && model !== undefined) {
    throw new ConfigError(`"consult.model" has no effect with "consult.editor": the Claude Code session uses its own model`);
  }

  return {
    ...(command ? { command } : {}),
    ...(profile ? { profile } : {}),
    ...(editor ? { editor: "claude-code" as const } : {}),
    ...(session ? { session } : {}),
    ...(model === undefined || model.trim() === "" ? {} : { model: model.trim() }),
    // Per session. A consultation is paid and slow; three is enough to unstick
    // a task, and a loop that asks every turn is visible as a refusal.
    maxCalls:
      optionalNumber(consult, "consult", "maxCalls", { integer: true, min: 1, max: 50 }) ?? 3,
    // Ten minutes: the consultant reads files itself before it answers. Thirty
    // through the editor, where a person reads the request and sends it.
    timeoutMs:
      optionalNumber(consult, "consult", "timeoutMs", {
        integer: true,
        min: 30_000,
        max: 1_800_000,
      }) ?? (editor ? 1_800_000 : 600_000),
    maxDiffChars:
      optionalNumber(consult, "consult", "maxDiffChars", {
        integer: true,
        min: 0,
        max: 200_000,
      }) ?? 30_000,
  };
}
