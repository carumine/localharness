/**
 * Validation of the `browser:` section — model-driven tests in a local
 * Chromium the host launches over a CDP pipe.
 *
 * Opt-in like artifacts, for the same structural reason: eleven tools add
 * their schemas to every generation and one block to the system prompt, and a
 * profile that never opens a page should pay neither. `enabled` is required in
 * a present section so a profile sharing a YAML anchor can still say no.
 *
 * The allowed origins are the security promise of the profile: the host maps
 * every other host name to nothing at launch and fails the requests that get
 * past the resolver. They are validated strictly here, at startup, because an
 * origin that silently reads as something else (a path that is dropped, a
 * credential in a URL) changes what the browser can reach without telling
 * anyone.
 */

import {
  ConfigError,
  optionalBoolean,
  optionalNumber,
  optionalString,
} from "./primitives.js";
import type { BrowserConfig } from "./types.js";

export const BROWSER_KEYS = [
  "enabled",
  "executable",
  "headless",
  "allowedOrigins",
  "secretsFile",
  "allowLiteralPasswords",
  "ignoreHttpsErrors",
  "outputDir",
  "snapshotMaxChars",
  "settleMs",
  "settleMaxMs",
  "idleCloseMs",
  "extraInteractive",
] as const;

/** The origin word that stands for localhost, 127.0.0.1 and [::1] on any port. */
export const LOOPBACK_ORIGIN = "loopback";
/** Workspace-relative folder of reports and screenshots when none is named. */
export const DEFAULT_BROWSER_OUTPUT_DIR = "artifacts/browser";
export const DEFAULT_BROWSER_SNAPSHOT_MAX_CHARS = 6_000;
export const DEFAULT_BROWSER_SETTLE_MS = 300;
export const DEFAULT_BROWSER_SETTLE_MAX_MS = 3_000;
export const DEFAULT_BROWSER_IDLE_CLOSE_MS = 600_000;

const MAX_ORIGINS = 32;
const MAX_EXTRA_SELECTORS = 32;
const MAX_SELECTOR_CHARS = 200;

/** An absolute path (POSIX or Windows drive) or an explicit `~` home path. */
function isAbsoluteOrHomePath(candidate: string): boolean {
  return (
    candidate.startsWith("/") ||
    candidate.startsWith("~") ||
    /^[A-Za-z]:[\\/]/.test(candidate)
  );
}

/**
 * One allowed origin, normalized: `loopback`, or the `origin` of an absolute
 * http(s) URL. A path, query, fragment or credential is refused rather than
 * dropped: `https://app.test/admin` reads as a restriction to /admin, and the
 * guard works on origins only.
 */
export function normalizeAllowedOrigin(value: unknown, key: string): string {
  const written = typeof value === "string" ? value.trim() : "";
  if (written === "") throw new ConfigError(`"${key}" entries must be non-empty strings`);
  if (written.toLowerCase() === LOOPBACK_ORIGIN) return LOOPBACK_ORIGIN;
  let parsed: URL;
  try {
    parsed = new URL(written);
  } catch {
    throw new ConfigError(
      `"${key}" entries must be "${LOOPBACK_ORIGIN}" or an absolute http(s) origin such as https://app.test.example (got ${JSON.stringify(value)})`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConfigError(`"${key}" entries must be http(s) origins, got "${parsed.protocol}"`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new ConfigError(
      `"${key}" entries must not carry credentials: test users come from "browser.secretsFile"`,
    );
  }
  if ((parsed.pathname !== "/" && parsed.pathname !== "") || parsed.search !== "" || parsed.hash !== "") {
    throw new ConfigError(
      `"${key}" entries are origins: no path, query or fragment (got ${JSON.stringify(value)})`,
    );
  }
  return parsed.origin;
}

function stringList(
  section: Record<string, unknown>,
  key: string,
  max: number,
): unknown[] | undefined {
  const value = section[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new ConfigError(`"browser.${key}" must be a list`);
  if (value.length > max) throw new ConfigError(`"browser.${key}" takes at most ${max} entries`);
  return value;
}

/** Build the section, or `undefined` when it is absent or disabled. */
export function buildBrowser(
  browser: Record<string, unknown>,
  present: boolean,
): BrowserConfig | undefined {
  if (!present) return undefined;
  const enabled = optionalBoolean(browser, "browser", "enabled");
  if (enabled === undefined) throw new ConfigError(`"browser.enabled" is required`);
  if (!enabled) return undefined;

  const executable = optionalString(browser, "browser", "executable")?.trim();
  if (executable !== undefined && !isAbsoluteOrHomePath(executable)) {
    throw new ConfigError(
      `"browser.executable" must be an absolute path or start with ~ (got ${JSON.stringify(executable)})`,
    );
  }
  const secretsFile = optionalString(browser, "browser", "secretsFile")?.trim();
  if (secretsFile !== undefined && !isAbsoluteOrHomePath(secretsFile)) {
    throw new ConfigError(
      `"browser.secretsFile" must be an absolute path or start with ~ (got ${JSON.stringify(secretsFile)}): the file stays outside the workspace`,
    );
  }

  const origins = stringList(browser, "allowedOrigins", MAX_ORIGINS);
  const allowedOrigins =
    origins === undefined
      ? [LOOPBACK_ORIGIN]
      : [...new Set(origins.map((entry) => normalizeAllowedOrigin(entry, "browser.allowedOrigins")))];
  if (allowedOrigins.length === 0) {
    throw new ConfigError(`"browser.allowedOrigins" must name at least one origin (or be left out: loopback)`);
  }

  const outputDirRaw = optionalString(browser, "browser", "outputDir")?.trim();
  if (outputDirRaw !== undefined) {
    const segments = outputDirRaw.split(/[\\/]/u);
    if (isAbsoluteOrHomePath(outputDirRaw) || segments.includes("..")) {
      throw new ConfigError(
        `"browser.outputDir" must be a path relative to the workspace, without ".." (got ${JSON.stringify(outputDirRaw)})`,
      );
    }
  }

  const extra = stringList(browser, "extraInteractive", MAX_EXTRA_SELECTORS) ?? [];
  const extraInteractive = extra.map((entry) => {
    if (typeof entry !== "string" || entry.trim() === "" || entry.length > MAX_SELECTOR_CHARS) {
      throw new ConfigError(
        `"browser.extraInteractive" entries must be CSS selectors of 1-${MAX_SELECTOR_CHARS} characters`,
      );
    }
    return entry.trim();
  });

  const settleMs =
    optionalNumber(browser, "browser", "settleMs", { integer: true, min: 0, max: 10_000 }) ??
    DEFAULT_BROWSER_SETTLE_MS;
  const settleMaxMs =
    optionalNumber(browser, "browser", "settleMaxMs", { integer: true, min: 0, max: 60_000 }) ??
    DEFAULT_BROWSER_SETTLE_MAX_MS;
  if (settleMaxMs < settleMs) {
    throw new ConfigError(`"browser.settleMaxMs" must be >= "browser.settleMs"`);
  }

  return {
    ...(executable === undefined ? {} : { executable }),
    headless: optionalBoolean(browser, "browser", "headless") ?? true,
    allowedOrigins,
    ...(secretsFile === undefined ? {} : { secretsFile }),
    allowLiteralPasswords: optionalBoolean(browser, "browser", "allowLiteralPasswords") ?? false,
    ignoreHttpsErrors: optionalBoolean(browser, "browser", "ignoreHttpsErrors") ?? false,
    outputDir: (outputDirRaw ?? DEFAULT_BROWSER_OUTPUT_DIR).replace(/[\\/]+$/u, ""),
    snapshotMaxChars:
      optionalNumber(browser, "browser", "snapshotMaxChars", { integer: true, min: 1_000, max: 20_000 }) ??
      DEFAULT_BROWSER_SNAPSHOT_MAX_CHARS,
    settleMs,
    settleMaxMs,
    idleCloseMs:
      optionalNumber(browser, "browser", "idleCloseMs", { integer: true, min: 10_000, max: 86_400_000 }) ??
      DEFAULT_BROWSER_IDLE_CLOSE_MS,
    extraInteractive,
  };
}
