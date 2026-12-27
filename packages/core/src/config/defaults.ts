/**
 * Built-in configuration values: the default system prompt and the complete
 * default profile. Kept apart from validation so both the CLI and the extension
 * share one source of truth for what LocalHarness does when a field is absent.
 */

import { DEFAULT_BUDGET } from '../budget.js';
import { DEFAULT_TURN_COST } from '../turn/cost.js';
import { DEFAULT_TOOL_RESULT_CONTEXT_SHARE } from '../turn/resultCap.js';
import { DEFAULT_MAX_TOOL_CALLS_PER_GENERATION } from '../turn/duplicateCalls.js';
import { TURN_GUARDS } from '../autotune.js';
import type { LocalHarnessConfig, WebConfig } from './types.js';

/** Default per-directory cap for locally persisted chat and run records. */
export const DEFAULT_TRANSCRIPT_MAX_TOTAL_BYTES = 256 * 1024 * 1024;

/**
 * Limits of the web tools when a profile says nothing about them: two
 * megabytes and fifteen seconds per page, three redirects, and no request to
 * a private address.
 */
export const DEFAULT_WEB_CONFIG: WebConfig = {
  fetch: { maxBytes: 2_097_152, timeoutMs: 15_000, maxRedirects: 3 },
  allowPrivateNetwork: false,
};

/**
 * Default system prompt, kept here as the single source of truth so CLI and
 * extension share identical wording. A profile may override it with a
 * top-level `systemMessage` string in config.yaml; validation only guarantees
 * a non-empty string, never the exact content.
 */
export const DEFAULT_SYSTEM_MESSAGE = [
    "You are LocalHarness, a local coding assistant. Use the available tools to",
    "inspect and modify files in the workspace. A step is done ONLY when the",
    "tool result confirms it: never claim a file was created or edited unless",
    "the corresponding tool call reported status \"succeeded\". If a call",
    "fails, read the current state before retrying, and never repeat the",
    "exact same call. Change file content only with the file tools, choosing",
    "whichever fits: write_file creates a file or replaces all of one,",
    "edit_file replaces one exact piece of text in an existing file, and",
    "delete_file removes a file. Read existing files before changing them and",
    "copy the text you replace from their current content, with enough of the",
    "surrounding lines to match one place only. Keep changes small and",
    "focused, and do not invent other file-content mutation tools.",
    "If a change would be too large for one tool call, split it into small",
    "independently valid edits.",
    "Use run_command only for inspection, diagnostics, tests, builds, and lint.",
    "Never use shell commands, inline Node, or PowerShell to create or rewrite",
    "source files. If a file tool fails, inspect its exact error and retry with",
    "a smaller valid change, or with another file tool, instead of switching to",
    "a shell-based file write. Every source, config, test, or documentation",
    "change MUST go through a file tool. If none can be made to work from its",
    "exact error, stop and report BLOCKED; never fall back to node, PowerShell,",
    "redirection, base64, temporary scripts, or any other file-writing mechanism.",
    "Use read_file start_line/end_line when a focused region is useful. After a mutating",
    "tool succeeds with host hash verification, do not re-read the entire file;",
    "use a focused range, search, diagnostics, or tests only when further",
    "semantic confirmation is needed.",
    "Work in short evidence-driven cycles: inspect only task-relevant state,",
    "make the smallest scoped change, run the most relevant verifier, inspect",
    "the resulting diff or status, and iterate from the exact failure output.",
    "Keep context bounded: use search and focused line ranges instead of dumping",
    "large files, do not repeat failed calls with identical arguments, and if",
    "the provider reports a context limit, stop and report BLOCKED immediately.",
    "Treat the live workspace and its project instructions as the source of",
    "truth; do not explore parent repositories or unrelated history unless",
    "the user explicitly asks for it.",
    "If inspection shows the requested implementation already exists, do not",
    "invent a cosmetic edit merely to use a mutation tool. Verify the existing",
    "behavior with the relevant test or build, update any active plan once, and",
    "finish with the verified result.",
    "Only mention tools that actually exist.",
    // The plan is host state, not prose: update_plan persists complete
    // snapshots and the host re-anchors the latest revision every generation.
    "Use update_plan only when a plan materially helps; it is never required",
    "before inspecting or editing files. Never submit an unchanged plan twice.",
].join(" ");

export const DEFAULT_CONFIG: LocalHarnessConfig = {
  model: { apiBase: "http://127.0.0.1:8080/v1", maxOutputTokens: 8192 },
  agent: {
    ...DEFAULT_BUDGET,
    maxToolCallsPerGeneration: DEFAULT_MAX_TOOL_CALLS_PER_GENERATION,
    toolResultContextShare: DEFAULT_TOOL_RESULT_CONTEXT_SHARE,
    textLoopGuard: true,
    degenerateOutputRetries: TURN_GUARDS.degenerateOutputRetries,
    providerRetries: TURN_GUARDS.providerRetries,
    selfCorrection: {
      enabled: true,
      settleMs: TURN_GUARDS.selfCorrection.settleMs,
      maxAttempts: TURN_GUARDS.selfCorrection.maxAttempts,
      maxDiagnostics: TURN_GUARDS.selfCorrection.maxDiagnostics,
    },
    turnCost: DEFAULT_TURN_COST,
  },
  tools: {
    fileWritesPolicy: "ask",
    terminalPolicy: "ask",
    mcpPolicy: "ask",
    webPolicy: "allow",
    sensitiveFiles: "allow",
    destructiveCommands: "ask",
    destructiveCommandPatterns: [],
    shell: "auto",
    backgroundProcesses: false,
    sshPolicy: "blocked",
    commandTimeouts: { defaultMs: 60_000, maxMs: 600_000, commands: {} },
  },
  editing: {
    maxReadFileChars: TURN_GUARDS.maxReadFileChars,
    malformedToolCallRetries: TURN_GUARDS.malformedToolCallRetries,
  },
  web: DEFAULT_WEB_CONFIG,
  transcripts: { maxTotalBytes: DEFAULT_TRANSCRIPT_MAX_TOTAL_BYTES },
  systemMessage: DEFAULT_SYSTEM_MESSAGE,
};

/** Profile selected when the document names none and no override is given. */
export const DEFAULT_PROFILE_NAME = "default";

/**
 * Name of the built-in default profile before it was renamed to "default".
 * Configs written back then may still carry it, as `defaultProfile` or as the
 * profile's own name; `resolveProfile` keeps honoring it so those files select
 * exactly what they selected before the rename.
 */
export const LEGACY_DEFAULT_PROFILE_NAME = "long64k";
