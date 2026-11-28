/**
 * The command line of the web host, parsed by hand and deliberately strict.
 *
 * An unknown flag, a flag without a value, or a port that is not a number stops
 * startup instead of falling back to a default. Network exposure is explicit:
 * a non-loopback listener must also name every accepted Host header, and
 * either require a token or say `--no-auth` out loud.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import type { WebHostConfig } from "@localharness/core";

export const DEFAULT_WEB_PORT = 4317;
export const DEFAULT_WEB_HOST = "127.0.0.1";

export interface WebOptions {
  port: number;
  host: string;
  allowedHosts: string[];
  /** File holding the shared token every request must present; absent, no token. */
  authTokenFile?: string;
  /** `--no-auth`: a non-loopback listener without a token, asked for explicitly. */
  noAuth?: boolean;
  profile?: string;
  /** `--resume <id>`: reopen this chat at startup, or refuse to start. */
  resume?: string;
  /** `--resume-last`: reopen the chat that was active last, and remember it from now on. */
  resumeLast?: boolean;
  /** Where the VAPID key pair of Web Push lives; default ~/.localharness/web-push/vapid.json. */
  vapidKeyFile?: string;
  /** The VAPID contact (`mailto:` or `https:`) push services see. */
  vapidSubject?: string;
  /** An ntfy-style URL that also receives every notification; off by default. */
  notifyWebhook?: string;
  /**
   * File holding the token a machine presents to mirror one of its chats here.
   * Absent — the default — this host mirrors nothing.
   */
  mirrorTokenFile?: string;
  /** How long a mirrored chat is kept after its owner last spoke; default 7 days. */
  mirrorRetentionDays?: number;
  /** Ceiling for all the mirror copies together, in MiB; default 2048. */
  mirrorMaxMb?: number;
  /**
   * Artifact hub: `--published-token-file`, the credential another machine
   * presents to deposit a published page. Absent, this host serves no hub:
   * `/api/published` and `/a/…` answer 404 and nothing is written from outside.
   */
  publishedTokenFile?: string;
  /** The address the hub hands out for a page, this host's `/a` prefix included. */
  publishedBaseUrl?: string;
  /** Folder the hub keeps its copies in. Default `~/.localharness/published`. */
  publishedDir?: string;
  /** Days a copy is kept before it is dropped. Default 90. */
  publishedRetentionDays?: number;
  /** Ceiling of the hub folder, in MiB. Default 1024. */
  publishedMaxMb?: number;
  help: boolean;
  /** --version: print the version and build id and exit. */
  version?: boolean;
  /**
   * The `webHost:` keys of config.yaml that supplied a value no flag gave, in
   * the file's spelling (`port`, `mirror.tokenFile`); absent when none did.
   * The startup banner names them, so where a setting came from is never a guess.
   */
  fromConfig?: string[];
}

/** The VAPID contact when none is given: a syntactically valid address that reaches nobody. */
export const DEFAULT_VAPID_SUBJECT = "mailto:localharness@example.com";

export class WebUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebUsageError";
  }
}

export const WEB_USAGE = `LocalHarness Web — the chat in a browser, served by this machine

Usage
  localharness-web [--profile <name>] [--port <number>] [--host <address>]
                   [--allowed-host <name[:port]>]...
                   [--auth-token-file <path> | --no-auth]
                   [--resume <chat-id> | --resume-last]
                   [--vapid-key-file <path>] [--vapid-subject <uri>]
                   [--notify-webhook <url>]
                   [--mirror-token-file <path> [--mirror-retention-days <n>]
                    [--mirror-max-mb <n>]]
                   [--published-token-file <path> --published-base-url <url>]
                   [--published-dir <path>] [--published-retention-days <n>]
                   [--published-max-mb <n>]

Start and profile
  --profile <name>          Initial profile of ~/.localharness/config.yaml (or
                            LOCALHARNESS_CONFIG). Default: LOCALHARNESS_PROFILE,
                            then defaultProfile. The page can switch profile
                            later, keeping the conversation.
  --resume <chat-id>        Reopen this chat at startup: a file name under
                            ~/.localharness/transcripts/ ending in
                            -web-chat.jsonl. A missing chat stops startup with
                            exit 1.
  --resume-last             Reopen the chat that was active last on a host
                            started with --resume-last and the same --profile,
                            and keep following the chat the clients switch
                            to (~/.localharness/web-last-chat.json, ids only).
                            Nothing remembered, or a chat that will not
                            reopen (a warning): the newest web chat; no chat:
                            a new one. Never stops startup. Not with --resume.

Network and authentication
  --host <address>          Bind address. Default: ${DEFAULT_WEB_HOST}. A
                            non-loopback address needs --allowed-host, and
                            --auth-token-file or --no-auth.
  --port <number>           Port; 0 picks a free one. Default: ${DEFAULT_WEB_PORT}.
  --allowed-host <name[:port]>
                            Accept this Host header too: the exact name the
                            clients dial, port included when the URL has one.
                            Repeatable; no wildcards. Default: only 127.0.0.1
                            and localhost on the served port.
  --auth-token-file <path>  Require the shared token in this file (private to
                            its owner, at least 24 characters) on every
                            request: Authorization: Bearer <token>, or the
                            session cookie a browser gets by opening
                            /?token=<token> once. A page opened without it
                            shows a token form. Required with a non-loopback
                            --host unless --no-auth is given. Default on
                            loopback: no token.
  --no-auth                 Serve a non-loopback --host without a token:
                            whoever reaches the port can use the chat and run
                            its tools. Prints a warning at startup. Only for a
                            network where every device is trusted. Not with
                            --auth-token-file.

Phone notifications
  Sent when a turn ends or an approval waits and no page is in view; they
  carry the event and the profile name, never chat text. Each device turns
  them on in Settings → Notifications; HTTPS (or localhost) is needed.
  --vapid-key-file <path>   Web Push key pair. Default:
                            ~/.localharness/web-push/vapid.json, created mode
                            0600 when a page first enables notifications; a
                            file given here is checked at startup.
  --vapid-subject <uri>     Contact the push services see (mailto: or
                            https:). Default: ${DEFAULT_VAPID_SUBJECT}.
  --notify-webhook <url>    Also POST each notice, ntfy style, to this http or
                            https URL. Default: off.

Mirrored chats from other machines
  Another machine — a CLI or an editor session on a laptop — can push a copy of
  one of its chats here, so a page on this hub watches it work. The copy is
  read-only: nothing on this host can steer it, and the chat keeps running and
  answering for its owner. Off by default.
  --mirror-token-file <path>
                            Accept mirrored chats whose owner presents this
                            token (private file, at least 24 characters) as
                            Authorization: Bearer. It grants the mirror and
                            nothing else: not the page, not the session, not
                            its tools. Default: off, no mirror is accepted.
  --mirror-retention-days <n>
                            Forget a mirrored chat this long after its owner
                            last sent anything. Integer ≥ 1. Default: 7.
  --mirror-max-mb <n>       Ceiling for all the copies together; the quietest
                            chats go first. Integer ≥ 16. Default: 2048.

Artifact hub
  Off by default. With it this host keeps copies of pages other machines
  publish: they arrive on POST /api/published with the push token and are read
  on /a/<date>/<file> with this host's own token or session cookie. Reading is
  never anonymous, and the push token writes that folder and nothing else.
  --published-token-file <path>
                            Enable the hub and require this push token (private
                            to its owner, at least 24 characters) on
                            POST /api/published. Needs --auth-token-file too:
                            a hub whose pages anyone can read is a hub that
                            publishes them to the whole network.
  --published-base-url <url>
                            The address handed out for a page, this host's /a
                            prefix included, e.g. https://chat.example.org/a.
                            Required with --published-token-file. It is what
                            lands in the chat, so it is the public name behind
                            a proxy, never this socket's.
  --published-dir <path>    Folder of the hub's copies. Default
                            ~/.localharness/published — deliberately not the
                            publisher's own ~/.localharness/artifacts, whose
                            index two writers would clobber.
  --published-retention-days <n>
                            Drop a copy this many days after it arrived, on
                            this machine's clock. Default 90. The original
                            stays in the publisher's workspace regardless.
  --published-max-mb <n>    Ceiling of the hub folder; the oldest copies go
                            first when a new page needs room. Default 1024.

Configuration file
  Every option but --profile, --resume and --no-auth can be written once in
  the webHost: section of ~/.localharness/config.yaml (or LOCALHARNESS_CONFIG),
  next to profiles:. The keys follow the flags: host, port, allowedHosts (a
  list), authTokenFile, resumeLast, notifications.{vapidKeyFile, vapidSubject,
  webhook}, mirror.{tokenFile, retentionDays, maxMb}, published.{tokenFile,
  baseUrl, directory, retentionDays, maxMb}. A flag given here wins over its
  key; --allowed-host given here replaces the whole list. Paths may start
  with ~. The startup lines name the keys that were used.

Diagnostics
  --help, -h                Print this help and exit.
  --version                 Print the version and the build id, and exit.

The profile decides the rest: model, permissions (a deny in the profile holds
under the page's permission modes, which go back to the profile with a new or
reopened chat and a profile switch), recording and encryption (the key only
from storage.keyEnv), memory, and artifacts (artifacts.serverHost and
serverPort; the sidebar links to them). Environment: LOCALHARNESS_CONFIG,
LOCALHARNESS_PROFILE, LOCALHARNESS_API_BASE (over model.apiBase),
LOCALHARNESS_API_KEY, LOCALHARNESS_RECORDING (on, off or ask).

Tools work in a private area, ~/.localharness/web-chat, never in a project.
One conversation is shared by every page and VS Code client connected to
this host. A host reachable from a network runs tools for whoever reaches it:
keep it on loopback or a private network, with the token.

Examples
  localharness-web --profile local
  # Tailscale: loopback listener, token, HTTPS on the tailnet name
  umask 077 && openssl rand -base64 32 > ~/.localharness/web-token
  localharness-web --profile local --resume-last \\
    --allowed-host workstation.example-tailnet.ts.net \\
    --auth-token-file ~/.localharness/web-token
  tailscale serve --bg ${DEFAULT_WEB_PORT}
  # or bind the tailnet address directly (plain HTTP: no notifications)
  localharness-web --host 100.x.y.z --allowed-host 100.x.y.z:${DEFAULT_WEB_PORT} \\
    --auth-token-file ~/.localharness/web-token`;

export function isLoopbackAddress(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1";
}

function parseHostValue(value: string): string {
  const host = value.trim().toLowerCase();
  if (host === "" || host.includes("/") || host.includes(" ")) {
    throw new WebUsageError(
      "--host must be a bare address, for example 127.0.0.1 or 0.0.0.0",
    );
  }
  return host;
}

function parseAllowedHostValue(value: string): string {
  const host = value.trim().toLowerCase();
  if (host === "" || host.includes("/") || host.includes(" ") || host.includes("*")) {
    throw new WebUsageError(
      "--allowed-host must be a name with an optional port, for example chat.example.org or 192.168.50.11:4317",
    );
  }
  return host;
}

/** A chat id is a transcript's file name: no directory, nothing else. */
function parseResumeValue(value: string): string {
  const id = value.trim();
  if (id === "" || id.includes("/") || id.includes("\\") || id === "." || id === "..") {
    throw new WebUsageError("--resume takes a chat id: a transcript file name such as 2026-01-01T09-00-00-000Z-web-chat.jsonl");
  }
  return id;
}

function parseVapidSubject(value: string): string {
  const subject = value.trim();
  if (!/^(mailto:\S+@\S+|https:\/\/\S+)$/u.test(subject)) {
    throw new WebUsageError("--vapid-subject must be a mailto: address or an https: URL");
  }
  return subject;
}

function parseWebhookUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new WebUsageError("--notify-webhook must be an http or https URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new WebUsageError("--notify-webhook must be an http or https URL");
  }
  if (url.username || url.password) {
    throw new WebUsageError("--notify-webhook must not carry credentials in the URL");
  }
  return url.toString();
}

/**
 * Parse the arguments into options, or throw `WebUsageError`.
 *
 * The port is checked twice — a digits-only shape, then a real port range —
 * because `Number("1e5")` and `Number(" 12 ")` are finite numbers that are not
 * ports.
 */
export function parseWebOptions(argv: readonly string[], file?: WebHostConfig): WebOptions {
  let port: number | undefined;
  let host: string | undefined;
  const allowedHosts: string[] = [];
  let profile: string | undefined;
  let authTokenFile: string | undefined;
  let resume: string | undefined;
  let resumeLast = false;
  let noAuth = false;
  let vapidKeyFile: string | undefined;
  let vapidSubject: string | undefined;
  let notifyWebhook: string | undefined;
  let mirrorTokenFile: string | undefined;
  let mirrorRetentionDays: number | undefined;
  let mirrorMaxMb: number | undefined;
  let publishedTokenFile: string | undefined;
  let publishedBaseUrl: string | undefined;
  let publishedDir: string | undefined;
  let publishedRetentionDays: number | undefined;
  let publishedMaxMb: number | undefined;
  let help = false;
  let version = false;

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (argument === "--help" || argument === "-h") {
      help = true;
      continue;
    }
    if (argument === "--version") {
      version = true;
      continue;
    }
    if (argument === "--resume-last") {
      resumeLast = true;
      continue;
    }
    if (argument === "--no-auth") {
      noAuth = true;
      continue;
    }
    if (
      argument === "--profile" ||
      argument === "--port" ||
      argument === "--host" ||
      argument === "--allowed-host" ||
      argument === "--auth-token-file" ||
      argument === "--resume" ||
      argument === "--vapid-key-file" ||
      argument === "--vapid-subject" ||
      argument === "--notify-webhook" ||
      argument === "--mirror-token-file" ||
      argument === "--mirror-retention-days" ||
      argument === "--mirror-max-mb" ||
      argument === "--published-token-file" ||
      argument === "--published-base-url" ||
      argument === "--published-dir" ||
      argument === "--published-retention-days" ||
      argument === "--published-max-mb"
    ) {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new WebUsageError(`${argument} requires a value`);
      }
      index += 1;
      if (argument === "--profile") profile = value;
      if (argument === "--auth-token-file") {
        if (value.trim() === "") throw new WebUsageError("--auth-token-file requires a path");
        authTokenFile = value;
      }
      if (argument === "--resume") resume = parseResumeValue(value);
      if (argument === "--vapid-key-file") {
        if (value.trim() === "") throw new WebUsageError("--vapid-key-file requires a path");
        vapidKeyFile = value;
      }
      if (argument === "--vapid-subject") vapidSubject = parseVapidSubject(value);
      if (argument === "--notify-webhook") notifyWebhook = parseWebhookUrl(value);
      if (argument === "--mirror-token-file") {
        if (value.trim() === "") throw new WebUsageError("--mirror-token-file requires a path");
        mirrorTokenFile = value;
      }
      if (argument === "--mirror-retention-days") {
        mirrorRetentionDays = parsePositiveInteger(value, "--mirror-retention-days", 1);
      }
      if (argument === "--mirror-max-mb") {
        mirrorMaxMb = parsePositiveInteger(value, "--mirror-max-mb", 16);
      }
      if (argument === "--published-token-file") {
        if (value.trim() === "") throw new WebUsageError("--published-token-file requires a path");
        publishedTokenFile = value;
      }
      if (argument === "--published-base-url") publishedBaseUrl = parsePublishedBaseUrl(value);
      if (argument === "--published-dir") {
        if (value.trim() === "") throw new WebUsageError("--published-dir requires a path");
        publishedDir = value;
      }
      if (argument === "--published-retention-days") {
        publishedRetentionDays = parsePositiveInteger(value, "--published-retention-days", 1);
      }
      if (argument === "--published-max-mb") {
        publishedMaxMb = parsePositiveInteger(value, "--published-max-mb", 1);
      }
      if (argument === "--host") host = parseHostValue(value);
      if (argument === "--allowed-host") {
        const allowed = parseAllowedHostValue(value);
        if (!allowedHosts.includes(allowed)) allowedHosts.push(allowed);
      }
      if (argument === "--port") {
        if (!/^\d+$/.test(value)) {
          throw new WebUsageError("--port must be an integer between 0 and 65535");
        }
        port = Number(value);
        if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) {
          throw new WebUsageError("--port must be an integer between 0 and 65535");
        }
      }
      continue;
    }
    throw new WebUsageError(`unknown option: ${argument}`);
  }

  // config.yaml's webHost: under the flags. A key fills only what no flag gave;
  // --no-auth keeps the file's token out, --resume keeps its resumeLast out,
  // and a list on the command line replaces the file's list instead of growing it.
  const fromConfig: string[] = [];
  const take = <T>(given: T | undefined, key: string, value: T | undefined): T | undefined => {
    if (given !== undefined || value === undefined) return given;
    fromConfig.push(key);
    return value;
  };
  const home = homedir();
  const path = (value: string | undefined): string | undefined =>
    value === undefined ? undefined : expandHome(value, home);
  if (file !== undefined) {
    host = take(host, "host", file.host);
    port = take(port, "port", file.port);
    if (allowedHosts.length === 0 && file.allowedHosts !== undefined && file.allowedHosts.length > 0) {
      allowedHosts.push(...file.allowedHosts);
      fromConfig.push("allowedHosts");
    }
    if (!noAuth) authTokenFile = take(authTokenFile, "authTokenFile", path(file.authTokenFile));
    if (!resumeLast && resume === undefined && file.resumeLast === true) {
      resumeLast = true;
      fromConfig.push("resumeLast");
    }
    vapidKeyFile = take(vapidKeyFile, "notifications.vapidKeyFile", path(file.notifications?.vapidKeyFile));
    vapidSubject = take(vapidSubject, "notifications.vapidSubject", file.notifications?.vapidSubject);
    notifyWebhook = take(
      notifyWebhook,
      "notifications.webhook",
      file.notifications?.webhook === undefined ? undefined : parseWebhookUrl(file.notifications.webhook),
    );
    mirrorTokenFile = take(mirrorTokenFile, "mirror.tokenFile", path(file.mirror?.tokenFile));
    mirrorRetentionDays = take(mirrorRetentionDays, "mirror.retentionDays", file.mirror?.retentionDays);
    mirrorMaxMb = take(mirrorMaxMb, "mirror.maxMb", file.mirror?.maxMb);
    publishedTokenFile = take(publishedTokenFile, "published.tokenFile", path(file.published?.tokenFile));
    publishedBaseUrl = take(publishedBaseUrl, "published.baseUrl", file.published?.baseUrl);
    publishedDir = take(publishedDir, "published.directory", path(file.published?.directory));
    publishedRetentionDays = take(
      publishedRetentionDays,
      "published.retentionDays",
      file.published?.retentionDays,
    );
    publishedMaxMb = take(publishedMaxMb, "published.maxMb", file.published?.maxMb);
  }
  try {
    return checkWebOptions({
      port: port ?? DEFAULT_WEB_PORT,
      host: host ?? DEFAULT_WEB_HOST,
      allowedHosts,
      ...(authTokenFile ? { authTokenFile } : {}),
      ...(noAuth ? { noAuth } : {}),
      ...(profile ? { profile } : {}),
      ...(resume ? { resume } : {}),
      ...(resumeLast ? { resumeLast } : {}),
      ...(vapidKeyFile ? { vapidKeyFile } : {}),
      ...(vapidSubject ? { vapidSubject } : {}),
      ...(notifyWebhook ? { notifyWebhook } : {}),
      ...(mirrorTokenFile ? { mirrorTokenFile } : {}),
      ...(mirrorRetentionDays !== undefined ? { mirrorRetentionDays } : {}),
      ...(mirrorMaxMb !== undefined ? { mirrorMaxMb } : {}),
      ...(publishedTokenFile ? { publishedTokenFile } : {}),
      ...(publishedBaseUrl ? { publishedBaseUrl } : {}),
      ...(publishedDir ? { publishedDir } : {}),
      ...(publishedRetentionDays !== undefined ? { publishedRetentionDays } : {}),
      ...(publishedMaxMb !== undefined ? { publishedMaxMb } : {}),
      help,
      ...(version ? { version } : {}),
      ...(fromConfig.length > 0 ? { fromConfig } : {}),
    });
  } catch (error) {
    // The checks name flags; a half that came from the file is said to have.
    if (error instanceof WebUsageError && fromConfig.length > 0) {
      throw new WebUsageError(
        `${error.message} (read from webHost: in config.yaml: ${fromConfig.join(", ")})`,
      );
    }
    throw error;
  }
}

/** `~` and `~/` of a path read from config.yaml; the shell does this for a flag. */
function expandHome(path: string, home: string): string {
  if (path === "~") return home;
  if (path.startsWith("~/") || path.startsWith("~\\")) return join(home, path.slice(2));
  return path;
}

/**
 * The checks that hold across options, made on the merged values: whichever
 * of the command line and config.yaml supplied each half.
 */
function checkWebOptions(options: WebOptions): WebOptions {
  const {
    host,
    allowedHosts,
    authTokenFile,
    noAuth,
    help,
    version,
    resume,
    resumeLast,
    mirrorTokenFile,
    mirrorRetentionDays,
    mirrorMaxMb,
    publishedTokenFile,
    publishedBaseUrl,
    publishedDir,
    publishedRetentionDays,
    publishedMaxMb,
  } = options;

  if (!help && !version && !isLoopbackAddress(host) && allowedHosts.length === 0) {
    throw new WebUsageError(
      `--host ${host} requires at least one --allowed-host: without it every request that is not addressed to loopback is refused with 421`,
    );
  }

  if (authTokenFile !== undefined && noAuth) {
    throw new WebUsageError("--auth-token-file and --no-auth cannot be used together");
  }

  if (!help && !version && !isLoopbackAddress(host) && authTokenFile === undefined && !noAuth) {
    throw new WebUsageError(
      `--host ${host} requires --auth-token-file: without a token whoever reaches the port can use the chat and run its tools. ` +
        "Create one with `umask 077 && openssl rand -base64 32 > ~/.localharness/web-token` and pass " +
        "--auth-token-file ~/.localharness/web-token, or pass --no-auth to serve this address without a token anyway",
    );
  }

  if (resume !== undefined && resumeLast) {
    throw new WebUsageError("--resume and --resume-last cannot be used together");
  }

  // A mirror ceiling or a retention with nothing to mirror would be a flag
  // that silently does nothing: the mirror is its token, or it is not on.
  if (mirrorTokenFile === undefined && (mirrorRetentionDays !== undefined || mirrorMaxMb !== undefined)) {
    throw new WebUsageError(
      "--mirror-retention-days and --mirror-max-mb need --mirror-token-file: without a token this host accepts no mirrored chat",
    );
  }

  // The hub is one decision, not five: enabling it and naming both of its
  // addresses, or tuning a hub that was never enabled.
  const hubTuning = [publishedDir, publishedRetentionDays, publishedMaxMb].some(
    (value) => value !== undefined,
  );
  if (publishedTokenFile === undefined) {
    if (publishedBaseUrl !== undefined || hubTuning) {
      throw new WebUsageError(
        "--published-base-url, --published-dir, --published-retention-days and --published-max-mb need --published-token-file: without a push token this host keeps no artifact hub",
      );
    }
  } else {
    if (authTokenFile === undefined) {
      throw new WebUsageError(
        "--published-token-file needs --auth-token-file too: a hub whose pages anyone can read publishes them to every device that reaches this port",
      );
    }
    if (publishedBaseUrl === undefined) {
      throw new WebUsageError(
        "--published-token-file needs --published-base-url: the address handed out for a page is written into the chat, so it is named here rather than guessed from a Host header (for example --published-base-url https://chat.example.org/a)",
      );
    }
  }

  return options;
}

/**
 * A plain integer at or above `minimum`. Written out rather than `Number()`:
 * `1e3`, `12.5` and `" 7 "` are numbers, and none of them is what a retention
 * in days or a ceiling in MiB means.
 */
function parsePositiveInteger(value: string, flag: string, minimum: number): number {
  if (!/^\d+$/.test(value)) throw new WebUsageError(`${flag} must be a whole number of at least ${minimum}`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum) {
    throw new WebUsageError(`${flag} must be a whole number of at least ${minimum}`);
  }
  return parsed;
}
/**
 * The address a published page is opened at: absolute http(s), no credentials,
 * no query, no fragment, trailing slash removed.
 *
 * Credentials are refused rather than stripped: a token in a URL lands in `ps`,
 * shell history and the proxy's access log, which is where the token-file rule
 * says it must not be. A query would be dropped when the page's path is joined
 * on, so a config that looks like it selects a page would not.
 */
function parsePublishedBaseUrl(value: string): string {
  const written = value.trim();
  let parsed: URL;
  try {
    parsed = new URL(written);
  } catch {
    throw new WebUsageError(
      `--published-base-url must be an absolute http(s) URL ending in /a (got ${JSON.stringify(value)})`,
    );
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new WebUsageError(`--published-base-url must be http(s), got "${parsed.protocol}"`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new WebUsageError(
      "--published-base-url must not carry credentials: the push token lives in --published-token-file",
    );
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new WebUsageError("--published-base-url must not carry a query or a fragment");
  }
  return written.replace(/\/+$/u, "");
}
