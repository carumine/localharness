/**
 * Global configuration loader: one `~/.localharness/config.yaml` for every
 * workspace, Continue-style. The file defines named profiles; the host picks
 * one via LOCALHARNESS_PROFILE or the document's `defaultProfile` ("default").
 *
 * Validation lives in @localharness/core (`resolveProfile`); this module owns
 * only what core must not: the filesystem read and the YAML parse. A missing
 * file selects the documented defaults; a malformed file or unknown key is
 * fatal so a typo never degrades silently into a weaker policy.
 */

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  ConfigError,
  resolveProfile,
  stripRetiredKeys,
  validateHostSettings,
  type HostSettings,
  type ModelConfig,
  type ResolvedProfile,
} from "@localharness/core";
import { parse as parseYaml } from "yaml";

export interface LoadedConfig extends ResolvedProfile {
  /** Absolute path the loader looked at, for startup banners and errors. */
  path: string;
  /** Whether the profile came from the file or from built-in defaults. */
  source: "file" | "defaults";
}

/** Every validated profile in one global document, plus the selected one. */
export interface LoadedConfigCatalog {
  active: LoadedConfig;
  profiles: LoadedConfig[];
}

/** One config for all folders: ~/.localharness/config.yaml (env-overridable). */
export function globalConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.LOCALHARNESS_CONFIG ?? join(homedir(), ".localharness", "config.yaml");
}

/**
 * Human-facing locality label derived only from the endpoint host. It says
 * where the tokens are computed, nothing more: a loopback address is local,
 * everything else — including a LAN address — is remote, because the code
 * leaves this machine either way. An unparseable apiBase is called remote:
 * the safe answer when we cannot prove the endpoint is on this machine.
 */
export function endpointLocation(apiBase: string): "local" | "remote" {
  try {
    const hostname = new URL(apiBase).hostname.toLowerCase();
    return hostname === "localhost" ||
      hostname === "::1" ||
      hostname === "[::1]" ||
      hostname === "0.0.0.0" ||
      hostname.startsWith("127.")
      ? "local"
      : "remote";
  } catch {
    return "remote";
  }
}

/** Display-only profile metadata: API keys never reach any host UI. */
export interface ProfileCard {
  name: string;
  /** The profile's declared model id, when it names one. */
  model?: string;
  location: "local" | "remote";
}

/**
 * Project validated profiles onto what a UI may show and select. One shape
 * for every host — CLI list, Web picker, VS Code selector — so the three
 * surfaces cannot drift on what a profile is; keys stay out by construction.
 */
export function profileCards(
  profiles: readonly { name: string; config: LoadedConfig["config"] }[],
): ProfileCard[] {
  return profiles.map((profile) => ({
    name: profile.name,
    ...(profile.config.model.model
      ? { model: profile.config.model.model }
      : {}),
    location: endpointLocation(profile.config.model.apiBase),
  }));
}

/** Resolve model authentication without ever allowing a secret in YAML. */
export function modelApiKey(
  model: ModelConfig,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!model.apiKeyEnv) return env.LOCALHARNESS_API_KEY ?? model.apiKey;
  const value = env[model.apiKeyEnv];
  if (!value) {
    throw new ConfigError(
      `model.apiKeyEnv names ${model.apiKeyEnv}, but that environment variable is not set`,
    );
  }
  return value;
}

/**
 * Parse a YAML config document and resolve one profile. Split from the file
 * read so the parse/validate path stays deterministic and testable.
 */
export function parseGlobalConfigText(
  text: string,
  sourceName: string,
  profileName?: string,
): ResolvedProfile {
  const raw = parseConfigYaml(text, sourceName);
  try {
    return resolveProfile(raw, profileName);
  } catch (error) {
    const reason =
      error instanceof ConfigError ? error.message : String(error);
    throw new ConfigError(`${sourceName}: ${reason}`);
  }
}

/** Parse once and resolve every named profile for model/profile selectors. */
export function parseGlobalConfigCatalogText(
  text: string,
  sourceName: string,
  profileName?: string,
): { active: ResolvedProfile; profiles: ResolvedProfile[] } {
  const raw = parseConfigYaml(text, sourceName);
  let active: ResolvedProfile;
  try {
    // resolveProfile validates the complete document, including profiles that
    // are not active, before returning the requested selection.
    active = resolveProfile(raw, profileName);
  } catch (error) {
    const reason = error instanceof ConfigError ? error.message : String(error);
    throw new ConfigError(`${sourceName}: ${reason}`);
  }
  if (raw === undefined || raw === null) {
    return { active, profiles: [active] };
  }
  const root = raw as { profiles: Record<string, unknown> };
  const profiles = Object.keys(root.profiles).map((name) =>
    name === active.name ? active : resolveProfile(raw, name),
  );
  return { active, profiles };
}

function parseConfigYaml(text: string, sourceName: string): unknown {
  try {
    return parseYaml(text);
  } catch (error) {
    throw new ConfigError(`${sourceName}: invalid YAML: ${error}`);
  }
}

/**
 * Load the global configuration for a session. Only a genuinely absent file
 * falls back to defaults (and only when no explicit profile was requested);
 * unreadable or malformed files stop startup, because continuing would run
 * tools under a policy the user never chose.
 */
export async function loadGlobalConfig(
  env: NodeJS.ProcessEnv = process.env,
): Promise<LoadedConfig> {
  return (await loadGlobalConfigCatalog(env)).active;
}

/** Load and validate all selectable profiles without exposing YAML secrets. */
export async function loadGlobalConfigCatalog(
  env: NodeJS.ProcessEnv = process.env,
): Promise<LoadedConfigCatalog> {
  const path = globalConfigPath(env);
  const profileName = env.LOCALHARNESS_PROFILE;
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new ConfigError(`${path}: ${String(error)}`);
    }
    const active = {
      ...resolveProfile(undefined, profileName),
      path,
      source: "defaults" as const,
    };
    return { active, profiles: [active] };
  }
  const catalog = parseGlobalConfigCatalogText(text, path, profileName);
  const loaded = (profile: ResolvedProfile): LoadedConfig => ({
    ...profile,
    path,
    source: "file",
  });
  const profiles = catalog.profiles.map(loaded);
  return {
    active: profiles.find((profile) => profile.name === catalog.active.name)!,
    profiles,
  };
}

/** The machine settings of the global document, and where they were read. */
export interface LoadedHostSettings {
  /** Absolute path the loader looked at. */
  path: string;
  /** Absent when the file is missing or writes no `remote:` or `webHost:`. */
  settings?: HostSettings;
  /** Retired root settings found in the document, before they were ignored. */
  retiredKeys?: readonly string[];
}

/**
 * Read only the root-level machine settings (`remote:`, `webHost:`), without
 * resolving a profile. Retired root sections are ignored by the validator.
 *
 * For a host that needs nothing else before it starts: `localharness-web`
 * reads its listener from here before any profile is chosen, and the editor
 * decides between the local session and a remote host before it opens a
 * profile at all — a profile with a mistake in it must not stop the editor
 * from reaching a host whose profile is fine. A missing file means no
 * settings; a malformed one, or a mistake in these sections, is an error.
 */
export async function loadHostSettings(
  env: NodeJS.ProcessEnv = process.env,
): Promise<LoadedHostSettings> {
  const path = globalConfigPath(env);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { path };
    throw new ConfigError(`${path}: ${String(error)}`);
  }
  const raw = parseConfigYaml(text, path);
  const { config: cleaned, retiredKeys } = stripRetiredKeys(raw);
  let settings: HostSettings | undefined;
  try {
    settings = validateHostSettings(cleaned);
  } catch (error) {
    const reason = error instanceof ConfigError ? error.message : String(error);
    throw new ConfigError(`${path}: ${reason}`);
  }
  return {
    path,
    ...(retiredKeys.length === 0 ? {} : { retiredKeys }),
    ...(settings === undefined ? {} : { settings }),
  };
}
