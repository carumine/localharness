/**
 * Contracts for the LSP-over-stdio client. This package implements the
 * host-neutral LspBridge from @localharness/lsp-bridge by owning a real language
 * server child process (Content-Length framed JSON-RPC 2.0), which gives the
 * CLI the same eight semantic operations the VS Code extension gets from its
 * live providers. `prepareRename` is intentionally not implemented here:
 * rename stays a VS Code capability until the stdio path earns the same
 * clean-buffer guarantees.
 */

/** How to start one configured language server as a child process. */
export interface LspServerLaunch {
  /** Executable (or shell command line head when `shell` is true). */
  command: string;
  args?: readonly string[];
  /** Extra environment entries layered over the host process environment. */
  env?: Readonly<Record<string, string>>;
  /** Required on Windows for .cmd launchers (typescript-language-server). */
  shell?: boolean;
}

/** Stable machine-readable failure for the stdio LSP transport. */
export class LspStdioError extends Error {
  constructor(
    public readonly code:
      | "LSP_SPAWN_FAILED"
      | "LSP_HANDSHAKE_FAILED"
      | "LSP_PROTOCOL_ERROR"
      | "LSP_RPC_ERROR"
      | "LSP_TIMEOUT"
      | "LSP_CANCELLED"
      | "LSP_SERVER_EXITED"
      | "LSP_CLIENT_CLOSED",
    message: string,
  ) {
    super(message);
    this.name = "LspStdioError";
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
