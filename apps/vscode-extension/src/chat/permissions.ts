/**
 * The chat's permission mode — Profile, Ask, Allow or Deny, the same four the
 * CLI's /permissions and the web page offer — and how it meets the profile.
 * Pure, with no editor or Node dependency: the session, the view and the
 * webview bundle all read the same rules from here.
 *
 * Measured in real sessions: two on profiles that say `ask` ran 94 and
 * 3 mutating calls without a single question, because the chat was on
 * "Allow" (then called "Approve for me"). The transcript recorded each as
 * `tools.terminalPolicy=allow` — a setting the profile does not have — and
 * nothing on screen told a command that was asked about from one that was not.
 */

import type { PolicyDecision } from "@localharness/protocol";

export type ChatPermissionMode = "profile" | "ask" | "allow" | "deny";

export const CHAT_PERMISSION_MODES: readonly ChatPermissionMode[] = ["profile", "ask", "allow", "deny"];

export function isChatPermissionMode(value: unknown): value is ChatPermissionMode {
  return typeof value === "string" && (CHAT_PERMISSION_MODES as readonly string[]).includes(value);
}

type Policy = "ask" | "allow" | "deny";

interface AdmissionPolicies {
  fileWritesPolicy: Policy;
  terminalPolicy: Policy;
}

interface SessionPolicies extends AdmissionPolicies {
  mcpPolicy?: Policy;
  mcpReadOnlyPolicy?: Policy;
  delegationPolicy?: Policy;
  browserPolicy?: Policy;
}

/**
 * Where a new chat starts, as before the selector had four modes: Allow when
 * the profile allows both file writes and the terminal, Ask otherwise. Not
 * Profile: a profile that allows writes but denies the terminal would then
 * apply its edits without the Accept/Undo review the editor has always
 * shown for them (pinned by test/parity). Profile and Deny are choices.
 */
export function initialPermissionMode(tools: AdmissionPolicies): ChatPermissionMode {
  return tools.fileWritesPolicy === "allow" && tools.terminalPolicy === "allow" ? "allow" : "ask";
}

/**
 * The profile's tools under a mode. A `deny` written in the profile holds
 * under every mode (the CLI's `sessionPolicy` rule).
 *
 * - Profile: as written.
 * - Ask and Allow: file writes and the terminal, as the editor's two
 *   positions always did; MCP and delegation stay as the profile says, so a
 *   chat that starts on Ask does not start asking about a consultant whose
 *   own preview is the gate (test/contract pins it). This is narrower than
 *   the CLI and the web host, where they set all four.
 * - Allow also admits the MCP tools a server declares read-only
 *   (`mcpReadOnlyPolicy`): a chat that runs any command line without asking
 *   waited fifteen minutes on a memory search. MCP tools that write still
 *   follow the profile. Ask leaves them as the profile says.
 * - Deny: all four refused, as everywhere.
 *
 * `destructiveCommands` is not a session mode either: under Allow, `rm -rf`
 * and the other destructive command lines are still confirmed.
 * `webPolicy` and `sensitiveFiles` are not session modes and never change.
 */
export function toolsUnderMode<T extends SessionPolicies>(tools: T, mode: ChatPermissionMode): T {
  if (mode === "profile") return tools;
  const keep = (policy: Policy | undefined): Policy => (policy === "deny" ? "deny" : mode);
  // The browser follows the session mode like file writes and the terminal: its effects are outside the workspace.
  const browser = tools.browserPolicy === undefined ? {} : { browserPolicy: mode === "deny" ? ("deny" as const) : keep(tools.browserPolicy) };
  if (mode === "deny") {
    return { ...tools, fileWritesPolicy: "deny", terminalPolicy: "deny", mcpPolicy: "deny", delegationPolicy: "deny", ...browser };
  }
  const readOnlyMcp = mode === "allow" ? { mcpReadOnlyPolicy: keep(tools.mcpReadOnlyPolicy) } : {};
  return { ...tools, fileWritesPolicy: keep(tools.fileWritesPolicy), terminalPolicy: keep(tools.terminalPolicy), ...browser, ...readOnlyMcp };
}

/**
 * The mode of a chat that continues under another profile.
 *
 * A switch never relaxes a chat: it stays on Allow only if the new profile
 * itself allows file writes and the terminal, and otherwise goes to Ask. An approval given under one profile is not one given under the
 * next — the next may ask because it reaches a remote endpoint, or a model
 * that is trusted less. Profile, Ask and Deny stay where the user put them.
 * `dropped` says the user has to be told.
 */
export function permissionModeAfterProfileSwitch(
  previous: ChatPermissionMode,
  next: AdmissionPolicies,
): { mode: ChatPermissionMode; dropped: boolean } {
  if (previous !== "allow") return { mode: previous, dropped: false };
  return initialPermissionMode(next) === "allow" ? { mode: "allow", dropped: false } : { mode: "ask", dropped: true };
}

/** How a call admitted by the chat's preset alone is recorded and recognized. */
// The wording is what older transcripts carry and isChatApproval recognises:
// it keeps the label the mode had when they were written.
export const CHAT_APPROVAL_REASON = 'approved by "Approve for me" in this chat, not asked';

/**
 * The decision the transcript records. `session` is the ruling under the
 * chat's preset, `profile` the one the profile alone would have given. When
 * the first admits what the second would have asked about, the reason says
 * so, instead of naming a profile setting that does not exist.
 */
export function chatAdmission(session: PolicyDecision, profile: PolicyDecision): PolicyDecision {
  return session.ruling === "allowed" && profile.ruling === "needs_confirmation"
    ? { ruling: "allowed", reason: `${CHAT_APPROVAL_REASON} (profile: ${profile.reason})` }
    : session;
}

/** Whether a recorded decision was the chat's preset answering for the user. */
export function isChatApproval(decision: { ruling?: unknown; reason?: unknown }): boolean {
  return (
    decision.ruling === "allowed" &&
    typeof decision.reason === "string" &&
    decision.reason.startsWith(CHAT_APPROVAL_REASON)
  );
}
