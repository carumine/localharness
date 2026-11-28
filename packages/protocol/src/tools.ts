/**
 * Host-side tool contracts: how a tool is registered, how a model-proposed
 * call is represented once parsed, and how policy decisions are expressed.
 *
 * The four phases (see the README's Architecture section) map onto these types:
 *   Intent  -> ToolCallRequest (proposed by the model)
 *   Policy  -> PolicyDecision  (decided by the host, never by the model)
 *   Execute -> adapter-specific, produces Observations + PathChanges
 *   Verify  -> Verification, checked by the orchestrator
 */

import type { ToolDefinition } from "./messages.js";

/** Static description of a tool as registered with the host. */
export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema for the arguments object. */
  parameters: Record<string, unknown>;
  /** True when the tool cannot mutate the workspace (read/search). */
  readonly: boolean;
  /**
   * Policy routing hint: "terminal" tools are governed by
   * tools.terminalPolicy, "mcp" tools by tools.mcpPolicy and "network" tools
   * are admitted without asking, instead of tools.fileWritesPolicy. MCP and
   * network adapters must never be readonly: their effects reach outside the
   * host's verification boundary — an external server, or an arbitrary
   * remote origin — so the readonly fast-path may not bypass their admission
   * policy. Reading a URL is not "read-only" in any sense the host can act
   * on: it discloses the query, and returns text the host cannot vouch for.
   * "memory" tools read and write the host's own long-term store, outside
   * the workspace: admitted without asking, because a profile offers them
   * only when it enabled memory. "artifacts" tools copy a workspace file
   * into the host-owned artifacts folder, outside the workspace: same
   * reasoning as memory — the profile offering the tool IS the consent, and
   * the destination is host-computed, never model-named. Ruled by category
   * before the readonly fast-path, so the ones that write need not pretend
   * to be readonly. "browser" tools drive a local Chromium the host launched:
   * their effects land in a web application outside the workspace (a form
   * submitted, a record created), so like MCP they are ruled by their own
   * policy (tools.browserPolicy) before the readonly fast-path, and a
   * snapshot that is readonly for the budget is never readonly for admission.
   */
  category?: "terminal" | "mcp" | "network" | "memory" | "artifacts" | "browser";
  /**
   * An MCP server's own statement that the tool only reads (`readOnlyHint`
   * in its annotations). Not `readonly`: the host cannot verify it, so it
   * never reaches the readonly fast-path, and only `tools.mcpReadOnlyPolicy`
   * may act on it.
   */
  readOnlyHint?: boolean;
}

/** A model-proposed tool call after argument parsing. */
export interface ToolCallRequest {
  /** Correlates every event of this call across the transcript. */
  callId: string;
  name: string;
  /** Parsed arguments; parsing failures become a `failed` outcome upstream. */
  arguments: Record<string, unknown>;
}

export type PolicyRuling = "allowed" | "denied" | "needs_confirmation";

/** Host decision about a proposed call, recorded before any execution. */
export interface PolicyDecision {
  ruling: PolicyRuling;
  /** Why the host ruled this way (policy name, user answer, ...). */
  reason: string;
}

/**
 * Project the host's richer ToolSpec into the OpenAI function schema visible
 * to the model. Policy-only fields such as readonly and category intentionally
 * stay host-side: advertising them must never delegate admission decisions to
 * model output.
 */
export function toToolDefinition(spec: ToolSpec): ToolDefinition {
  return {
    type: "function",
    function: {
      name: spec.name,
      description: spec.description,
      parameters: spec.parameters,
    },
  };
}
