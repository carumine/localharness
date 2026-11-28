/**
 * Test credentials the model names but never sees.
 *
 * `browser_type secret="E2E_PASSWORD"`: the host reads the value and types it.
 * Arguments, transcript, mirror and approvals carry the name only. Values come
 * from `browser.secretsFile` (a dotenv file outside the workspace, mode 0600
 * outside Windows, the rule of the hub token) or from environment variables
 * named `E2E_*` whose name is sensitive for isSensitiveEnvironmentName — the
 * same filter keeps them away from run_command. Only `E2E_*`: every other
 * sensitive variable of the host (an API key, a cloud token) must not become
 * typeable into a page because the model guessed its name.
 *
 * Every text that goes back to the model or into a report passes through
 * `mask`: core's redactSecretText masks the known token shapes, then each
 * value of at least 6 characters is replaced by `[secret:NAME]`.
 */

import { readFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { redactSecretText } from "@localharness/core";
import { isSensitiveEnvironmentName, ToolArgumentError } from "../common.js";

/** Values shorter than this are not masked: they would mask half the page. */
export const MIN_MASKED_SECRET_CHARS = 6;
const ENV_PREFIX = "E2E_";
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;

/** Parse a dotenv text: NAME=value, optional quotes, # comments. Values are never logged. */
export function parseDotenv(content: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const raw of content.split(/\r?\n/u)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const body = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eq = body.indexOf("=");
    if (eq <= 0) continue;
    const name = body.slice(0, eq).trim();
    if (!NAME.test(name)) continue;
    let value = body.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    values.set(name, value);
  }
  return values;
}

export class SecretStore {
  private constructor(private readonly values: ReadonlyMap<string, string>) {}

  /** An empty store, for profiles without secrets. */
  static empty(): SecretStore {
    return new SecretStore(new Map());
  }

  static fromEntries(entries: Iterable<[string, string]>): SecretStore {
    return new SecretStore(new Map(entries));
  }

  /**
   * Read the file (when configured) and the `E2E_*` environment. A file that
   * other users can read, or that does not exist, is an error named by path
   * and rule, never by content.
   */
  static async load(options: { secretsFile?: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform }): Promise<SecretStore> {
    const values = new Map<string, string>();
    const env = options.env ?? process.env;
    for (const [name, value] of Object.entries(env)) {
      if (name.startsWith(ENV_PREFIX) && value !== undefined && value !== "" && isSensitiveEnvironmentName(name)) {
        values.set(name, value);
      }
    }
    if (options.secretsFile !== undefined) {
      const path = options.secretsFile.startsWith("~") ? join(homedir(), options.secretsFile.slice(1)) : options.secretsFile;
      let info: Awaited<ReturnType<typeof stat>>;
      try {
        info = await stat(path);
      } catch {
        throw new ToolArgumentError("SECRETS_FILE", `browser.secretsFile ${path} cannot be read`);
      }
      if (!info.isFile()) throw new ToolArgumentError("SECRETS_FILE", `browser.secretsFile ${path} is not a regular file`);
      if ((options.platform ?? process.platform) !== "win32" && (info.mode & 0o077) !== 0) {
        throw new ToolArgumentError(
          "SECRETS_FILE",
          `browser.secretsFile ${path} is accessible to other users; run chmod 600 on it`,
        );
      }
      for (const [name, value] of parseDotenv(await readFile(path, "utf8"))) values.set(name, value);
    }
    return new SecretStore(values);
  }

  /** The names the model may use, sorted. */
  names(): string[] {
    return [...this.values.keys()].sort();
  }

  /** The value of a name, or an error that lists the names (never values). */
  value(name: string): string {
    const value = this.values.get(name);
    if (value === undefined) {
      const names = this.names();
      throw new ToolArgumentError(
        "UNKNOWN_SECRET",
        `no secret named ${JSON.stringify(name)}` +
          (names.length === 0
            ? ": this profile has none (browser.secretsFile, or E2E_* environment variables with a sensitive name)"
            : ` (known: ${names.join(", ")})`),
      );
    }
    return value;
  }

  /** Replace every known value with `[secret:NAME]`, then the known token shapes. */
  mask(text: string): string {
    if (text === "") return text;
    // The known shapes first: run after, they would read "[secret:NAME]" as an
    // assignment to a credential and mask the name too. Markers already in the
    // text (a console line masked when it was captured) are set aside the same
    // way, so masking twice gives what masking once gave.
    const kept: string[] = [];
    const parked = text.replace(/\[secret:[A-Za-z_][A-Za-z0-9_]*\]/gu, (marker) => {
      kept.push(marker);
      return `\uE000${kept.length - 1}\uE001`;
    });
    let safe = redactSecretText(parked).text.replace(/\uE000(\d+)\uE001/gu, (_all, index: string) => kept[Number(index)] ?? "");
    const entries = [...this.values.entries()]
      .filter(([, value]) => value.length >= MIN_MASKED_SECRET_CHARS)
      .sort((a, b) => b[1].length - a[1].length);
    for (const [name, value] of entries) {
      if (safe.includes(value)) safe = safe.split(value).join(`[secret:${name}]`);
      // The URL-encoded form travels in query strings and form posts.
      const encoded = encodeURIComponent(value);
      if (encoded !== value && safe.includes(encoded)) safe = safe.split(encoded).join(`[secret:${name}]`);
    }
    return safe;
  }
}

/**
 * The secret names a profile offers, read synchronously for the prompt block
 * and the tool description (both are composed before any call). Names only:
 * the values are read again, with the permission check, on first use. A file
 * that cannot be read gives no names; the error comes on first use.
 */
export function secretNamesSync(secretsFile: string | undefined, env: NodeJS.ProcessEnv = process.env): string[] {
  const names = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (name.startsWith(ENV_PREFIX) && value !== undefined && value !== "" && isSensitiveEnvironmentName(name)) names.add(name);
  }
  if (secretsFile !== undefined) {
    const path = secretsFile.startsWith("~") ? join(homedir(), secretsFile.slice(1)) : secretsFile;
    try {
      for (const name of parseDotenv(readFileSync(path, "utf8")).keys()) names.add(name);
    } catch {
      // Reported by SecretStore.load on first use.
    }
  }
  return [...names].sort();
}

/** Reduce a URL's query string to a count: Keycloak puts codes and tokens there. */
export function redactUrl(url: string): string {
  const q = url.indexOf("?");
  const hash = url.indexOf("#");
  const end = hash === -1 ? url.length : hash;
  if (q === -1 || q > end) return hash === -1 ? url : `${url.slice(0, hash)}${url.length - hash > 1 ? "#[fragment]" : ""}`;
  const params = url.slice(q + 1, end).split("&").filter((part) => part !== "").length;
  return `${url.slice(0, q)}?[${params} parameter${params === 1 ? "" : "s"}]${hash === -1 ? "" : "#[fragment]"}`;
}
