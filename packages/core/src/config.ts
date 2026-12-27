/**
 * Typed configuration (M4). Validated at startup, split by responsibility
 * as in the README's Architecture section. Only fields with a real consumer exist here;
 * terminal/shell and privacy settings arrive together with the features
 * that read them.
 *
 * The configuration document is a set of named profiles (Continue-style):
 * `profiles` maps a name to a full config, `defaultProfile` picks one.
 * Core never touches the filesystem and parses no YAML — the host (CLI,
 * extension) reads `~/.localharness/config.yaml`, parses it and passes the
 * plain object to `resolveProfile`. This keeps core zero-dependency.
 *
 * The parts live in ./config/: the contract (types), the built-in values
 * (defaults), the validation vocabulary (primitives), the stdio server tables
 * (servers), the document validator (validate), the admission policy
 * compiler (policy) and the read-only command classifier it consults
 * (readOnlyCommand).
 */

export * from "./config/types.js";
export * from "./config/defaults.js";
export { ConfigError } from "./config/primitives.js";
export { resolveProfile, validateConfig } from "./config/validate.js";
export * from "./config/retired.js";
// The root-level machine settings (mirror, remote, webHost), readable without
// resolving a profile: the editor in remote mode and the web host need only these.
export { validateHostSettings } from "./config/hostSettings.js";
export { policyFromConfig } from "./config/policy.js";
// The word the browser guard reads as localhost, 127.0.0.1 and [::1].
export { LOOPBACK_ORIGIN } from "./config/browser.js";
export {
  defaultPrivacy,
  privacyForWorkspace,
  privacyOf,
  workerAllowedForClient,
} from "./config/privacy.js";
// One list of credential files for the policy, the worker and the text search.
export {
  isSensitivePath,
  sensitiveFileInCommand,
  sensitiveFileInRequest,
} from "./config/sensitiveFiles.js";
// isReadOnlyCommandLine/Request are the internal mechanism the policy uses to
// classify a command: no host calls them, and publishing them would invite
// duplicating that decision outside the place that owns it.
