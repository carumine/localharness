/**
 * The pure decision behind a CLI profile switch, kept out of main.ts so a
 * test can assert what a switch changes — endpoint and honest notes — without
 * a terminal, a server or a model. The conversation follows the switch.
 */

import type { LoadedConfig } from "@localharness/tools-node";

export interface SwitchDecision {
  /** The endpoint the new session calls: the profile's own, always. */
  apiBase: string;
  /** Lines the banner must show so a switch never hides what it keeps. */
  notes: string[];
}

export function decideProfileSwitch(args: {
  env: NodeJS.ProcessEnv;
  currentApiBase: string;
  current: LoadedConfig["config"];
  next: LoadedConfig["config"];
}): SwitchDecision {
  const notes: string[] = [];
  if (
    args.env.LOCALHARNESS_API_BASE &&
    args.currentApiBase !== args.next.model.apiBase
  ) {
    notes.push(
      `LOCALHARNESS_API_BASE override dropped — using ${args.next.model.apiBase} from the profile`,
    );
  }
  if (JSON.stringify(args.current.mcp) !== JSON.stringify(args.next.mcp)) {
    notes.push(
      "note: MCP servers are session-scoped and keep running with the startup profile's configuration",
    );
  }
  if (JSON.stringify(args.current.lsp) !== JSON.stringify(args.next.lsp)) {
    notes.push(
      "note: LSP servers are session-scoped, start on demand, and keep the startup profile's configuration",
    );
  }
  return {
    apiBase: args.next.model.apiBase,
    notes,
  };
}
