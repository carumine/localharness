/**
 * The package's public surface: the loopback server and the session it wraps.
 *
 * The desktop shell consumes exactly this — it starts the same server in-process
 * rather than reimplementing a host — so anything not exported here is internal
 * to the web adapter and free to change without a second consumer noticing.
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
