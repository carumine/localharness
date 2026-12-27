/**
 * The package's public surface: the loopback server and the session it wraps.
 *
 * Other hosts consume exactly this public adapter. Anything not exported here
 * is internal to the web adapter and free to change without a second consumer
 * noticing.
 */
export {
  EventBroker,
  startWebServer,
  type WebServerBinding,
  type WebServerHandle,
} from "./host/server.js";
export {
  WebSession,
  type WebPermissionMode,
  type WebSessionMode,
  type WebSessionOptions,
  type WebSessionSnapshot,
} from "./host/session.js";
