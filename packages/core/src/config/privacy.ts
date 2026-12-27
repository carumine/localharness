/**
 * Validation of the `privacy:` section — who may see the code of the
 * profile's workspace, and what that means for web tools and delegation.
 *
 * Absence is `internal`. A client workspace asks before offering web tools and
 * delegates only to workers on the same endpoint.
 */

import { ConfigError, optionalLiteral } from "./primitives.js";
import type { DataClass, LocalHarnessConfig, PrivacyConfig } from "./types.js";

export const PRIVACY_KEYS = ["dataClass", "clientRoots"] as const;
export const DATA_CLASSES = ["public", "internal", "client"] as const;

/** A folder of `privacy.clientRoots`: absolute or under the home folder, trailing separators dropped. */
function rootList(section: Record<string, unknown>): string[] | undefined {
  const value = section.clientRoots;
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.some((item) => typeof item !== "string" || item.trim() === "")) {
    throw new ConfigError(`"privacy.clientRoots" must be a non-empty list of folders`);
  }
  if (value.length > 100) throw new ConfigError(`"privacy.clientRoots" accepts at most 100 folders`);
  return [
    ...new Set(
      (value as string[]).map((item) => {
        const root = item.trim();
        if (!/^(?:\/|~\/|~$|[A-Za-z]:[\\/]|\\\\)/u.test(root)) {
          throw new ConfigError(`"privacy.clientRoots": "${root}" must be an absolute folder (or start with ~/)`);
        }
        return root.length > 1 ? root.replace(/[\\/]+$/u, "") || root : root;
      }),
    ),
  ];
}

/** The defaults of a class. */
export function defaultPrivacy(dataClass: DataClass = "internal"): PrivacyConfig {
  return { dataClass };
}

/** Build the section; absent, `undefined` (the profile is `internal`, see `privacyOf`). */
export function buildPrivacy(
  privacy: Record<string, unknown>,
  present: boolean,
): PrivacyConfig | undefined {
  if (!present) return undefined;
  const dataClass = optionalLiteral(privacy, "privacy", "dataClass", DATA_CLASSES) ?? "internal";
  const clientRoots = rootList(privacy);
  return {
    ...defaultPrivacy(dataClass),
    ...(clientRoots === undefined ? {} : { clientRoots }),
  };
}

/** The privacy a profile is under: its section, or the `internal` defaults. */
export function privacyOf(config: Pick<LocalHarnessConfig, "privacy">): PrivacyConfig {
  return config.privacy ?? defaultPrivacy("internal");
}

/**
 * The rules of the client class for web tools. Called by the validation and by
 * `privacyForWorkspace`'s users, so both say the same thing.
 */
export function checkClientWebPolicy(webPolicy: string | undefined, privacy: PrivacyConfig): void {
  if (privacy.dataClass === "client" && (webPolicy ?? "allow") === "allow") {
    throw new ConfigError(
      `"tools.webPolicy" must be "ask" or "deny" with "privacy.dataClass: client": a web search or fetch is text that leaves the machine without explicit confirmation`,
    );
  }
}

/** Expand `~` and compare folders the way the platform does. */
function normalizeFolder(folder: string, home: string): string {
  let path = folder === "~" ? home : folder.startsWith("~/") ? `${home.replace(/[\\/]+$/u, "")}/${folder.slice(2)}` : folder;
  path = path.replace(/\\/gu, "/").replace(/\/+$/u, "") || "/";
  // Windows drives and UNC paths are case-insensitive.
  return /^[A-Za-z]:\//u.test(path) || path.startsWith("//") ? path.toLowerCase() : path;
}

/** True when `workspaceRoot` is one of `roots` or inside one. */
export function insideClientRoot(workspaceRoot: string, roots: readonly string[], home: string): boolean {
  const workspace = normalizeFolder(workspaceRoot, home);
  return roots.some((root) => {
    const folder = normalizeFolder(root, home);
    return workspace === folder || workspace.startsWith(folder === "/" ? "/" : `${folder}/`);
  });
}

/**
 * The privacy a session is under: the profile's, or `client` when the
 * workspace is inside a folder of `privacy.clientRoots` (declared in any
 * profile of the file).
 */
export function privacyForWorkspace(
  config: Pick<LocalHarnessConfig, "privacy" | "clientRoots">,
  workspaceRoot: string,
  home: string,
): PrivacyConfig & { forcedByRoot: boolean } {
  const own = privacyOf(config);
  const roots = [...new Set([...(config.clientRoots ?? []), ...(own.clientRoots ?? [])])];
  if (own.dataClass !== "client" && roots.length > 0 && insideClientRoot(workspaceRoot, roots, home)) {
    return { ...own, dataClass: "client", forcedByRoot: true };
  }
  return { ...own, forcedByRoot: false };
}

/** The host of an endpoint URL, lower case; empty when it does not parse. */
export function endpointHost(apiBase: string | undefined): string {
  if (apiBase === undefined) return "";
  try {
    return new URL(apiBase).host.toLowerCase();
  } catch {
    return "";
  }
}

/**
 * Whether a worker profile may receive a client task: same kind of endpoint
 * and same host as the delegating profile, never the Anthropic API.
 */
export function workerAllowedForClient(
  parent: Pick<LocalHarnessConfig["model"], "provider" | "apiBase">,
  worker: Pick<LocalHarnessConfig["model"], "provider" | "apiBase">,
): boolean {
  if (worker.provider === "anthropic") return false;
  if ((worker.provider ?? "openai") !== (parent.provider ?? "openai")) return false;
  const host = endpointHost(worker.apiBase);
  return host !== "" && host === endpointHost(parent.apiBase);
}
