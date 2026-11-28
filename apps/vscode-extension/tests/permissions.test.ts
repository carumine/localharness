/**
 * The chat's admission preset against the profile: where a chat starts, what
 * a profile switch may carry, and how an unasked call is recorded.
 */

import { policyFromConfig, validateConfig } from "@localharness/core";
import type { ToolSpec } from "@localharness/protocol";
import { describe, expect, it } from "vitest";
import {
  chatAdmission,
  CHAT_APPROVAL_REASON,
  CHAT_PERMISSION_MODES,
  initialPermissionMode,
  isChatApproval,
  isChatPermissionMode,
  permissionModeAfterProfileSwitch,
  toolsUnderMode,
} from "../src/chat/permissions.js";

const ask = { fileWritesPolicy: "ask", terminalPolicy: "ask" } as const;
const allow = { fileWritesPolicy: "allow", terminalPolicy: "allow" } as const;

describe("initialPermissionMode", () => {
  it("starts on Allow only when the profile allows both, on Ask otherwise (the review stays)", () => {
    expect(initialPermissionMode(ask)).toBe("ask");
    expect(initialPermissionMode(allow)).toBe("allow");
    expect(initialPermissionMode({ fileWritesPolicy: "allow", terminalPolicy: "deny" })).toBe("ask");
    expect(initialPermissionMode(validateConfig({}).tools)).toBe("ask");
  });
});

describe("toolsUnderMode", () => {
  const tools = { ...validateConfig({}).tools, terminalPolicy: "deny" } as const;

  it("leaves the profile as written under Profile", () => {
    expect(toolsUnderMode(tools, "profile")).toBe(tools);
  });

  it("sets writes and terminal under Ask and Allow, never lifting a deny, and leaves MCP and delegation", () => {
    for (const mode of ["ask", "allow"] as const) {
      const under = toolsUnderMode(tools, mode);
      expect(under.fileWritesPolicy, mode).toBe(mode);
      expect(under.terminalPolicy, mode).toBe("deny");
      expect(under.mcpPolicy, mode).toBe(tools.mcpPolicy);
      expect(under.delegationPolicy, mode).toBe(tools.delegationPolicy);
      expect(under.webPolicy, mode).toBe(tools.webPolicy);
    }
  });

  // On "Approve for me" a read-only memory search waited fifteen
  // minutes for a question that no command line was asked.
  it("admits the MCP tools a server declares read-only under Allow only", () => {
    const base = validateConfig({}).tools;
    expect(toolsUnderMode(base, "allow").mcpReadOnlyPolicy).toBe("allow");
    expect(toolsUnderMode(base, "ask").mcpReadOnlyPolicy).toBeUndefined();
    expect(toolsUnderMode({ ...base, mcpReadOnlyPolicy: "deny" as const }, "allow").mcpReadOnlyPolicy).toBe("deny");
    // Writing MCP tools and destructive command lines are not session modes.
    expect(toolsUnderMode(base, "allow").mcpPolicy).toBe(base.mcpPolicy);
    expect(toolsUnderMode(base, "allow").destructiveCommands).toBe("ask");
  });

  it("refuses all four under Deny", () => {
    const under = toolsUnderMode(tools, "deny");
    expect([under.fileWritesPolicy, under.terminalPolicy, under.mcpPolicy, under.delegationPolicy]).toEqual(["deny", "deny", "deny", "deny"]);
    expect(under.webPolicy).toBe(tools.webPolicy);
  });

  it("knows exactly the four modes", () => {
    expect(CHAT_PERMISSION_MODES).toEqual(["profile", "ask", "allow", "deny"]);
    expect(isChatPermissionMode("approve")).toBe(false);
  });
});

describe("permissionModeAfterProfileSwitch", () => {
  it("never carries Allow onto a profile that asks: back to Ask, and says so", () => {
    expect(permissionModeAfterProfileSwitch("allow", ask)).toEqual({ mode: "ask", dropped: true });
  });

  it("keeps Allow between two profiles that allow, and every other mode where it is", () => {
    expect(permissionModeAfterProfileSwitch("allow", allow)).toEqual({ mode: "allow", dropped: false });
    for (const mode of ["profile", "ask", "deny"] as const) {
      expect(permissionModeAfterProfileSwitch(mode, allow)).toEqual({ mode, dropped: false });
      expect(permissionModeAfterProfileSwitch(mode, ask)).toEqual({ mode, dropped: false });
    }
  });
});

describe("chatAdmission", () => {
  const terminal: ToolSpec = {
    name: "run_command",
    description: "",
    parameters: { type: "object", properties: {} },
    readonly: false,
    category: "terminal",
  };
  const request = { callId: "c1", name: "run_command", arguments: { command: "make install" } };
  const profile = validateConfig({}).tools;
  const approved = { ...profile, fileWritesPolicy: "allow", terminalPolicy: "allow" } as const;

  it("records a call the chat admitted over a profile that asks as exactly that", () => {
    const decision = chatAdmission(
      policyFromConfig(approved)(request, terminal),
      policyFromConfig(profile)(request, terminal),
    );
    expect(decision).toEqual({
      ruling: "allowed",
      reason: `${CHAT_APPROVAL_REASON} (profile: tools.terminalPolicy=ask)`,
    });
    expect(isChatApproval(decision)).toBe(true);
  });

  it("leaves every other decision as the policy gave it", () => {
    // The profile itself allows: nothing was waived.
    const allowed = policyFromConfig(approved)(request, terminal);
    expect(chatAdmission(allowed, policyFromConfig(approved)(request, terminal))).toBe(allowed);
    expect(isChatApproval(allowed)).toBe(false);
    // A read-only line is admitted by both: not the chat's doing.
    const status = { ...request, arguments: { command: "git status" } };
    const readOnly = chatAdmission(
      policyFromConfig(approved)(status, terminal),
      policyFromConfig(profile)(status, terminal),
    );
    expect(isChatApproval(readOnly)).toBe(false);
    // A configured deny is never the chat's to lift.
    const denied = policyFromConfig({ ...profile, terminalPolicy: "deny" })(request, terminal);
    expect(chatAdmission(denied, denied)).toBe(denied);
    expect(isChatApproval(denied)).toBe(false);
  });
});
