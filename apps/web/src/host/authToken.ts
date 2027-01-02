/**
 * Compatibility re-export for the web host's original import path.
 * The implementation lives in @localharness/tools-node, shared with VS Code.
 */
export {
  AuthTokenError,
  MIN_AUTH_TOKEN_CHARS,
  bearerToken,
  readAuthToken,
  tokenMatches,
} from "@localharness/tools-node";
