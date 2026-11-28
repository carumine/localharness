/**
 * Validation of the `artifacts:` section — publishing of self-sufficient
 * HTML pages out of the workspace.
 *
 * Opt-in like memory, and for the same structural reason: the tool adds one
 * schema entry to every generation and one block to the system prompt, and a
 * profile that never publishes should pay neither. `enabled` is required in a
 * present section so a profile sharing a YAML anchor can still say no.
 *
 * Without `serverHost` the server binds loopback (127.0.0.1); with it, the
 * one address named — typically the machine's Tailscale address.
 *
 * The server host is validated here, at startup, because a wildcard bind is
 * not a runtime error — it is a policy violation that only becomes visible
 * the first time the wrong interface answers.
 *
 * `hub:` sends a copy of every publish to another machine — a hub that keeps
 * the pages and serves them at an address that outlives this host. It is
 * validated as strictly as the bind address because its two halves are
 * security-relevant: where the bytes go (`url`), and where the user is sent to
 * read them (`publicBaseUrl`). A relative or credential-bearing URL here would
 * either depend on the caller's context or put a secret in a log line.
 */

import {
  ConfigError,
  optionalBoolean,
  optionalNumber,
  optionalString,
  section,
} from "./primitives.js";
import type { ArtifactHubConfig, ArtifactsConfig } from "./types.js";

export const ARTIFACTS_KEYS = ["enabled", "directory", "serverHost", "serverPort", "hub"] as const;
export const ARTIFACT_HUB_KEYS = ["url", "tokenFile", "publicBaseUrl"] as const;

/** Port used when the section enables artifacts without naming one. */
export const DEFAULT_ARTIFACTS_SERVER_PORT = 8087;

/**
 * Path an artifact hub serves its pages under when `publicBaseUrl` is not
 * named: the hub's own origin plus this, so a hub on the same origin as
 * another service keeps them apart.
 */
export const DEFAULT_ARTIFACT_HUB_PATH = "/a";

/** Bind addresses that would publish the artifacts beyond the chosen host. */
const REFUSED_HOSTS = new Set(["0.0.0.0", "::", "*", "[::]", "0:0:0:0:0:0:0:0"]);

/**
 * An absolute http(s) URL with no credentials, query or fragment.
 *
 * Returns the URL as written, trimmed. Credentials are refused rather than
 * stripped: a token in a URL ends up in `ps`, in shell history and in the
 * hub's access log, which is exactly where the token file rule says it must
 * not be. A query or fragment would be silently dropped when the path is
 * joined, so a config that looks like it selects something would not.
 */
export function absoluteHttpUrl(value: unknown, key: string): string {
  const written = typeof value === "string" ? value.trim() : "";
  if (written === "") throw new ConfigError(`"${key}" must not be empty`);
  let parsed: URL;
  try {
    parsed = new URL(written);
  } catch {
    throw new ConfigError(
      `"${key}" must be an absolute http(s) URL (got ${JSON.stringify(value)})`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConfigError(
      `"${key}" must be an http(s) URL, got "${parsed.protocol}"`,
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new ConfigError(
      `"${key}" must not carry credentials: the push token comes from "tokenFile", never from the URL`,
    );
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new ConfigError(`"${key}" must not carry a query or a fragment`);
  }
  if (parsed.hostname === "" || REFUSED_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new ConfigError(`"${key}" names no usable host (got ${JSON.stringify(value)})`);
  }
  return written;
}

/**
 * The `hub:` subsection: where a publish is copied to, and where it is opened.
 *
 * `tokenFile` is required alongside `url` on purpose. A hub that accepts an
 * unauthenticated write would let anything that reaches the port replace the
 * page a user opens on their phone; a profile that means to push without a
 * token has to say so by naming a file, not by leaving one out.
 */
function buildArtifactHub(
  artifacts: Record<string, unknown>,
  present: boolean,
): ArtifactHubConfig | undefined {
  // Opened (and typo-checked) even when absent, so a misspelled hub key fails
  // whether or not the hub is used.
  const hub = section(artifacts, "hub", ARTIFACT_HUB_KEYS, "artifacts.hub");
  if (!present) return undefined;

  const url = absoluteHttpUrl(hub.url, "artifacts.hub.url");
  const tokenFile = optionalString(hub, "artifacts.hub", "tokenFile");
  if (tokenFile === undefined || tokenFile.trim() === "") {
    throw new ConfigError(
      `"artifacts.hub.tokenFile" is required with "artifacts.hub.url": the hub authenticates the writer, and the token comes from a private file (chmod 600), never from the URL or the command line`,
    );
  }
  if (!isAbsoluteOrHomePath(tokenFile.trim())) {
    throw new ConfigError(
      `"artifacts.hub.tokenFile" must be an absolute path or start with ~ (got ${JSON.stringify(tokenFile)})`,
    );
  }

  const publicBase =
    hub.publicBaseUrl === undefined
      ? `${new URL(url).origin}${DEFAULT_ARTIFACT_HUB_PATH}`
      : absoluteHttpUrl(hub.publicBaseUrl, "artifacts.hub.publicBaseUrl");

  return {
    url,
    tokenFile: tokenFile.trim(),
    // No trailing slash: the artifact's relative path is appended with one `/`.
    publicBaseUrl: publicBase.replace(/\/+$/u, ""),
  };
}

/** An absolute path (POSIX or Windows drive) or an explicit `~` home path. */
export function isAbsoluteOrHomePath(candidate: string): boolean {
  return (
    candidate.startsWith("/") ||
    candidate.startsWith("~") ||
    /^[A-Za-z]:[\\/]/.test(candidate)
  );
}

/** Build the section, or `undefined` when it is absent or disabled. */
export function buildArtifacts(
  artifacts: Record<string, unknown>,
  present: boolean,
): ArtifactsConfig | undefined {
  if (!present) return undefined;
  const enabled = optionalBoolean(artifacts, "artifacts", "enabled");
  if (enabled === undefined) throw new ConfigError(`"artifacts.enabled" is required`);
  if (!enabled) return undefined;

  const directory = optionalString(artifacts, "artifacts", "directory");
  if (directory !== undefined) {
    const trimmed = directory.trim();
    if (trimmed === "" || !isAbsoluteOrHomePath(trimmed)) {
      throw new ConfigError(
        `"artifacts.directory" must be an absolute path or start with ~ (got ${JSON.stringify(directory)}): a relative path would depend on the working directory of whichever host starts first`,
      );
    }
  }

  const serverHost = optionalString(artifacts, "artifacts", "serverHost");
  if (serverHost !== undefined) {
    const host = serverHost.trim();
    if (host === "") {
      throw new ConfigError(`"artifacts.serverHost" must not be empty`);
    }
    if (REFUSED_HOSTS.has(host.toLowerCase())) {
      throw new ConfigError(
        `"artifacts.serverHost" refuses ${JSON.stringify(serverHost)}: the server binds ONE address (e.g. the machine's Tailscale address), never every interface`,
      );
    }
  }

  const serverPort =
    optionalNumber(artifacts, "artifacts", "serverPort", {
      integer: true,
      min: 1,
      max: 65_535,
    }) ?? DEFAULT_ARTIFACTS_SERVER_PORT;

  const hub = buildArtifactHub(artifacts, artifacts.hub !== undefined);

  return {
    ...(directory === undefined ? {} : { directory: directory.trim() }),
    ...(serverHost === undefined ? {} : { serverHost: serverHost.trim() }),
    serverPort,
    ...(hub === undefined ? {} : { hub }),
  };
}
