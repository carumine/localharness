/**
 * Say when a patch leaves the app navigating somewhere no route defines.
 *
 * This is the most reproducible failure on the whole bench. Asked to turn a
 * page into a routed shell, the model reads the feature folders — `plans`,
 * `access`, `operator-shift` — and writes those as the URL segments. The real
 * segments are Italian, and they are not a matter of taste: the menu next door
 * already calls `router.navigate(['piani'])`. The result compiles, the visible
 * verifier passes, the agent closes satisfied, and every menu entry in the app
 * now leads nowhere.
 *
 * Across 23 executions of that task the model got the names right twice.
 * Eighteen of the twenty-one failures are this exact mistake, and in every one
 * of them the correct answer was sitting in a context file the prompt had told
 * it to read. Nothing in the loop said a word: the names are well formed, the
 * syntax is valid, and no test in the workspace covers navigation.
 *
 * So the rule compares two sets of literals that must agree, and reports what
 * only one of them contains:
 *
 *   - it runs only when the patch itself defines routes, so ordinary edits pay
 *     nothing and never see it;
 *   - it reports only destinations found in files the patch does NOT write, so
 *     a link the same patch just added is work in progress, never a complaint;
 *   - it ignores everything whose destination cannot be read literally —
 *     parameters, relative hops, interpolation, external URLs.
 *
 * Like every other patch signal it reports and never blocks. A route can be
 * legitimately absent for a while, and only the author knows whether the next
 * hunk is about to add it.
 *
 * Replayed before being written, over every route file the bench has produced
 * (80 of them): it fires on the outputs that failed and stays silent on the two
 * that passed. Then over the real application at its current commit — five
 * route files of working production code — where it says nothing at all. That
 * second check is the one that matters: the bench has only this one routed
 * task, so "no false positives elsewhere on the bench" would have been an empty
 * claim.
 *
 * One consequence to state plainly: from here on, results on that task are not
 * comparable with the twenty-three runs that came before. The host now supplies
 * something it used to withhold.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { WorkspaceWarning } from "@localharness/protocol";
import { warningId } from "@localharness/protocol";
import { walkWorkspace } from "../../filesystem/workspaceWalk.js";
import type { PlannedMutation } from "./plan.js";

/** Files that can hold a route table or a navigation call. */
const SOURCE = /\.(ts|tsx|js|jsx|html)$/i;
/** Bound on files read, so one call cannot walk an enormous tree twice. */
const MAX_FILES = 600;
/** Per patch, so a large routing rewrite cannot flood the turn. */
const MAX_REPORTED = 4;

/** `path: 'piani'` — a segment the router defines. */
const DEFINED = /path\s*:\s*['"]([^'"]*)['"]/g;
/**
 * The three ways this codebase asks the router to go somewhere. Each has the
 * destination in a different group, hence the search for the one that matched.
 */
const NAVIGATED = [
  /navigate\(\s*\[\s*['"]([^'"]+)['"]/g,
  /navigateByUrl\(\s*['"]\/?([^'"]+)['"]/g,
  /routerLink\s*=\s*["']\/?([^"'[\]]+)["']/g,
];

/**
 * A segment worth comparing: a literal first hop.
 *
 * Everything else is either not a destination the router resolves statically,
 * or resolves somewhere this rule cannot see. Reporting those would be noise on
 * correct code, which is the one thing an advisory must never be.
 */
function usableSegment(raw: string): string | undefined {
  const first = raw.split(/[/?#]/)[0]?.trim();
  if (first === undefined || first === "") return undefined;
  if (first === "." || first === ".." || first.startsWith(":")) return undefined;
  if (/[${}<>\s]/.test(first)) return undefined;
  if (/^[a-z]+:/i.test(first)) return undefined; // http:, mailto:, tel:
  return first;
}

function definedIn(source: string): Set<string> {
  const found = new Set<string>();
  for (const match of source.matchAll(DEFINED)) {
    const segment = usableSegment(match[1] ?? "");
    if (segment !== undefined) found.add(segment);
  }
  // A catch-all answers for everything, so the comparison stops being meaningful.
  if (source.includes("path: '**'") || source.includes('path: "**"')) found.add("**");
  return found;
}

function navigatedIn(source: string): Set<string> {
  const found = new Set<string>();
  for (const pattern of NAVIGATED) {
    for (const match of source.matchAll(pattern)) {
      const segment = usableSegment(match[1] ?? "");
      if (segment !== undefined) found.add(segment);
    }
  }
  return found;
}

/** True when this content is a route table rather than a file that mentions one. */
function definesRoutes(source: string): boolean {
  return /path\s*:\s*['"]/.test(source) && /Routes\b|loadChildren|component\s*:/.test(source);
}

interface WorkspaceRoutes {
  defined: Set<string>;
  /**
   * Destinations found in files this patch does NOT write. They are the ones
   * worth checking: a destination the same patch just introduced is work in
   * progress, and reporting it would fire on the first hunk of every feature.
   */
  navigatedElsewhere: Set<string>;
  /**
   * How many source files were actually read. Zero means the walk found
   * nothing — a deleted or unreadable workspace — and every set above is empty
   * for want of looking rather than for want of routes. A re-check must be
   * able to tell those two apart, or a workspace that vanished would read as
   * a workspace that was repaired.
   */
  filesRead: number;
}

/**
 * Read the workspace once, honouring what the patch is about to write: the
 * files it changes are read from the patch, not from disk, because at call time
 * they may or may not have been committed yet.
 */
async function readWorkspace(
  root: string,
  pending: Map<string, string>,
): Promise<WorkspaceRoutes> {
  const defined = new Set<string>();
  const navigatedElsewhere = new Set<string>();
  const { entries } = await walkWorkspace(root, { maxEntries: 4000 });
  let visited = 0;
  // Only successful reads: a file that could not be opened taught this scan
  // nothing, and counting it would make an unreadable tree look surveyed.
  let filesRead = 0;
  for (const entry of entries) {
    if (entry.kind !== "file" || !SOURCE.test(entry.relative)) continue;
    if (pending.has(entry.relative)) continue; // read from the patch, below
    if (visited >= MAX_FILES) break;
    visited += 1;
    let source: string;
    try {
      source = await readFile(join(root, entry.relative), "utf8");
    } catch {
      continue; // unreadable file: skip, never fail the patch that carries this
    }
    filesRead += 1;
    for (const segment of definedIn(source)) defined.add(segment);
    for (const segment of navigatedIn(source)) navigatedElsewhere.add(segment);
  }
  // The patched files as they are ABOUT to be, not as they are on disk: at call
  // time the commit may not have happened yet. Their routes count, their own
  // navigation does not.
  for (const [path, source] of pending) {
    if (!SOURCE.test(path)) continue;
    filesRead += 1;
    for (const segment of definedIn(source)) defined.add(segment);
  }
  return { defined, navigatedElsewhere, filesRead };
}

/**
 * One warning when the patch defines routes and leaves pre-existing navigation
 * targets undefined. Empty in every other case, which is nearly always.
 *
 * Blocking. Every reading of the 09/08 evidence says so: the application is
 * broken in the plainest sense — its menus lead nowhere — the code compiles,
 * and the visible verifier passes. When the only signal that the work is wrong
 * is this one, it cannot also be the one that yields.
 */
export async function danglingRoutes(
  root: string,
  mutations: readonly PlannedMutation[],
): Promise<WorkspaceWarning[]> {
  const pending = new Map<string, string>();
  const routeFiles: string[] = [];
  for (const mutation of mutations) {
    if (mutation.newContent === undefined) continue;
    pending.set(mutation.destinationPath, mutation.newContent);
    if (definesRoutes(mutation.newContent)) routeFiles.push(mutation.destinationPath);
  }
  if (routeFiles.length === 0) return [];

  const dangling = await danglingSegments(root, pending);
  if (dangling.length === 0 || dangling.length > MAX_REPORTED) return [];

  return [
    {
      id: warningId("dangling_routes", routeFiles, dangling),
      kind: "dangling_routes",
      severity: "blocking",
      paths: routeFiles,
      subjects: dangling,
      message:
        `Note: this workspace navigates to ${dangling.map((s) => `'${s}'`).join(", ")}, ` +
        "but no route now defines those paths. Route paths are the URLs the rest " +
        "of the app already calls: check how it navigates before naming them.",
    },
  ];
}

/**
 * Segments the workspace navigates to and no route defines, sorted.
 *
 * `pending` holds files that are about to be written but may not be on disk
 * yet; at re-check time there is nothing pending and every file is read as it
 * stands, which is the whole point — the question is about the workspace now,
 * not about the patch that raised the alarm.
 */
export async function danglingSegments(
  root: string,
  pending: Map<string, string>,
): Promise<string[]> {
  const { defined, navigatedElsewhere } = await readWorkspace(root, pending);
  // A catch-all route answers for every URL, so nothing can be said to dangle.
  if (defined.has("**")) return [];
  return [...navigatedElsewhere].filter((segment) => !defined.has(segment)).sort();
}

/**
 * Is this warning still true? Yes while any of the segments it named is still
 * navigated to and still undefined.
 *
 * The zero-files guard is the whole reason this is not written in terms of
 * `danglingSegments`. A deleted or unreadable workspace produces empty sets,
 * from which "nothing dangles" follows — which is how a repository that
 * vanished would be recorded as a defect repaired. Nothing read means nothing
 * learned, and the warning stays open.
 */
export async function danglingRoutesStillPresent(
  warning: WorkspaceWarning,
  root: string,
): Promise<boolean> {
  let routes: WorkspaceRoutes;
  try {
    routes = await readWorkspace(root, new Map());
  } catch {
    return true;
  }
  if (routes.filesRead === 0) return true;
  // A catch-all route answers for every URL, so nothing can be said to dangle.
  if (routes.defined.has("**")) return false;
  return warning.subjects.some(
    (segment) =>
      routes.navigatedElsewhere.has(segment) && !routes.defined.has(segment),
  );
}
