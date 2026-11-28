/**
 * Model Context Protocol (MCP) contracts — the minimal subset LocalHarness
 * speaks as a stdio client: the initialize handshake, tools/list and
 * tools/call. Everything else a server may offer (resources, prompts,
 * sampling requests back to the client) is deliberately out of scope: the
 * host answers "method not found" and moves on, because an unsupported
 * capability must degrade into a visible refusal, never into silence.
 *
 * Terminology note: MCP results are SERVER-REPORTED. Nothing in this package
 * can re-inspect the external system a server touched, so adapters built on
 * it must verify the exchange (correlation, shape, isError) and say so
 * honestly — they must never present a server claim as a host-verified
 * postcondition.
 */

/** Protocol revision this client requests during the handshake. */
export const MCP_PROTOCOL_VERSION = "2025-06-18";

/**
 * Revisions the client accepts back. The subset we use (initialize,
 * tools/list, tools/call, initialized notification) is wire-identical across
 * these; anything else fails the handshake closed rather than guessing.
 */
export const SUPPORTED_PROTOCOL_VERSIONS: ReadonlySet<string> = new Set([
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
]);

/** How to start one configured MCP server as a child process. */
export interface McpServerLaunch {
  /** Executable (or shell command line head when `shell` is true). */
  command: string;
  args?: readonly string[];
  /** Extra environment entries layered over the host process environment. */
  env?: Readonly<Record<string, string>>;
  /**
   * Run through the platform shell. Required on Windows for .cmd/.bat
   * launchers such as npx (Node refuses to spawn them directly since
   * CVE-2024-27980). The config file is user-owned, so this is a correctness
   * knob, not a privilege boundary.
   */
  shell?: boolean;
}

/** One tool as advertised by a server via tools/list. */
export interface McpToolDescriptor {
  name: string;
  description?: string;
  /** JSON Schema for the arguments object, when the server provided one. */
  inputSchema?: Record<string, unknown>;
  /** `annotations.readOnlyHint: true`: the server says the tool only reads. */
  readOnlyHint?: boolean;
}

export interface McpToolList {
  tools: McpToolDescriptor[];
  /** True when pagination or the tool cap stopped before the server did. */
  truncated: boolean;
}

/** Text part of a tools/call result; the only kind LocalHarness renders fully. */
export interface McpTextContent {
  type: "text";
  text: string;
}

/** Any non-text part; kept only as a typed placeholder for observations. */
export interface McpOtherContent {
  type: string;
  [key: string]: unknown;
}

export type McpContentPart = McpTextContent | McpOtherContent;

export interface McpCallToolResult {
  content: McpContentPart[];
  /** Server-declared tool failure; distinct from a JSON-RPC error. */
  isError: boolean;
}

/** One resource as advertised by a server via resources/list. */
export interface McpResourceDescriptor {
  uri: string;
  name?: string;
  description?: string;
  mimeType?: string;
}

export interface McpResourceList {
  resources: McpResourceDescriptor[];
  /** True when pagination or the resource cap stopped before the server did. */
  truncated: boolean;
}

/** One notifications/progress update, correlated to a call by its token. */
export interface McpProgressUpdate {
  progress: number;
  total?: number;
  message?: string;
}

/** Bounded, text-rendered contents of one resources/read. */
export interface McpResourceText {
  uri: string;
  text: string;
  /** True when the host cap cut the rendered text short. */
  truncated: boolean;
}

/** Server identity reported by the initialize result, when present. */
export interface McpServerIdentity {
  name?: string;
  version?: string;
  protocolVersion: string;
}

/**
 * Stable machine-readable failure carrying one of the MCP_* codes below.
 * Thrown by the client; adapters translate it into a typed ToolError so a
 * broken server becomes an ordinary failed outcome the model can see.
 */
export class McpError extends Error {
  constructor(
    public readonly code:
      | "MCP_SPAWN_FAILED"
      | "MCP_HANDSHAKE_FAILED"
      | "MCP_UNSUPPORTED_PROTOCOL"
      | "MCP_PROTOCOL_ERROR"
      | "MCP_RPC_ERROR"
      | "MCP_TIMEOUT"
      | "MCP_SERVER_EXITED"
      | "MCP_CLIENT_CLOSED",
    message: string,
  ) {
    super(message);
    this.name = "McpError";
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
