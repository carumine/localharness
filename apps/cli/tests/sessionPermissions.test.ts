import { describe, expect, it } from "vitest";
import { validateConfig } from "@localharness/core";
import {
  configForSession,
  configWithSessionPermissions,
  permissionsSummary,
} from "../src/chat/sessionPermissions.js";

describe("configWithSessionPermissions", () => {
  it("overrides interactive policies without mutating the profile", () => {
    const profile = validateConfig(undefined);
    const effective = configWithSessionPermissions(profile, "allow");
    expect(effective.tools).toMatchObject({
      fileWritesPolicy: "allow",
      terminalPolicy: "allow",
      mcpPolicy: "allow",
    });
    expect(profile.tools.fileWritesPolicy).toBe("ask");
  });

  it("moves browserPolicy with the session, but never lifts a profile deny", () => {
    const profile = validateConfig({ browser: { enabled: true } });
    expect(configWithSessionPermissions(profile, "allow").tools.browserPolicy).toBe("allow");
    expect(permissionsSummary(configWithSessionPermissions(profile, "allow"))).toContain("browser allow");
    const denied = validateConfig({ browser: { enabled: true }, tools: { browserPolicy: "deny" } });
    expect(configWithSessionPermissions(denied, "allow").tools.browserPolicy).toBe("deny");
    expect(permissionsSummary(validateConfig({}))).not.toContain("browser");
  });

  it("returns the profile unchanged for profile mode", () => {
    const profile = validateConfig(undefined);
    expect(configWithSessionPermissions(profile, "profile")).toBe(profile);
  });
});

describe("configForSession", () => {
  // The two overrides used to be written into the live config one at a time,
  // each starting again from the profile, so setting either one reverted the
  // other: `/permissions deny` followed by `/ssh allow` handed the session back
  // the profile's write and shell policies while the status line still said
  // `deny`.
  it("keeps both session overrides applied at once", () => {
    const profile = validateConfig(undefined);
    const effective = configForSession(profile, "deny", "allow");
    expect(effective.tools).toMatchObject({
      fileWritesPolicy: "deny",
      terminalPolicy: "deny",
      mcpPolicy: "deny",
      sshPolicy: "allow",
    });
  });

  it("restores only the overridden half when one returns to the profile", () => {
    const profile = validateConfig(undefined);
    expect(configForSession(profile, "deny", "profile").tools).toMatchObject({
      fileWritesPolicy: "deny",
      sshPolicy: profile.tools.sshPolicy,
    });
    expect(configForSession(profile, "profile", "allow").tools).toMatchObject({
      fileWritesPolicy: profile.tools.fileWritesPolicy,
      sshPolicy: "allow",
    });
  });

  it("leaves the profile object untouched", () => {
    const profile = validateConfig(undefined);
    configForSession(profile, "deny", "allow");
    expect(profile.tools.fileWritesPolicy).toBe("ask");
    expect(profile.tools.sshPolicy).toBe("blocked");
  });
});

describe("webPolicy and sensitiveFiles are the profile's, not the session's", () => {
  it("survive /permissions allow", () => {
    const profile = validateConfig({ tools: { webPolicy: "deny", sensitiveFiles: "deny" } });
    const effective = configWithSessionPermissions(profile, "allow");
    expect(effective.tools.webPolicy).toBe("deny");
    expect(effective.tools.sensitiveFiles).toBe("deny");
  });

  it("are shown in the access summary only when tightened", () => {
    expect(permissionsSummary(validateConfig(undefined))).toBe("file ask · shell ask · ssh blocked");
    expect(permissionsSummary(validateConfig({ tools: { webPolicy: "deny", sensitiveFiles: "ask" } }))).toBe(
      "file ask · shell ask · ssh blocked · web deny · secrets ask",
    );
  });
});

describe("a deny written in the profile", () => {
  // The profile's deny is its promise (no terminal on a client's laptop): no
  // session mode lifts it, while `deny` still tightens everything.
  const denying = () => {
    const profile = validateConfig(undefined);
    return { ...profile, tools: { ...profile.tools, terminalPolicy: "deny" as const } };
  };

  it("survives allow and ask", () => {
    for (const mode of ["allow", "ask"] as const) {
      const tools = configWithSessionPermissions(denying(), mode).tools;
      expect(tools.terminalPolicy).toBe("deny");
      expect(tools.fileWritesPolicy).toBe(mode);
      expect(tools.mcpPolicy).toBe(mode);
    }
  });

  it("is still joined by a deny session on every knob", () => {
    expect(configWithSessionPermissions(denying(), "deny").tools).toMatchObject({
      fileWritesPolicy: "deny",
      terminalPolicy: "deny",
      mcpPolicy: "deny",
    });
  });
});
