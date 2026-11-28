/** Session-only permission overrides, separate from persisted profile config. */

import type { LocalHarnessConfig } from "@localharness/core";

export type SessionPermissionMode = "profile" | "ask" | "allow" | "deny";
export type SessionSshMode = "allow" | "deny" | "profile";
/** Apply one visible session mode without mutating the catalog's profile object. */
/**
 * `tools.webPolicy` and `tools.sensitiveFiles` are not session modes: they are
 * what a profile written for confidential code promises, and `/permissions
 * allow` must not quietly reopen the web or the `.env`. They stay as the
 * profile set them, and the summary shows them when they are not the default.
 */
export function configWithSessionPermissions(
  profile: LocalHarnessConfig,
  mode: SessionPermissionMode,
): LocalHarnessConfig {
  if (mode === "profile") return profile;
  const tools = profile.tools;
  return {
    ...profile,
    tools: {
      ...tools,
      fileWritesPolicy: sessionPolicy(tools.fileWritesPolicy, mode),
      terminalPolicy: sessionPolicy(tools.terminalPolicy, mode),
      mcpPolicy: sessionPolicy(tools.mcpPolicy, mode),
      delegationPolicy: sessionPolicy(tools.delegationPolicy, mode),
      browserPolicy: sessionPolicy(tools.browserPolicy, mode),
      // Stated in the profile, it follows the mode like mcpPolicy; absent, it
      // already does. destructiveCommands is not a session mode.
      ...(tools.mcpReadOnlyPolicy === undefined
        ? {}
        : { mcpReadOnlyPolicy: sessionPolicy(tools.mcpReadOnlyPolicy, mode) }),
    },
  };
}

/**
 * One knob under a session mode. A `deny` written in the profile is the
 * profile's promise (no terminal on a client's laptop, say), and no session
 * mode lifts it: `/permissions allow` or `ask` loosens what the profile asks
 * about, never what it denies. A `deny` session still tightens everything.
 * The web host applies the same rule (apps/web/src/host/session.ts).
 */
export function sessionPolicy<P extends string | undefined>(
  profilePolicy: P,
  mode: Exclude<SessionPermissionMode, "profile">,
): P | Exclude<SessionPermissionMode, "profile"> {
  return profilePolicy === "deny" ? profilePolicy : mode;
}
/** Override only the SSH policy for this session, without touching other knobs. */
export function configWithSshPolicy(
  profile: LocalHarnessConfig,
  sshMode: SessionSshMode,
): LocalHarnessConfig {
  if (sshMode === "profile") return profile;
  return {
    ...profile,
    tools: {
      ...profile.tools,
      sshPolicy: sshMode === "allow" ? "allow" : "blocked",
    },
  };
}

/**
 * The session's whole view of a profile: both overrides composed in one place.
 *
 * Each override used to be written into the live config on its own, and each
 * one started again from the pristine profile — so `/ssh` silently reverted
 * whatever `/permissions` had set (a `deny` session quietly went back to the
 * profile's policies while the status line still said `deny`), and a profile
 * switch dropped both. They are two independent pieces of session state, so
 * they are applied together, on top of the profile, every time. The web
 * surface composes them the same way in `effectiveConfig()`.
 */
export function configForSession(
  profile: LocalHarnessConfig,
  permissions: SessionPermissionMode,
  ssh: SessionSshMode,
): LocalHarnessConfig {
  return configWithSshPolicy(
    configWithSessionPermissions(profile, permissions),
    ssh,
  );
}

export function permissionModeLabel(mode: SessionPermissionMode): string {
  return mode;
}

export function permissionsSummary(config: LocalHarnessConfig): string {
  return [
    `file ${config.tools.fileWritesPolicy}`,
    `shell ${config.tools.terminalPolicy}`,
    `ssh ${config.tools.sshPolicy}`,
    config.mcp ? `mcp ${config.tools.mcpPolicy}` : undefined,
    config.browser ? `browser ${config.tools.browserPolicy}` : undefined,
    (config.tools.webPolicy ?? "allow") === "allow" ? undefined : `web ${config.tools.webPolicy}`,
    (config.tools.sensitiveFiles ?? "allow") === "allow" ? undefined : `secrets ${config.tools.sensitiveFiles}`,
  ]
    .filter(Boolean)
    .join(" · ");
}
