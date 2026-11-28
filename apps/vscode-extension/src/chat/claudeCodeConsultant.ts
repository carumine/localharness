/**
 * The bridge from consult_expert (`consult.editor: claude-code`) to the
 * Claude Code extension of this VS Code window.
 *
 * Claude Code offers no "ask and return the answer" API to other extensions;
 * what it does offer is the command its own `vscode://anthropic.claude-code/open`
 * link runs: open a conversation tab — a new one, or an existing session by
 * UUID — with a prompt PREFILLED in its input. It is not sent: the user reads
 * the request and presses Enter, so nothing leaves the machine without them.
 * The answer comes back through a file the tool waits for (tools-node
 * consult/editor.ts).
 */

import type { EditorConsultant } from "@localharness/tools-node";

export const CLAUDE_CODE_EXTENSION_ID = "anthropic.claude-code";
/** Preferred first: the command behind Claude Code's own /open link. */
export const CLAUDE_CODE_OPEN_COMMANDS = ["claude-vscode.primaryEditor.open", "claude-vscode.editor.open"] as const;

/** The slice of the `vscode` API the bridge needs, so tests can stand in for it. */
export interface ClaudeCodeBridgeApi {
  getExtension(id: string): { isActive: boolean; activate(): Thenable<unknown> } | undefined;
  getCommands(): Thenable<readonly string[]>;
  executeCommand(command: string, ...args: unknown[]): Thenable<unknown>;
  notify(message: string): void;
}

export function claudeCodeConsultant(api: ClaudeCodeBridgeApi): EditorConsultant {
  return async (request) => {
    const extension = api.getExtension(CLAUDE_CODE_EXTENSION_ID);
    if (!extension) {
      throw new Error(`the Claude Code extension (${CLAUDE_CODE_EXTENSION_ID}) is not installed in this VS Code`);
    }
    if (!extension.isActive) await extension.activate();
    const available = new Set(await api.getCommands());
    const command = CLAUDE_CODE_OPEN_COMMANDS.find((name) => available.has(name));
    if (!command) {
      throw new Error(
        `the Claude Code extension exposes none of ${CLAUDE_CODE_OPEN_COMMANDS.join(", ")}: its version may have changed`,
      );
    }
    // (session, prompt): undefined session opens a new conversation.
    await api.executeCommand(command, request.session, request.prompt);
    api.notify(
      "LocalHarness asks Claude Code for advice: read the request in the Claude Code tab and press Enter. " +
        `The answer is expected in ${request.answerPath}.`,
    );
  };
}
