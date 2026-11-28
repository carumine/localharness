/**
 * Validation of the root-level machine settings: `mirror:`, `remote:` and
 * `webHost:`.
 *
 * Everything else in the document lives under a profile, because a profile is
 * what a chat runs with and a profile switch changes it. These three do not:
 * where this machine copies its chats, which host the editor connects to, and
 * how `localharness-web` listens are properties of the machine, the same for
 * every profile. They sit next to `profiles:` so a user writes them once.
 *
 * Each key mirrors an existing override — a VS Code setting or a command-line
 * flag — with the same meaning and default. The overrides keep working and win
 * when given: flag > VS Code setting > environment > this file > default.
 *
 * Secrets follow the rule of the rest of the document: a token is a path to a
 * private file (`tokenFile`, `authTokenFile`, `vapidKeyFile`), never a value.
 * Paths are absolute or start with `~`; the host expands `~` when it reads them.
 */

import { absoluteHttpUrl, isAbsoluteOrHomePath } from "./artifacts.js";
import {
  ConfigError,
  optionalBoolean,
  optionalNumber,
  optionalString,
  section,
} from "./primitives.js";
import type {
  HostSettings,
  MirrorConfig,
  RemoteConfig,
  WebHostConfig,
  WebHostMirrorConfig,
  WebHostNotificationsConfig,
  WebHostPublishedConfig,
} from "./types.js";

/** Root keys of the document besides `defaultProfile` and `profiles`. */
export const HOST_SETTINGS_KEYS = ["mirror", "remote", "webHost"] as const;
export const MIRROR_KEYS = ["url", "tokenFile", "host", "redact"] as const;
export const REMOTE_KEYS = ["url"] as const;
export const WEB_HOST_KEYS = [
  "host",
  "port",
  "allowedHosts",
  "authTokenFile",
  "resumeLast",
  "notifications",
  "mirror",
  "published",
] as const;
export const WEB_HOST_NOTIFICATIONS_KEYS = ["vapidKeyFile", "vapidSubject", "webhook"] as const;
export const WEB_HOST_MIRROR_KEYS = ["tokenFile", "retentionDays", "maxMb"] as const;
export const WEB_HOST_PUBLISHED_KEYS = [
  "tokenFile",
  "baseUrl",
  "directory",
  "retentionDays",
  "maxMb",
] as const;

/** The longest label the hub keeps for a machine; longer ones are cut there. */
const MAX_MIRROR_HOST_CHARS = 60;
/** More names than any real deployment answers to; the bound keeps the list a list. */
const MAX_ALLOWED_HOSTS = 32;

/** A path to a file or folder: absolute, or under `~`. Returned trimmed. */
function pathValue(
  raw: Record<string, unknown>,
  path: string,
  key: string,
): string | undefined {
  const value = optionalString(raw, path, key);
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!isAbsoluteOrHomePath(trimmed)) {
    throw new ConfigError(
      `"${path}.${key}" must be an absolute path or start with ~ (got ${JSON.stringify(value)}): a relative path would depend on the directory the host was started from`,
    );
  }
  return trimmed;
}

/**
 * `mirror:` — the owner's side of the mirror.
 *
 * `url` and `tokenFile` go together, as in the environment: a hub without its
 * token answers 401 to every batch, and a token without a hub goes nowhere.
 * Either half may still come from an override (`--mirror-to` with the token
 * from here); the pair rule is about what this file says on its own.
 */
function buildMirror(raw: Record<string, unknown>): MirrorConfig {
  const url =
    raw.url === undefined ? undefined : absoluteHttpUrl(raw.url, "mirror.url").replace(/\/+$/u, "");
  const tokenFile = pathValue(raw, "mirror", "tokenFile");
  if (url !== undefined && tokenFile === undefined) {
    throw new ConfigError(
      `"mirror.tokenFile" is required with "mirror.url": the hub admits no owner without its token, which comes from a private file (chmod 600), never from the URL`,
    );
  }
  if (tokenFile !== undefined && url === undefined) {
    throw new ConfigError(`"mirror.url" is required with "mirror.tokenFile": a token needs a hub to show it to`);
  }
  const host = optionalString(raw, "mirror", "host")?.trim();
  if (host !== undefined && host.length > MAX_MIRROR_HOST_CHARS) {
    throw new ConfigError(`"mirror.host" takes at most ${MAX_MIRROR_HOST_CHARS} characters`);
  }
  const redact = optionalBoolean(raw, "mirror", "redact");
  return {
    ...(url === undefined ? {} : { url }),
    ...(tokenFile === undefined ? {} : { tokenFile }),
    ...(host === undefined ? {} : { host }),
    ...(redact === undefined ? {} : { redact }),
  };
}

/**
 * `remote:` — the VS Code chat view as a client of another machine's host.
 * One origin and nothing else, the rule `localharness.remote.url` applies.
 */
function buildRemote(raw: Record<string, unknown>): RemoteConfig {
  if (raw.url === undefined) throw new ConfigError(`"remote.url" is required in a "remote" section`);
  const url = new URL(absoluteHttpUrl(raw.url, "remote.url"));
  if (url.pathname !== "/" && url.pathname !== "") {
    throw new ConfigError(
      `"remote.url" takes only the host and port, without a path (got ${JSON.stringify(raw.url)})`,
    );
  }
  return { url: url.origin };
}

/** A bare bind address or Host name: no scheme, path, space or wildcard. */
function bareHost(value: unknown, key: string, allowPort: boolean): string {
  const written = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (written === "" || /[\s/*]/u.test(written)) {
    throw new ConfigError(
      `"${key}" must be a bare ${allowPort ? "name with an optional port, e.g. chat.example.org or 192.168.50.11:4317" : "address, e.g. 127.0.0.1"} (got ${JSON.stringify(value)})`,
    );
  }
  return written;
}

function positiveInteger(
  raw: Record<string, unknown>,
  path: string,
  key: string,
  min: number,
): number | undefined {
  return optionalNumber(raw, path, key, { integer: true, min });
}

function buildNotifications(raw: Record<string, unknown>): WebHostNotificationsConfig {
  const path = "webHost.notifications";
  const vapidKeyFile = pathValue(raw, path, "vapidKeyFile");
  const subject = optionalString(raw, path, "vapidSubject")?.trim();
  if (subject !== undefined && !/^(mailto:\S+@\S+|https:\/\/\S+)$/u.test(subject)) {
    throw new ConfigError(`"${path}.vapidSubject" must be a mailto: address or an https: URL`);
  }
  const webhook =
    raw.webhook === undefined ? undefined : absoluteHttpUrl(raw.webhook, `${path}.webhook`);
  return {
    ...(vapidKeyFile === undefined ? {} : { vapidKeyFile }),
    ...(subject === undefined ? {} : { vapidSubject: subject }),
    ...(webhook === undefined ? {} : { webhook }),
  };
}

/** The hub side of the mirror: off without its token, like `--mirror-token-file`. */
function buildWebHostMirror(raw: Record<string, unknown>): WebHostMirrorConfig {
  const path = "webHost.mirror";
  const tokenFile = pathValue(raw, path, "tokenFile");
  if (tokenFile === undefined) {
    throw new ConfigError(
      `"${path}.tokenFile" is required in a "${path}" section: without a token this host accepts no mirrored chat`,
    );
  }
  const retentionDays = positiveInteger(raw, path, "retentionDays", 1);
  const maxMb = positiveInteger(raw, path, "maxMb", 16);
  return {
    tokenFile,
    ...(retentionDays === undefined ? {} : { retentionDays }),
    ...(maxMb === undefined ? {} : { maxMb }),
  };
}

/** The artifact hub: one decision, its push token and the address it hands out. */
function buildWebHostPublished(raw: Record<string, unknown>): WebHostPublishedConfig {
  const path = "webHost.published";
  const tokenFile = pathValue(raw, path, "tokenFile");
  if (tokenFile === undefined) {
    throw new ConfigError(
      `"${path}.tokenFile" is required in a "${path}" section: without a push token this host keeps no artifact hub`,
    );
  }
  if (raw.baseUrl === undefined) {
    throw new ConfigError(
      `"${path}.baseUrl" is required with "${path}.tokenFile": the address handed out for a page is written into the chat, so it is named rather than guessed (e.g. https://chat.example.org/a)`,
    );
  }
  const baseUrl = absoluteHttpUrl(raw.baseUrl, `${path}.baseUrl`).replace(/\/+$/u, "");
  const directory = pathValue(raw, path, "directory");
  const retentionDays = positiveInteger(raw, path, "retentionDays", 1);
  const maxMb = positiveInteger(raw, path, "maxMb", 1);
  return {
    tokenFile,
    baseUrl,
    ...(directory === undefined ? {} : { directory }),
    ...(retentionDays === undefined ? {} : { retentionDays }),
    ...(maxMb === undefined ? {} : { maxMb }),
  };
}

/**
 * `webHost:` — the options of `localharness-web`, one key per flag.
 *
 * The cross-checks that involve the command line too (a non-loopback `host`
 * needs `allowedHosts` and a token; the artifact hub needs `authTokenFile`)
 * are made by the web host on the merged options, because a flag may supply
 * the missing half.
 */
function buildWebHost(raw: Record<string, unknown>): WebHostConfig {
  const notifications = section(raw, "notifications", WEB_HOST_NOTIFICATIONS_KEYS, "webHost.notifications");
  const mirror = section(raw, "mirror", WEB_HOST_MIRROR_KEYS, "webHost.mirror");
  const published = section(raw, "published", WEB_HOST_PUBLISHED_KEYS, "webHost.published");

  const host = raw.host === undefined ? undefined : bareHost(raw.host, "webHost.host", false);
  const port = optionalNumber(raw, "webHost", "port", { integer: true, min: 0, max: 65_535 });
  let allowedHosts: string[] | undefined;
  if (raw.allowedHosts !== undefined) {
    if (!Array.isArray(raw.allowedHosts)) throw new ConfigError(`"webHost.allowedHosts" must be a list`);
    if (raw.allowedHosts.length > MAX_ALLOWED_HOSTS) {
      throw new ConfigError(`"webHost.allowedHosts" takes at most ${MAX_ALLOWED_HOSTS} entries`);
    }
    allowedHosts = [
      ...new Set(raw.allowedHosts.map((entry) => bareHost(entry, "webHost.allowedHosts", true))),
    ];
  }
  const authTokenFile = pathValue(raw, "webHost", "authTokenFile");
  const resumeLast = optionalBoolean(raw, "webHost", "resumeLast");

  const builtNotifications = raw.notifications === undefined ? undefined : buildNotifications(notifications);
  const builtMirror = raw.mirror === undefined ? undefined : buildWebHostMirror(mirror);
  const builtPublished = raw.published === undefined ? undefined : buildWebHostPublished(published);
  return {
    ...(host === undefined ? {} : { host }),
    ...(port === undefined ? {} : { port }),
    ...(allowedHosts === undefined ? {} : { allowedHosts }),
    ...(authTokenFile === undefined ? {} : { authTokenFile }),
    ...(resumeLast === undefined ? {} : { resumeLast }),
    ...(builtNotifications === undefined ? {} : { notifications: builtNotifications }),
    ...(builtMirror === undefined ? {} : { mirror: builtMirror }),
    ...(builtPublished === undefined ? {} : { published: builtPublished }),
  };
}

/**
 * Validate the machine settings of a parsed document, or `undefined` when it
 * writes none. Only the three root keys are read: the profiles are validated by
 * `resolveProfile`, and a host that needs nothing but these (the editor in
 * remote mode, `localharness-web` before it picks a profile) can read them
 * without a profile having to be valid first.
 */
export function validateHostSettings(raw: unknown): HostSettings | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new ConfigError("config root must be an object");
  }
  const root = raw as Record<string, unknown>;
  // Opened (and typo-checked) in document order, like the profile sections.
  const mirror = section(root, "mirror", MIRROR_KEYS);
  const remote = section(root, "remote", REMOTE_KEYS);
  const webHost = section(root, "webHost", WEB_HOST_KEYS);
  const settings: HostSettings = {
    ...(root.mirror === undefined ? {} : { mirror: buildMirror(mirror) }),
    ...(root.remote === undefined ? {} : { remote: buildRemote(remote) }),
    ...(root.webHost === undefined ? {} : { webHost: buildWebHost(webHost) }),
  };
  return Object.keys(settings).length === 0 ? undefined : settings;
}
