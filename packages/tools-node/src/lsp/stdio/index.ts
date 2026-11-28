/**
 * Internal LSP-over-stdio implementation of the LspBridge
 * contract from @localharness/lsp-bridge. Gives non-VS-Code hosts (the CLI)
 * the same eight semantic operations; the ToolAdapter layer on top is the
 * unchanged createLspTools from @localharness/tools-node.
 */

export {
  LspStdioBridge,
  type LspStdioBridgeOptions,
} from "./bridge.js";
export {
  DEFAULT_REQUEST_TIMEOUT_MS,
  LspStdioClient,
  type LspConnectOptions,
} from "./client.js";
export { encodeFrame, LspFrameDecoder, MAX_MESSAGE_BYTES } from "./framing.js";
export { LspRouterBridge, type RoutedLspServer } from "./router.js";
export { isRecord, LspStdioError, type LspServerLaunch } from "./types.js";
