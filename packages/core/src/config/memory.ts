/**
 * Validation of the `memory:` section — memory across sessions.
 *
 * Opt-in like the context handoff, and for a similar reason: memory changes
 * what every session starts from, and its three tools change the catalogue
 * the provider caches. `enabled` is required in a present section so that a
 * profile sharing a YAML anchor can still say no.
 *
 * The store is a SQLite file on the machine LocalHarness runs on — by
 * default beside the global config — so it is shared by the CLI, the web
 * chat and the editor of that machine, and by no other: each device keeps its
 * own memory. Search is full text (SQLite FTS5, BM25).
 */

import { ConfigError, optionalBoolean, optionalNumber, optionalString } from "./primitives.js";
import type { MemoryConfig } from "./types.js";

export const MEMORY_KEYS = ["enabled", "path", "maxIndexChars"] as const;

/** Build the section, or `undefined` when it is absent or disabled. */
export function buildMemory(
  memory: Record<string, unknown>,
  present: boolean,
): MemoryConfig | undefined {
  if (!present) return undefined;
  const enabled = optionalBoolean(memory, "memory", "enabled");
  if (enabled === undefined) throw new ConfigError(`"memory.enabled" is required`);
  if (!enabled) return undefined;

  const path = optionalString(memory, "memory", "path");
  if (path !== undefined && path.trim() === "") {
    throw new ConfigError(`"memory.path" must not be empty`);
  }
  return {
    ...(path === undefined ? {} : { path }),
    maxIndexChars:
      optionalNumber(memory, "memory", "maxIndexChars", {
        integer: true,
        min: 0,
        max: 32_768,
      }) ?? 4_000,
  };
}
