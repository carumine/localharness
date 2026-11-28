/**
 * The bridge to the Claude Code extension: it activates the extension, opens
 * a tab with the request prefilled (never sent), and fails clearly when the
 * extension or its command is missing.
 */

import { describe, expect, it } from "vitest";
import { claudeCodeConsultant, type ClaudeCodeBridgeApi } from "../src/chat/claudeCodeConsultant.js";

const REQUEST = {
  prompt: "LocalHarness asks for advice (consultation x).",
  requestPath: "/h/.localharness/consult/x/request.md",
  answerPath: "/h/.localharness/consult/x/answer.md",
};

function api(options: { installed?: boolean; active?: boolean; commands?: string[] } = {}) {
  const calls: unknown[][] = [];
  const notices: string[] = [];
  let activated = false;
  const bridge: ClaudeCodeBridgeApi = {
    getExtension: (id) =>
      options.installed === false || id !== "anthropic.claude-code"
        ? undefined
        : {
            isActive: options.active ?? true,
            activate: async () => {
              activated = true;
            },
          },
    getCommands: async () => options.commands ?? ["claude-vscode.primaryEditor.open", "claude-vscode.editor.open"],
    executeCommand: async (...args) => {
      calls.push(args);
    },
    notify: (message) => notices.push(message),
  };
  return { bridge, calls, notices, activated: () => activated };
}

describe("claudeCodeConsultant", () => {
  it("opens a new conversation with the request prefilled, or the named session", async () => {
    const fake = api();
    await claudeCodeConsultant(fake.bridge)(REQUEST);
    await claudeCodeConsultant(fake.bridge)({ ...REQUEST, session: "0b6f2a4e-8c1d-4e55-9a3b-7d2f61c0e8a4" });
    expect(fake.calls).toEqual([
      ["claude-vscode.primaryEditor.open", undefined, REQUEST.prompt],
      ["claude-vscode.primaryEditor.open", "0b6f2a4e-8c1d-4e55-9a3b-7d2f61c0e8a4", REQUEST.prompt],
    ]);
    expect(fake.notices[0]).toContain("press Enter");
    expect(fake.notices[0]).toContain(REQUEST.answerPath);
  });

  it("activates the extension first and falls back to the older command", async () => {
    const fake = api({ active: false, commands: ["claude-vscode.editor.open"] });
    await claudeCodeConsultant(fake.bridge)(REQUEST);
    expect(fake.activated()).toBe(true);
    expect(fake.calls[0]?.[0]).toBe("claude-vscode.editor.open");
  });

  it("fails clearly without the extension or its command", async () => {
    await expect(claudeCodeConsultant(api({ installed: false }).bridge)(REQUEST)).rejects.toThrow(/not installed/);
    await expect(claudeCodeConsultant(api({ commands: [] }).bridge)(REQUEST)).rejects.toThrow(/version may have changed/);
  });
});
