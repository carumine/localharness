/**
 * Minimal internal Model Context Protocol stdio client.
 * Transport and lifecycle only; the ToolAdapter mapping lives in
 * @localharness/tools-node (mcpTools.ts), mirroring the lsp-bridge split.
 */

export {
  DEFAULT_CALL_TIMEOUT_MS,
  McpStdioClient,
  type McpConnectOptions,
} from "./client.js";
export { MAX_LINE_BYTES, NdjsonDecoder } from "./framing.js";
export {
  MCP_PROTOCOL_VERSION,
  McpError,
  SUPPORTED_PROTOCOL_VERSIONS,
  isRecord,
  type McpCallToolResult,
  type McpContentPart,
  type McpOtherContent,
  type McpProgressUpdate,
  type McpResourceDescriptor,
  type McpResourceList,
  type McpResourceText,
  type McpServerIdentity,
  type McpServerLaunch,
  type McpTextContent,
  type McpToolDescriptor,
  type McpToolList,
} from "./types.js";
