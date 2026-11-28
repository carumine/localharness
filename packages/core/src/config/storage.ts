/**
 * Validation of the `storage:` section — whether a chat is written to disk at
 * all, and whether what is written is encrypted.
 *
 * Absence keeps today's behaviour exactly: every chat is recorded, in plain
 * JSONL. That is why the section is optional and why no default object is
 * filled in: a profile without `storage:` must produce the same validated
 * config, and the same files, as before the section existed.
 */

import {
  ConfigError,
  optionalEnvironmentVariable,
  optionalLiteral,
} from "./primitives.js";
import type { StorageConfig } from "./types.js";

export const STORAGE_KEYS = ["recording", "encryption", "keyEnv"] as const;
export const RECORDING_MODES = ["off", "on", "ask"] as const;
export const ENCRYPTION_MODES = ["off", "required"] as const;

/** Build the section, or `undefined` when the profile does not declare one. */
export function buildStorage(
  storage: Record<string, unknown>,
  present: boolean,
): StorageConfig | undefined {
  if (!present) return undefined;
  const recording = optionalLiteral(storage, "storage", "recording", RECORDING_MODES);
  const encryption = optionalLiteral(storage, "storage", "encryption", ENCRYPTION_MODES);
  const keyEnv = optionalEnvironmentVariable(storage, "storage", "keyEnv");
  if (recording === undefined && encryption === undefined && keyEnv === undefined) {
    throw new ConfigError(
      `"storage" needs at least one of "recording" (off, on, ask), "encryption" (off, required) or "keyEnv"`,
    );
  }
  if (keyEnv !== undefined && encryption !== "required") {
    throw new ConfigError(`"storage.keyEnv" is only meaningful with "storage.encryption: required"`);
  }
  return {
    recording: recording ?? "on",
    encryption: encryption ?? "off",
    ...(keyEnv === undefined ? {} : { keyEnv }),
  };
}
