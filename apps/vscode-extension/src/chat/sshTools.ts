/**
 * Keep the SSH verdict live inside a tool set that is indexed once.
 *
 * `composeHostTools` bakes `allowSsh` into the command adapter, and the
 * orchestrator maps its adapters by name in its constructor and never looks
 * again. The other surfaces answer a mid-chat policy change by rebuilding the
 * orchestrator; the VS Code session cannot, so it composes both catalogues and
 * delegates each call to the one the chat is running under at that moment.
 *
 * Without this, `setSshPolicy` moved a field and a label and nothing else: a
 * chat put on `SSH: block` over a profile that admits SSH went on admitting it.
 */

import type { ToolAdapter } from "@localharness/protocol";

/**
 * Pair two catalogues by tool name and return one that resolves per call.
 *
 * `blocked` publishes the specs — the two differ only in the SSH verdict, so a
 * chat that never relaxes presents exactly what it always presented. A tool
 * that is the SAME object in both lists is provider-owned (MCP adapters are
 * handed to both compositions) and is passed through unwrapped, and so is one
 * the admitting catalogue does not contain at all.
 *
 * `execute` and `verify` resolve together: `admitted` is read once per call, so
 * a verification cannot observe a different catalogue than the execution it is
 * checking.
 *
 * Whatever is NOT a call goes to both. The two adapters of a pair are separate
 * instances with separate state, and the spread below carries over only the
 * blocked one's members: `forgetConversation` used to reach `blocked` alone, so
 * a chat running under `SSH: allow` read through an adapter that was never told
 * about a context handoff. Its `read_file` went on answering "byte-identical to
 * the copy already returned" about text the fresh context no longer held — 14
 * times in one run, until the model patched from memory.
 */
export function withLiveSshPolicy(
  blocked: readonly ToolAdapter[],
  admitting: readonly ToolAdapter[],
  admitted: () => boolean,
): ToolAdapter[] {
  const byName = new Map(admitting.map((tool) => [tool.spec.name, tool] as const));
  return blocked.map((tool) => {
    const allowed = byName.get(tool.spec.name);
    if (!allowed || allowed === tool) return tool;
    const current = (): ToolAdapter => (admitted() ? allowed : tool);
    return {
      ...tool,
      execute: (args, context) => current().execute(args, context),
      verify: (args, raw) => current().verify(args, raw),
      forgetConversation: () => {
        tool.forgetConversation?.();
        allowed.forgetConversation?.();
      },
    };
  });
}
