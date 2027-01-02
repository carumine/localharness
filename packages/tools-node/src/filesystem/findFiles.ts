/**
 * find_files — locate files by NAME, not by content.
 *
 * The gap this fills was measured on a benchmark suite: the two trajectories that
 * failed the workspace suite both opened with a burst of list_directory (seven
 * and five calls) purely to discover where three files lived, while the two
 * that passed went straight to read_file. The model knew *what* it wanted and
 * not *where* it was, and had no tool for that question: list_directory walks,
 * search_text reads contents, and neither answers "where is plans.routes.ts".
 *
 * Matching is case-insensitive because a model guessing at casing should not be
 * punished for it, and a bare pattern with no slash matches the basename, which
 * is the common case ("find_files('plans.routes.ts')").
 */

import { lstat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import type { RawExecution, ToolAdapter, Verification } from "@localharness/protocol";
import { guardedExecute, observe, requireString, resolveRealWithinWorkspace } from "../common.js";
import { walkWorkspace } from "./workspaceWalk.js";

const DEFAULT_MAX_RESULTS = 50;
const HARD_MAX_RESULTS = 200;
const MAX_PATTERN_CHARS = 256;
const MAX_FILES_SCANNED = 20_000;
/** How many near-miss names to offer when nothing matched. */
const SUGGESTIONS = 5;

/**
 * Glob to RegExp. Only the operators a model actually reaches for: `**` across
 * separators, `*` and `?` within one segment. Everything else is literal, so a
 * pattern containing regex metacharacters cannot turn into an accidental
 * catch-all.
 */
export function globToRegExp(pattern: string): RegExp {
  let out = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!;
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        // `**/` may also match zero directories, so a/**/b matches a/b.
        if (pattern[index + 2] === "/") {
          out += "(?:.*/)?";
          index += 2;
        } else {
          out += ".*";
          index += 1;
        }
      } else {
        out += "[^/]*";
      }
      continue;
    }
    if (char === "?") {
      out += "[^/]";
      continue;
    }
    out += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`, "i");
}

/** Shared-affix similarity, for suggesting near misses on an empty result. */
function similarity(left: string, right: string): number {
  const a = left.toLowerCase();
  const b = right.toLowerCase();
  if (a === b) return 1;
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  return (prefix + suffix) / Math.max(a.length, b.length);
}

function basename(relative: string): string {
  const cut = relative.lastIndexOf("/");
  return cut === -1 ? relative : relative.slice(cut + 1);
}

/** The literal directory before the first glob operator, when it is safe to walk there. */
function fixedPatternDirectory(pattern: string): string | undefined {
  const magic = pattern.search(/[*?]/);
  const fixed = magic === -1 ? pattern : pattern.slice(0, magic);
  const slash = fixed.lastIndexOf("/");
  if (slash <= 0) return undefined;
  const directory = fixed.slice(0, slash);
  if (isAbsolute(directory) || directory.split("/").includes("..")) return undefined;
  return directory;
}

export function findFilesTool(workspaceRoot: string): ToolAdapter {
  return {
    spec: {
      name: "find_files",
      description:
        "Locate files by path or name pattern, without reading their contents. " +
        "Use this instead of walking the tree with list_directory when you know what a file is called but not where it is. " +
        "Supports ** across directories, * and ? within one path segment; a pattern with no \"/\" is matched against the file name alone. " +
        "Matching is case-insensitive. Returns workspace-relative paths.",
      parameters: {
        type: "object",
        required: ["pattern"],
        additionalProperties: false,
        properties: {
          pattern: {
            type: "string",
            description: 'Name or glob, e.g. "routes.ts", "*.routes.ts", "src/**/*.yml"',
          },
          path: {
            type: "string",
            description: "Optional workspace-relative subtree to search in",
          },
          max_results: {
            type: "integer",
            description: `Maximum paths to return (default ${DEFAULT_MAX_RESULTS}, max ${HARD_MAX_RESULTS})`,
          },
        },
      },
      readonly: true,
    },

    execute: guardedExecute(async (args, context): Promise<RawExecution> => {
      const pattern = requireString(args, "pattern").trim();
      if (pattern.length === 0 || pattern.length > MAX_PATTERN_CHARS) {
        return {
          observations: [
            observe("system", `pattern must be 1-${MAX_PATTERN_CHARS} characters`),
          ],
          changedPaths: [],
          error: { code: "INVALID_PATTERN", message: "pattern length out of range" },
        };
      }

      const subtree = typeof args.path === "string" && args.path.trim() !== "" ? args.path.trim() : undefined;
      const searchRoot = subtree
        ? await resolveRealWithinWorkspace(workspaceRoot, subtree)
        : workspaceRoot;

      const requested = typeof args.max_results === "number" ? args.max_results : DEFAULT_MAX_RESULTS;
      const limit = Math.max(1, Math.min(HARD_MAX_RESULTS, Math.trunc(requested)));

      const fixedDirectory = fixedPatternDirectory(pattern);
      let walkRoot = searchRoot;
      let useFixedDirectory = false;
      if (fixedDirectory) {
        const candidate = resolve(workspaceRoot, subtree ?? ".", fixedDirectory);
        let stats: Awaited<ReturnType<typeof lstat>> | undefined;
        try {
          stats = await lstat(candidate);
        } catch {
          // A missing fixed prefix is not a reason to lose the empty-result
          // suggestions from the search root.
        }
        if (stats?.isDirectory() && !stats.isSymbolicLink()) {
          try {
            // Keep the physical confinement check for real directories, while
            // treating a link in the fixed prefix as a reason to use searchRoot.
            await resolveRealWithinWorkspace(workspaceRoot, candidate);
            walkRoot = candidate;
            useFixedDirectory = true;
          } catch (error) {
            if ((error as { code?: string }).code !== "PATH_OUTSIDE_WORKSPACE") throw error;
          }
        }
      }
      const { entries, truncated } = await walkWorkspace(walkRoot, {
        maxEntries: MAX_FILES_SCANNED,
        signal: context?.signal,
      });
      const files = entries
        .filter((entry) => entry.kind === "file")
        .map((entry) =>
          useFixedDirectory
            ? { ...entry, relative: relative(searchRoot, entry.absolute).replaceAll("\\", "/") }
            : entry,
        );

      // A pattern without a separator is a question about the NAME, which is
      // what a model asking "where is X" actually means.
      const matchesName = !pattern.includes("/");
      const expression = globToRegExp(pattern);
      const prefix = subtree ? `${subtree.replace(/\/+$/, "")}/` : "";
      const matched: string[] = [];
      for (const entry of files) {
        const subject = matchesName ? basename(entry.relative) : entry.relative;
        if (expression.test(subject)) matched.push(`${prefix}${entry.relative}`);
      }

      if (matched.length === 0) {
        // Same discipline as search_text: an empty result must say what was
        // looked at, so "not found" is evidence rather than a dead end.
        const near = files
          .map((entry) => ({ name: basename(entry.relative), path: entry.relative }))
          .map((entry) => ({ ...entry, score: similarity(entry.name, basename(pattern)) }))
          .filter((entry) => entry.score >= 0.4)
          .sort((left, right) => right.score - left.score)
          .slice(0, SUGGESTIONS);
        const scope = subtree ? `"${subtree}"` : "the workspace";
        const absence = truncated
          ? " The walk was truncated, so absence is not proven."
          : near.length === 0
            ? " No similarly named file exists either; the file may be absent from this workspace."
            : "";
        const message =
          `No file matches "${pattern}" in ${scope} (${files.length} file(s) scanned` +
          `${truncated ? `, walk truncated at ${MAX_FILES_SCANNED} entries` : ""}).` +
          (near.length > 0
            ? `\nClosest names: ${near.map((entry) => entry.path).join(", ")}`
            : "") +
          absence;
        return { observations: [observe("system", message)], changedPaths: [] };
      }

      const shown = matched.slice(0, limit);
      const header =
        `${matched.length} file(s) match "${pattern}"` +
        (matched.length > shown.length ? `, showing first ${shown.length}` : "") +
        (truncated
          ? " (walk truncated: results may be incomplete)"
          : matched.length > shown.length
            ? " (results may be incomplete)"
            : "");
      return {
        observations: [observe("system", `${header}\n${shown.join("\n")}`)],
        changedPaths: [],
        verificationHint: { matched: shown },
      };
    }),

    async verify(_args, raw): Promise<Verification> {
      const matched = raw.verificationHint?.matched;
      if (!Array.isArray(matched)) {
        return { status: "success", details: "no matches to verify" };
      }
      return {
        status: "success",
        details: `${matched.length} path(s) reported`,
      };
    },
  };
}
