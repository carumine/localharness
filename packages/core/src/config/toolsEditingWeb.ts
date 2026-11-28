/**
 * Validators and builders for the tools, editing, web and transcripts sections
 * of a LocalHarness configuration. Kept in a dedicated module so the key lists
 * and the construction logic travel together, and validate.ts stays focused
 * on the document-level orchestration.
 */

import {
  DEFAULT_CONFIG,
  DEFAULT_TRANSCRIPT_MAX_TOTAL_BYTES,
  DEFAULT_WEB_CONFIG,
} from "./defaults.js";
import { MIN_REASONING_MAX_BYTES } from "../reasoningRecord.js";
import {
  asSection,
  ConfigError,
  optionalBoolean,
  optionalLiteral,
  optionalNumber,
  rejectUnknownKeys,
  section,
} from "./primitives.js";
import type {
  CommandTimeoutsConfig,
  EditingConfig,
  ToolsConfig,
  TranscriptsConfig,
  WebConfig,
} from "./types.js";

export const TOOLS_KEYS = [
  "fileWritesPolicy",
  "terminalPolicy",
  "mcpPolicy",
  "delegationPolicy",
  "webPolicy",
  "sensitiveFiles",
  "browserPolicy",
  "mcpReadOnlyPolicy",
  "destructiveCommands",
  "destructiveCommandPatterns",
  "shell",
  "backgroundProcesses",
  "extendedCodeIntelligence",
  "sshPolicy",
  "commandTimeouts",
] as const;

/**
 * Open `tools:`. `networkPolicy` ruled on the web tools until they stopped
 * needing permission; a profile that still sets it is told so by name, since
 * a `deny` silently ignored would be a file that says one thing and does
 * another.
 */
export function toolsSection(root: Record<string, unknown>): Record<string, unknown> {
  const tools = asSection(root, "tools");
  if (tools.networkPolicy !== undefined) {
    throw new ConfigError(
      `"tools.networkPolicy" was removed: the web tools are ruled by "tools.webPolicy" (ask | allow | deny, default allow). Rename the line`,
    );
  }
  rejectUnknownKeys(tools, "tools", TOOLS_KEYS);
  return tools;
}

export const COMMAND_TIMEOUTS_KEYS =["defaultMs", "maxMs", "commands"] as const;

/** One second to one hour: below, nothing finishes; above, nothing is supervised. */
const COMMAND_TIMEOUT_RANGE = { integer: true, min: 1_000, max: 3_600_000 } as const;
const MAX_COMMAND_TIMEOUT_ENTRIES = 32;
const MAX_COMMAND_PATTERN_CHARS = 200;

/**
 * `tools.commandTimeouts`, each part optional over the built-in default. The
 * `commands` map is the one free-form table in the tools section, so its
 * values are checked one by one: a timeout that read as a string would
 * otherwise become "no timeout at all" at the first comparison.
 */
export function buildCommandTimeouts(
  section: Record<string, unknown>,
): CommandTimeoutsConfig {
  const path = "tools.commandTimeouts";
  const defaults = DEFAULT_CONFIG.tools.commandTimeouts;
  // Either one stated alone moves the other out of its way: a default above
  // the built-in ceiling raises the ceiling, a ceiling below the built-in
  // default lowers the default. Only two stated values can contradict.
  const statedMax = optionalNumber(section, path, "maxMs", COMMAND_TIMEOUT_RANGE);
  const statedDefault = optionalNumber(section, path, "defaultMs", COMMAND_TIMEOUT_RANGE);
  const maxMs = statedMax ?? Math.max(defaults.maxMs, statedDefault ?? 0);
  const defaultMs = statedDefault ?? Math.min(defaults.defaultMs, maxMs);
  if (defaultMs > maxMs) {
    throw new ConfigError(`"${path}.defaultMs" must be <= "${path}.maxMs" (${maxMs})`);
  }
  const raw = section.commands;
  if (raw !== undefined && (typeof raw !== "object" || raw === null || Array.isArray(raw))) {
    throw new ConfigError(
      `"${path}.commands" must be an object mapping command text to a timeout in ms`,
    );
  }
  const table = (raw ?? {}) as Record<string, unknown>;
  const patterns = Object.keys(table);
  if (patterns.length > MAX_COMMAND_TIMEOUT_ENTRIES) {
    throw new ConfigError(
      `"${path}.commands" may list at most ${MAX_COMMAND_TIMEOUT_ENTRIES} commands`,
    );
  }
  const commands: Record<string, number> = {};
  for (const pattern of patterns) {
    if (pattern.trim() === "" || pattern.length > MAX_COMMAND_PATTERN_CHARS) {
      throw new ConfigError(
        `"${path}.commands" keys must be non-empty command text of at most ${MAX_COMMAND_PATTERN_CHARS} characters`,
      );
    }
    commands[pattern] = optionalNumber(
      table,
      `${path}.commands`,
      pattern,
      COMMAND_TIMEOUT_RANGE,
    )!;
  }
  return { defaultMs, maxMs, commands };
}

export const EDITING_KEYS = ["maxReadFileChars", "malformedToolCallRetries"] as const;

const ADMISSION_POLICIES = ["ask", "allow", "deny"] as const;
const SSH_POLICIES = ["blocked", "allow"] as const;
export const SHELL_CHOICES = ["auto", "powershell", "cmd", "sh", "bash"] as const;

/** The admission policies, read in a fixed order. */
export function buildPolicies(
  tools: Record<string, unknown>,
): Omit<
  ToolsConfig,
  "shell" | "backgroundProcesses" | "extendedCodeIntelligence" | "commandTimeouts"
> {
  const defaults = DEFAULT_CONFIG.tools;
  return {
    fileWritesPolicy:
      optionalLiteral(tools, "tools", "fileWritesPolicy", ADMISSION_POLICIES) ??
      defaults.fileWritesPolicy,
    terminalPolicy:
      optionalLiteral(tools, "tools", "terminalPolicy", ADMISSION_POLICIES) ??
      defaults.terminalPolicy,
    mcpPolicy:
      optionalLiteral(tools, "tools", "mcpPolicy", ADMISSION_POLICIES) ??
      defaults.mcpPolicy,
    delegationPolicy:
      optionalLiteral(tools, "tools", "delegationPolicy", ADMISSION_POLICIES) ??
      defaults.delegationPolicy,
    webPolicy:
      optionalLiteral(tools, "tools", "webPolicy", ADMISSION_POLICIES) ??
      defaults.webPolicy,
    sensitiveFiles:
      optionalLiteral(tools, "tools", "sensitiveFiles", ADMISSION_POLICIES) ??
      defaults.sensitiveFiles,
    browserPolicy:
      optionalLiteral(tools, "tools", "browserPolicy", ADMISSION_POLICIES) ??
      defaults.browserPolicy,
    sshPolicy:
      optionalLiteral(tools, "tools", "sshPolicy", SSH_POLICIES) ??
      defaults.sshPolicy,
    destructiveCommands:
      optionalLiteral(tools, "tools", "destructiveCommands", ADMISSION_POLICIES) ??
      defaults.destructiveCommands ??
      "ask",
    destructiveCommandPatterns: destructiveCommandPatterns(tools),
    ...optionalMcpReadOnlyPolicy(tools),
  };
}

const MAX_DESTRUCTIVE_PATTERNS = 32;

/** `tools.destructiveCommandPatterns`: a short list of non-empty command text. */
function destructiveCommandPatterns(tools: Record<string, unknown>): string[] {
  const raw = tools.destructiveCommandPatterns;
  if (raw === undefined) return [];
  const path = "tools.destructiveCommandPatterns";
  if (
    !Array.isArray(raw) ||
    raw.length > MAX_DESTRUCTIVE_PATTERNS ||
    raw.some(
      (entry) =>
        typeof entry !== "string" || entry.trim() === "" || entry.length > MAX_COMMAND_PATTERN_CHARS,
    )
  ) {
    throw new ConfigError(
      `"${path}" must be a list of at most ${MAX_DESTRUCTIVE_PATTERNS} non-empty command texts of at most ${MAX_COMMAND_PATTERN_CHARS} characters`,
    );
  }
  return [...(raw as string[])];
}

/** Present only when stated: absent, read-only MCP tools follow `mcpPolicy`. */
function optionalMcpReadOnlyPolicy(
  tools: Record<string, unknown>,
): Pick<ToolsConfig, "mcpReadOnlyPolicy"> {
  const policy = optionalLiteral(tools, "tools", "mcpReadOnlyPolicy", ADMISSION_POLICIES);
  return policy === undefined ? {} : { mcpReadOnlyPolicy: policy };
}

export function buildEditing(editing: Record<string, unknown>): EditingConfig {
  return {
    maxReadFileChars:
      optionalNumber(editing, "editing", "maxReadFileChars", {
        integer: true,
        min: 1_024,
        max: 262_144,
      }) ?? DEFAULT_CONFIG.editing.maxReadFileChars,
    malformedToolCallRetries:
      optionalNumber(editing, "editing", "malformedToolCallRetries", {
        integer: true,
        min: 0,
        max: 3,
      }) ?? DEFAULT_CONFIG.editing.malformedToolCallRetries,
  };
}

/**
 * The web section, validated fail-closed like every other. It only tunes
 * limits: an absent section, or an absent field, takes the default, and the
 * web tools themselves are always on.
 *
 * `web.search` named the search service of an earlier version. Search needs
 * no service now, so a profile that still carries the section is told to
 * drop it — by name, rather than as an unknown key that reads like a typo.
 */
export function buildWeb(root: Record<string, unknown>): WebConfig {
  const web = asSection(root, "web");
  if (web.search !== undefined) {
    throw new ConfigError(
      `"web.search" was removed: web_search needs no backend, endpoint or key any more. Delete the section`,
    );
  }
  rejectUnknownKeys(web, "web", ["fetch", "allowPrivateNetwork"]);
  const fetchSection = section(
    web,
    "fetch",
    ["maxBytes", "timeoutMs", "maxRedirects"],
    "web.fetch",
  );
  const defaults = DEFAULT_WEB_CONFIG;
  return {
    fetch: {
      maxBytes:
        optionalNumber(fetchSection, "web.fetch", "maxBytes", {
          integer: true,
          min: 4_096,
          max: 16_777_216,
        }) ?? defaults.fetch.maxBytes,
      timeoutMs:
        optionalNumber(fetchSection, "web.fetch", "timeoutMs", {
          integer: true,
          min: 1_000,
          max: 120_000,
        }) ?? defaults.fetch.timeoutMs,
      maxRedirects:
        optionalNumber(fetchSection, "web.fetch", "maxRedirects", {
          integer: true,
          min: 0,
          max: 5,
        }) ?? defaults.fetch.maxRedirects,
    },
    allowPrivateNetwork:
      optionalBoolean(web, "web", "allowPrivateNetwork") ??
      defaults.allowPrivateNetwork,
  };
}

export const TRANSCRIPTS_KEYS = ["maxTotalBytes", "reasoning", "reasoningMaxBytes"] as const;

/**
 * An explicit section requires a cap; an absent one uses the privacy default.
 *
 * `reasoning` is off unless the section says `true`: the reasoning is the
 * largest part of what a local model generates (more than half of its tokens
 * in the measured sessions) and it quotes what the model read, so a profile
 * opts in. The two reasoning keys appear in the validated config only when the
 * profile wrote them, so a profile without them validates as before.
 */
export function buildTranscripts(
  transcripts: Record<string, unknown>,
  enabled: boolean,
): TranscriptsConfig | undefined {
  const maxTotalBytes = optionalNumber(
    transcripts,
    "transcripts",
    "maxTotalBytes",
    { integer: true, min: 1_048_576 },
  );
  if (!enabled) {
    return { maxTotalBytes: DEFAULT_TRANSCRIPT_MAX_TOTAL_BYTES };
  }
  if (maxTotalBytes === undefined) {
    throw new ConfigError(
      `"transcripts.maxTotalBytes" is required when the transcripts section is present`,
    );
  }
  const reasoning = optionalBoolean(transcripts, "transcripts", "reasoning");
  const reasoningMaxBytes = optionalNumber(
    transcripts,
    "transcripts",
    "reasoningMaxBytes",
    { integer: true, min: MIN_REASONING_MAX_BYTES, max: 16_777_216 },
  );
  if (reasoningMaxBytes !== undefined && reasoning !== true) {
    throw new ConfigError(
      `"transcripts.reasoningMaxBytes" is only meaningful with "transcripts.reasoning: true"`,
    );
  }
  return {
    maxTotalBytes,
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(reasoningMaxBytes === undefined ? {} : { reasoningMaxBytes }),
  };
}
