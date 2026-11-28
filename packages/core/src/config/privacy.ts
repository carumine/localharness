/**
 * Validation of the `privacy:` section — who may see the code of the
 * profile's workspace, and what that means for everything that sends text to
 * a third party.
 *
 * Absence is `internal`, not "anything goes": a consultation then leaves the
 * machine only as an abstract question, scanned by the host and approved by
 * the user byte for byte. The dossier consultants of `consult:` (the Claude
 * Code CLI reading the repository, the current diff, the editor) need an
 * explicit `dataClass: public`.
 */

import { ConfigError, optionalLiteral } from "./primitives.js";
import type { ConsultConfig, DataClass, LocalHarnessConfig, PrivacyConfig } from "./types.js";

export const PRIVACY_KEYS = ["dataClass", "blockedTerms", "allowedTerms", "onFinding", "clientRoots"] as const;
export const DATA_CLASSES = ["public", "internal", "client"] as const;
export const FINDING_ACTIONS = ["block", "mask"] as const;

const MAX_TERMS = 500;

function termList(section: Record<string, unknown>, key: string): string[] {
  const value = section[key];
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.trim() === "")) {
    throw new ConfigError(`"privacy.${key}" must be a list of non-empty strings`);
  }
  if (value.length > MAX_TERMS) throw new ConfigError(`"privacy.${key}" accepts at most ${MAX_TERMS} terms`);
  const terms = (value as string[]).map((item) => item.trim());
  const short = terms.find((term) => term.replace(/[^\p{L}\p{N}]/gu, "").length < 2);
  if (short !== undefined) {
    throw new ConfigError(`"privacy.${key}": "${short}" is too short to match safely`);
  }
  return [...new Set(terms)];
}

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

/** The defaults of a class: a client profile blocks, the others mask. */
export function defaultPrivacy(dataClass: DataClass = "internal"): PrivacyConfig {
  return { dataClass, blockedTerms: [], allowedTerms: [], onFinding: dataClass === "client" ? "block" : "mask" };
}

/** Build the section; absent, `undefined` (the profile is `internal`, see `privacyOf`). */
export function buildPrivacy(
  privacy: Record<string, unknown>,
  present: boolean,
): PrivacyConfig | undefined {
  if (!present) return undefined;
  const dataClass = optionalLiteral(privacy, "privacy", "dataClass", DATA_CLASSES) ?? "internal";
  const onFinding = optionalLiteral(privacy, "privacy", "onFinding", FINDING_ACTIONS);
  const clientRoots = rootList(privacy);
  return {
    ...defaultPrivacy(dataClass),
    blockedTerms: termList(privacy, "blockedTerms"),
    allowedTerms: termList(privacy, "allowedTerms"),
    ...(onFinding === undefined ? {} : { onFinding }),
    ...(clientRoots === undefined ? {} : { clientRoots }),
  };
}

/** The privacy a profile is under: its section, or the `internal` defaults. */
export function privacyOf(config: Pick<LocalHarnessConfig, "privacy">): PrivacyConfig {
  return config.privacy ?? defaultPrivacy("internal");
}

/**
 * The cross-section rule: outside `public`, only the abstract consultant.
 * Every profile of the file is validated at startup, so a client profile with
 * a consultant that reads the workspace fails before any session begins.
 */
export function checkConsultPrivacy(consult: ConsultConfig | undefined, privacy: PrivacyConfig): void {
  if (consult === undefined) return;
  if (consult.mode === "abstract") {
    if (privacy.dataClass === "client" && consult.retention === undefined) {
      throw new ConfigError(
        `"consult.retention" is required with "privacy.dataClass: client": declare the provider-side retention of the commercial API key (for example "30 days, commercial API organization"); it is shown in every preview`,
      );
    }
    return;
  }
  if (privacy.dataClass !== "public") {
    throw new ConfigError(
      `"consult" needs "mode: abstract" with "privacy.dataClass: ${privacy.dataClass}": the dossier consultants (command, profile, editor) send the diff and let the consultant read the workspace. ` +
        `Use "consult.mode: abstract", or "privacy.dataClass: public" for a workspace whose code may leave the machine`,
    );
  }
}

/**
 * The rules of the client class that do not concern the consultant: the web
 * tools are never admitted without asking. Called by the validation and by
 * `privacyForWorkspace`'s users, so both say the same thing.
 */
export function checkClientWebPolicy(webPolicy: string | undefined, privacy: PrivacyConfig): void {
  if (privacy.dataClass === "client" && (webPolicy ?? "allow") === "allow") {
    throw new ConfigError(
      `"tools.webPolicy" must be "ask" or "deny" with "privacy.dataClass: client": a web search or fetch is text that leaves the machine without the scanner or a preview`,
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
 * profile of the file). The terms of the profile are kept; findings block.
 */
export function privacyForWorkspace(
  config: Pick<LocalHarnessConfig, "privacy" | "clientRoots">,
  workspaceRoot: string,
  home: string,
): PrivacyConfig & { forcedByRoot: boolean } {
  const own = privacyOf(config);
  const roots = [...new Set([...(config.clientRoots ?? []), ...(own.clientRoots ?? [])])];
  if (own.dataClass !== "client" && roots.length > 0 && insideClientRoot(workspaceRoot, roots, home)) {
    return { ...own, dataClass: "client", onFinding: "block", forcedByRoot: true };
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
