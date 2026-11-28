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
 * chat, the desktop app and the editor of that machine, and by no other: each
 * device keeps its own memory. Semantic search needs
 * an embedding model the host will not choose: without `embeddings`, search
 * is full-text.
 */

import {
  ConfigError,
  optionalBoolean,
  optionalEnvironmentVariable,
  optionalNumber,
  optionalString,
  section,
} from "./primitives.js";
import type { MemoryConfig } from "./types.js";

export const MEMORY_KEYS = ["enabled", "path", "maxIndexChars", "embeddings", "codeIndex"] as const;
const EMBEDDINGS_KEYS = ["apiBase", "model", "apiKeyEnv", "timeoutMs"] as const;

/** Build the section, or `undefined` when it is absent or disabled. */
export function buildMemory(
  memory: Record<string, unknown>,
  present: boolean,
): MemoryConfig | undefined {
  const embeddings = section(memory, "embeddings", EMBEDDINGS_KEYS, "memory.embeddings");
  if (!present) return undefined;
  const enabled = optionalBoolean(memory, "memory", "enabled");
  if (enabled === undefined) throw new ConfigError(`"memory.enabled" is required`);
  if (!enabled) return undefined;

  const path = optionalString(memory, "memory", "path");
  if (path !== undefined && path.trim() === "") {
    throw new ConfigError(`"memory.path" must not be empty`);
  }
  let embeddingsConfig: MemoryConfig["embeddings"];
  if (memory.embeddings !== undefined) {
    const apiBase = optionalString(embeddings, "memory.embeddings", "apiBase");
    if (apiBase === undefined) {
      throw new ConfigError(`"memory.embeddings.apiBase" is required`);
    }
    let parsed: URL;
    try {
      parsed = new URL(apiBase);
    } catch {
      throw new ConfigError(`"memory.embeddings.apiBase" is not a valid URL`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new ConfigError(`"memory.embeddings.apiBase" must be http or https`);
    }
    const model = optionalString(embeddings, "memory.embeddings", "model");
    const apiKeyEnv = optionalEnvironmentVariable(embeddings, "memory.embeddings", "apiKeyEnv");
    embeddingsConfig = {
      apiBase: parsed.toString().replace(/\/$/, ""),
      ...(model === undefined ? {} : { model }),
      ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }),
      timeoutMs:
        optionalNumber(embeddings, "memory.embeddings", "timeoutMs", {
          integer: true,
          min: 1_000,
          max: 120_000,
        }) ?? 15_000,
    };
  }
  const codeIndex = optionalBoolean(memory, "memory", "codeIndex");
  return {
    ...(path === undefined ? {} : { path }),
    ...(codeIndex ? { codeIndex: true } : {}),
    maxIndexChars:
      optionalNumber(memory, "memory", "maxIndexChars", {
        integer: true,
        min: 0,
        max: 32_768,
      }) ?? 4_000,
    ...(embeddingsConfig === undefined ? {} : { embeddings: embeddingsConfig }),
  };
}
