/**
 * Validation of the `storage:` section — whether a chat is written to disk at
 * all, whether what is written is encrypted, and whether a finished chat is
 * handed to a memory service (`consolidate`).
 *
 * Absence keeps today's behaviour exactly: every chat is recorded, in plain
 * JSONL. That is why the section is optional and why no default object is
 * filled in: a profile without `storage:` must produce the same validated
 * config, and the same files, as before the section existed.
 */

import { absoluteHttpUrl, isAbsoluteOrHomePath } from "./artifacts.js";
import {
  ConfigError,
  optionalBoolean,
  optionalEnvironmentVariable,
  optionalLiteral,
  optionalNumber,
  optionalString,
  section,
} from "./primitives.js";
import type { StorageConfig, StorageConsolidateConfig } from "./types.js";

export const STORAGE_KEYS = ["recording", "encryption", "keyEnv", "consolidate"] as const;
export const RECORDING_MODES = ["off", "on", "ask"] as const;
export const ENCRYPTION_MODES = ["off", "required"] as const;

export const CONSOLIDATE_KEYS = [
  "enabled",
  "endpoint",
  "tokenFile",
  "when",
  "redact",
  "deleteAfterAck",
  "keepDays",
  "timeoutMs",
] as const;
/** When a chat is handed over. Only the end of its session today. */
export const CONSOLIDATE_WHEN = ["session-end"] as const;
/** The route the service answers on, appended to `endpoint` unless it is already there. */
export const CONSOLIDATE_ROUTE = "/ingest/transcript";

/**
 * `storage.consolidate`, or undefined when it is absent or disabled.
 *
 * The keys are checked even when `enabled` is false, so a typo in a section
 * that is switched off today does not wait for the day it is switched on.
 */
export function buildConsolidate(
  storage: Record<string, unknown>,
): StorageConsolidateConfig | undefined {
  if (storage.consolidate === undefined) return undefined;
  const path = "storage.consolidate";
  const raw = section(storage, "consolidate", CONSOLIDATE_KEYS, path);
  const enabled = optionalBoolean(raw, path, "enabled");
  if (enabled === undefined) throw new ConfigError(`"${path}.enabled" is required`);
  const when = optionalLiteral(raw, path, "when", CONSOLIDATE_WHEN) ?? "session-end";
  const redact = optionalBoolean(raw, path, "redact") ?? true;
  const deleteAfterAck = optionalBoolean(raw, path, "deleteAfterAck") ?? false;
  const keepDays = optionalNumber(raw, path, "keepDays", { integer: true, min: 1, max: 3650 }) ?? 14;
  const timeoutMs =
    optionalNumber(raw, path, "timeoutMs", { integer: true, min: 1_000, max: 300_000 }) ?? 30_000;
  const tokenFile = optionalString(raw, path, "tokenFile")?.trim();
  if (tokenFile !== undefined && !isAbsoluteOrHomePath(tokenFile)) {
    throw new ConfigError(
      `"${path}.tokenFile" must be an absolute path or start with ~: a relative path would depend on the directory the host was started from`,
    );
  }
  const endpoint =
    raw.endpoint === undefined ? undefined : consolidateUrl(absoluteHttpUrl(raw.endpoint, `${path}.endpoint`));
  if (!enabled) return undefined;
  if (endpoint === undefined) {
    throw new ConfigError(`"${path}.endpoint" is required with "enabled: true"`);
  }
  if (tokenFile === undefined) {
    throw new ConfigError(
      `"${path}.tokenFile" is required with "enabled: true": the service admits no sender without its token, which comes from a private file (chmod 600), never from the YAML`,
    );
  }
  return { endpoint, tokenFile, when, redact, deleteAfterAck, keepDays, timeoutMs };
}

/**
 * The URL a chat is posted to: the service's base URL with the route appended,
 * or the route itself when the profile already wrote it.
 */
export function consolidateUrl(endpoint: string): string {
  const trimmed = endpoint.replace(/\/+$/u, "");
  return trimmed.endsWith(CONSOLIDATE_ROUTE) ? trimmed : `${trimmed}${CONSOLIDATE_ROUTE}`;
}

/** Build the section, or `undefined` when the profile does not declare one. */
export function buildStorage(
  storage: Record<string, unknown>,
  present: boolean,
): StorageConfig | undefined {
  if (!present) return undefined;
  const recording = optionalLiteral(storage, "storage", "recording", RECORDING_MODES);
  const encryption = optionalLiteral(storage, "storage", "encryption", ENCRYPTION_MODES);
  const keyEnv = optionalEnvironmentVariable(storage, "storage", "keyEnv");
  const consolidate = buildConsolidate(storage);
  if (
    recording === undefined &&
    encryption === undefined &&
    keyEnv === undefined &&
    storage.consolidate === undefined
  ) {
    throw new ConfigError(
      `"storage" needs at least one of "recording" (off, on, ask), "encryption" (off, required), "keyEnv" or "consolidate"`,
    );
  }
  if (keyEnv !== undefined && encryption !== "required") {
    throw new ConfigError(`"storage.keyEnv" is only meaningful with "storage.encryption: required"`);
  }
  return {
    recording: recording ?? "on",
    encryption: encryption ?? "off",
    ...(keyEnv === undefined ? {} : { keyEnv }),
    ...(consolidate === undefined ? {} : { consolidate }),
  };
}
