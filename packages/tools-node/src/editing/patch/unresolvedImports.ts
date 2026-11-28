/**
 * Say when a patch makes a file import a neighbour that is not there.
 *
 * In one session a model created `documents.mock.ts` with three relative
 * imports of files that do not exist. The post-edit diagnostics answered
 * "clean" — they had been read before the language service had looked at a
 * file nobody had open — and the turn went on for a three-minute build to
 * discover what one `stat` would have said at once. This is that `stat`: it
 * needs no language server, no build and no grammar, so every host has it.
 *
 * The rule is deliberately generous about what counts as resolved, because a
 * warning that fires on correct code is worth less than no warning:
 *
 *   - only relative specifiers are read (`./x`, `../x`); a bare or aliased one
 *     belongs to a resolver this file does not have;
 *   - only specifiers the patch INTRODUCED are checked, so an import that was
 *     already dangling — a file some generator has not written yet — is never
 *     the patch's fault;
 *   - a specifier is resolved by anything that could plausibly answer it: the
 *     path itself, or any neighbour whose name starts with its last segment
 *     and a dot (`./button` is satisfied by `button.ios.tsx`), compared
 *     without regard to case;
 *   - files the same patch creates count as present, and the ones it deletes
 *     or moves away do not.
 *
 * What is left is a file that asks for a sibling nobody can point at.
 */

import { readdir } from "node:fs/promises";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import type { WorkspaceWarning } from "@localharness/protocol";
import { warningId } from "@localharness/protocol";
import { statKind } from "../../common.js";
import type { PlannedMutation, StateSnapshots } from "./plan.js";

/** Files whose imports are module specifiers this rule can read. */
const SOURCE = /\.(?:[cm]?[jt]sx?)$/i;
/** Per file, so one generated barrel cannot flood the turn. */
const MAX_REPORTED = 6;

const SPECIFIERS = [
  // import x from "./y" — export * from "./y" — import type { T } from "./y"
  /\bfrom\s*(['"])(\.{1,2}\/[^'"\r\n]*)\1/g,
  // import "./y" (side effect only)
  /\bimport\s*(['"])(\.{1,2}\/[^'"\r\n]*)\1/g,
  // import("./y") and require("./y")
  /\b(?:import|require)\s*\(\s*(['"])(\.{1,2}\/[^'"\r\n]*)\1\s*\)/g,
];

/** Drop block comments and whole-line `//` comments: commented-out imports are not imports. */
function withoutComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\r\n]/g, " "))
    .replace(/^[ \t]*\/\/.*$/gm, "");
}

/** Every relative module specifier a source file names. */
export function relativeSpecifiers(source: string): Set<string> {
  const found = new Set<string>();
  const code = withoutComments(source);
  for (const pattern of SPECIFIERS) {
    for (const match of code.matchAll(pattern)) found.add(match[2]!);
  }
  return found;
}

/** What the patch is about to make of the workspace, keyed by relative path. */
interface Pending {
  written: Set<string>;
  removed: Set<string>;
}

function pendingOf(mutations: readonly PlannedMutation[]): Pending {
  const written = new Set<string>();
  const removed = new Set<string>();
  for (const mutation of mutations) {
    if (mutation.newContent === undefined) removed.add(normal(mutation.sourcePath));
    else {
      written.add(normal(mutation.destinationPath));
      if (mutation.sourcePath !== mutation.destinationPath) removed.add(normal(mutation.sourcePath));
    }
  }
  for (const path of written) removed.delete(path);
  return { written, removed };
}

function normal(path: string): string {
  return posix.normalize(path.replaceAll("\\", "/")).toLowerCase();
}

/**
 * Whether anything could answer `specifier` written in the file at `from`
 * (workspace-relative). True whenever it cannot be decided — a target outside
 * the workspace, a directory that cannot be listed.
 */
async function resolves(
  workspaceRoot: string,
  from: string,
  specifier: string,
  pending: Pending,
): Promise<boolean> {
  const bare = specifier.split(/[?#]/, 1)[0]!;
  const target = posix.normalize(posix.join(posix.dirname(from.replaceAll("\\", "/")), bare));
  if (target === ".." || target.startsWith("../") || isAbsolute(target)) return true;
  const absolute = resolve(workspaceRoot, target);
  const inside = relative(resolve(workspaceRoot), absolute);
  if (inside.startsWith("..") || isAbsolute(inside)) return true;

  const key = normal(target);
  if (pending.written.has(key)) return true;
  if (!pending.removed.has(key) && (await statKind(absolute)) !== "missing") return true;

  // "./doc" answered by doc.ts, doc.d.ts, doc.ios.tsx …: any neighbour that
  // is the last segment plus a dot. "./doc.js" is also answered by doc.ts,
  // the NodeNext spelling; "./doc.service" is NOT answered by doc.model.ts.
  const directory = posix.dirname(target);
  const leaf = posix.basename(target).toLowerCase();
  const stems = new Set([leaf, leaf.replace(/\.(?:[cm]?js|jsx)$/, "")]);
  const answers = (name: string): boolean => {
    const lower = name.toLowerCase();
    for (const stem of stems) {
      if (stem !== "" && (lower === stem || lower.startsWith(`${stem}.`))) return true;
    }
    return false;
  };
  const prefix = directory === "." ? "" : `${normal(directory)}/`;
  for (const path of pending.written) {
    if (path.startsWith(prefix) && !path.slice(prefix.length).includes("/") && answers(path.slice(prefix.length))) {
      return true;
    }
  }
  let names: string[];
  try {
    names = await readdir(dirname(absolute));
  } catch (error) {
    // No such directory: nothing there can answer. Anything else is not
    // knowing, and not knowing is not a finding.
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
  return names.some((name) => answers(name) && !pending.removed.has(`${prefix}${name.toLowerCase()}`));
}

/**
 * One warning per file the patch writes whose NEW relative imports resolve to
 * nothing. Empty in every other case.
 *
 * Blocking: a file that imports what does not exist is defective as it
 * stands, and unlike most defects it can be re-checked with certainty — the
 * warning closes the moment the missing file appears or the import is
 * corrected, including in a later patch of the same turn.
 */
export async function unresolvedImports(
  workspaceRoot: string,
  mutations: readonly PlannedMutation[],
  before: StateSnapshots,
): Promise<WorkspaceWarning[]> {
  const pending = pendingOf(mutations);
  const warnings: WorkspaceWarning[] = [];
  for (const mutation of mutations) {
    if (mutation.newContent === undefined || !SOURCE.test(mutation.destinationPath)) continue;
    // A moved file reads every specifier from a new folder: all of them are new.
    const previous =
      mutation.sourcePath === mutation.destinationPath
        ? before.get(mutation.sourcePath)?.state
        : undefined;
    const known =
      previous?.kind === "file" && previous.content !== undefined
        ? relativeSpecifiers(previous.content)
        : new Set<string>();
    const missing: string[] = [];
    for (const specifier of relativeSpecifiers(mutation.newContent)) {
      if (known.has(specifier)) continue;
      if (!(await resolves(workspaceRoot, mutation.destinationPath, specifier, pending))) {
        missing.push(specifier);
      }
    }
    if (missing.length === 0) continue;

    const shown = missing.slice(0, MAX_REPORTED).map((specifier) => `'${specifier}'`).join(", ");
    const rest = missing.length > MAX_REPORTED ? ` (+${missing.length - MAX_REPORTED} more)` : "";
    const paths = [mutation.destinationPath];
    warnings.push({
      id: warningId("unresolved_imports", paths, missing),
      kind: "unresolved_imports",
      severity: "blocking",
      paths,
      subjects: missing,
      message:
        `Note: ${mutation.destinationPath} now imports ${shown}${rest}, and no file answers ` +
        `to that path. A relative import is resolved from the folder of the file that writes ` +
        `it (${posix.dirname(mutation.destinationPath.replaceAll("\\", "/"))}/): find the real ` +
        "location with find_files and correct the import, or create the missing file.",
    });
  }
  return warnings;
}

/**
 * Is this warning still true? Yes while the file still names one of the
 * specifiers and nothing answers it. A file that is gone took its imports
 * with it; one that cannot be read has taught this check nothing.
 */
export async function unresolvedImportsStillPresent(
  warning: WorkspaceWarning,
  workspaceRoot: string,
  currentContent: string | undefined,
): Promise<boolean> {
  const path = warning.paths[0];
  if (path === undefined) return true;
  if (currentContent === undefined) {
    return (await statKind(join(workspaceRoot, path))) !== "missing";
  }
  const named = relativeSpecifiers(currentContent);
  const nothingPending: Pending = { written: new Set(), removed: new Set() };
  for (const specifier of warning.subjects) {
    if (!named.has(specifier)) continue;
    if (!(await resolves(workspaceRoot, path, specifier, nothingPending))) return true;
  }
  return false;
}
