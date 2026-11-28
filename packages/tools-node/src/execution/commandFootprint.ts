/**
 * What a shell command left behind.
 *
 * A file tool declares the path it touches and can undo it. `run_command`
 * declared nothing, and that asymmetry put the most dangerous tool behind the
 * thinnest reporting: in one benchmark run, one task ran nineteen
 * PowerShell commands — directory trees created, `Remove-Item -Recurse -Force`,
 * setup scripts — and reported zero changed paths. Eleven regressions went
 * unnoticed by everyone until the verifier counted them at the end.
 *
 * An arbitrary command cannot be made reversible, and pretending otherwise
 * would be worse than leaving it alone. It can be made *visible*: photograph
 * the workspace either side of the run and say what moved. The model then sees
 * "this command touched 11 files" instead of nothing.
 *
 * Two ways of taking the photograph, and git comes first.
 *
 * Where the workspace is under git — one repository, or a folder holding
 * several — the photograph is `git status`: the paths that differ from HEAD,
 * each with its size and mtime. That is small however large the tree is, and
 * it leaves out exactly what a reader does not want named: build output,
 * caches, everything a `.gitignore` covers. The stat walk this module started
 * with stopped looking past 4,000 files, which in one session meant that in a
 * folder of Angular projects neither an `echo > file` nor a `Remove-Item` was
 * recorded at all, while the handoff of the same run listed `.angular/cache`
 * among the files "changed so far".
 *
 * Without git the walk is still what there is. Only size and mtime are read —
 * never file contents — so the cost is one stat per file, and it reuses the
 * shared bounded traversal that already skips .git, node_modules and build
 * output. Past the entry cap the footprint reports that it stopped looking
 * rather than claiming a workspace is unchanged when it merely went unread.
 */

import { stat } from "node:fs/promises";
import { join, relative } from "node:path";
import type { PathChange } from "@localharness/protocol";
import { walkWorkspace } from "../filesystem/workspaceWalk.js";
import {
  workspacePathOf,
  workspaceRepositories,
  type WorkspaceRepository,
} from "../git/repositories.js";
import { runGit } from "../git/runGit.js";

/** Files beyond this are not tracked; the comparison then says it is partial. */
const MAX_TRACKED_FILES = 4_000;
/** Stamp of a path that is named but is not on disk. */
const ABSENT = "absent";

export interface Footprint {
  /**
   * Relative path -> "size:mtimeMs". From a walk, every file under the root,
   * so a missing key means the file did not exist. From git, only the paths
   * that differ from HEAD, where a path git names but disk lacks is "absent".
   */
  files: Map<string, string>;
  /** True when the cap stopped the walk: absence of a path proves nothing. */
  truncated: boolean;
  /** Set when git took the photograph. */
  git?: {
    repositories: readonly WorkspaceRepository[];
    /** Paths git reports as new: untracked, or added to the index. */
    added: Set<string>;
  };
}

async function stamp(absolute: string): Promise<string> {
  try {
    const info = await stat(absolute);
    return info.isFile() ? `${info.size}:${info.mtimeMs}` : ABSENT;
  } catch {
    return ABSENT;
  }
}

/** Git processes run at once for a workspace that is a folder of repositories. */
const GIT_CONCURRENCY = 4;
/** Stats in flight at once while stamping the paths git named. */
const STAT_CONCURRENCY = 32;

/** `work` over every item, at most `limit` at a time, results in order. */
async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]!);
    }
  });
  await Promise.all(lanes);
  return results;
}

/**
 * What differs from HEAD in every repository, or undefined when git could not
 * say for one of them — a half-answered question is no photograph.
 *
 * Git is asked first and the disk only afterwards. When git names more paths
 * than can be compared, nothing is stat'ed at all: the photograph comes back
 * empty and truncated, which is what it would have been worth anyway. That
 * case used to stamp the first 4,000 paths one at a time, before and after
 * every command — in a folder of 24 repositories with logs and build
 * directories that nobody ignores, 1.7-2.9 s added to each `run_command`, for
 * an answer that was "not tracked" in 133 cases out of 135.
 */
async function gitFootprint(
  workspaceRoot: string,
  repositories: readonly WorkspaceRepository[],
  baseline: Footprint | undefined,
): Promise<Footprint | undefined> {
  const statuses = await mapBounded(repositories, GIT_CONCURRENCY, (repository) =>
    // --no-optional-locks: a status taken around someone else's command must
    // not hold the index lock that command may be about to ask for.
    runGit(repository.root, [
      "--no-optional-locks",
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--no-renames",
    ]),
  );
  const named: Array<{ path: string; added: boolean }> = [];
  const seen = new Set<string>();
  for (const [index, output] of statuses.entries()) {
    if (output.exitCode !== 0) return undefined;
    const repository = repositories[index]!;
    for (const entry of output.stdout.split("\0")) {
      if (entry.length < 4) continue;
      const path = workspacePathOf(repository, entry.slice(3));
      // Outside the workspace: a repository that encloses it has such files.
      if (path === undefined || seen.has(path)) continue;
      seen.add(path);
      named.push({ path, added: entry[0] === "?" || entry[0] === "A" || entry[1] === "A" });
    }
  }
  if (named.length > MAX_TRACKED_FILES) {
    return { files: new Map(), truncated: true, git: { repositories, added: new Set() } };
  }
  // A path that differed before and no longer does was committed, restored or
  // deleted. Only its stamp can tell which, so it is read here as well.
  const paths = [...seen, ...[...(baseline?.files.keys() ?? [])].filter((path) => !seen.has(path))];
  const stamps = await mapBounded(paths, STAT_CONCURRENCY, (path) => stamp(join(workspaceRoot, path)));
  const files = new Map(paths.map((path, index) => [path, stamps[index]!] as const));
  const added = new Set(named.filter((entry) => entry.added).map((entry) => entry.path));
  return { files, truncated: false, git: { repositories, added } };
}

/**
 * Whether a photograph can be compared with anything: false when git named
 * more paths than the comparison takes, so nothing was recorded. A caller
 * holding such a "before" need not take the "after": the answer is already
 * known to be "not tracked".
 */
export function footprintAvailable(footprint: Footprint): boolean {
  return !(footprint.truncated && footprint.git !== undefined && footprint.files.size === 0);
}

/** Size and mtime of every file under `directory`, bounded and content-free. */
async function walkFootprint(workspaceRoot: string, directory: string): Promise<Footprint> {
  const files = new Map<string, string>();
  let walk: Awaited<ReturnType<typeof walkWorkspace>>;
  try {
    walk = await walkWorkspace(directory, { maxEntries: MAX_TRACKED_FILES });
  } catch {
    // An unreadable workspace must not fail the command that uses it.
    return { files, truncated: true };
  }
  // The walk is rooted where the command runs; the paths it reports are the
  // workspace's, like every other changed path.
  const prefix = relative(workspaceRoot, directory).replaceAll("\\", "/");
  for (const entry of walk.entries) {
    if (entry.kind !== "file") continue;
    try {
      const info = await stat(entry.absolute);
      files.set(
        prefix === "" ? entry.relative : `${prefix}/${entry.relative}`,
        `${info.size}:${info.mtimeMs}`,
      );
    } catch {
      // Gone between the walk and the stat: the comparison will say so.
    }
  }
  return { files, truncated: walk.truncated };
}

/**
 * Photograph the workspace around a command run in `directory`.
 *
 * `baseline` is the photograph taken before the command: the second one is
 * taken the same way, against the same repositories, so the two can be
 * compared. A workspace git stopped answering for between the two has not
 * been observed, and says so.
 */
export async function captureFootprint(
  workspaceRoot: string,
  directory: string = workspaceRoot,
  baseline?: Footprint,
): Promise<Footprint> {
  if (baseline && !baseline.git) return walkFootprint(workspaceRoot, directory);
  let repositories: readonly WorkspaceRepository[];
  try {
    repositories = baseline?.git?.repositories ?? (await workspaceRepositories(workspaceRoot));
  } catch {
    repositories = [];
  }
  if (repositories.length > 0) {
    const viaGit = await gitFootprint(workspaceRoot, repositories, baseline).catch(() => undefined);
    if (viaGit) return viaGit;
  }
  return baseline?.git
    ? { files: new Map(), truncated: true, git: baseline.git }
    : walkFootprint(workspaceRoot, directory);
}

export interface FootprintDiff {
  changes: PathChange[];
  /** True when either side was truncated, so the diff may be incomplete. */
  partial: boolean;
}

/**
 * What changed between two footprints, as ordinary path changes.
 *
 * A file present on both sides with a different size or mtime counts as
 * updated. Deliberately conservative in one direction only: a command that
 * rewrites a file with identical bytes and mtime is invisible here, which is
 * preferable to inventing changes that did not happen.
 */
export function diffFootprints(before: Footprint, after: Footprint): FootprintDiff {
  const changes: PathChange[] = [];
  const partial = before.truncated || after.truncated;
  if (after.git) {
    // Nothing can be said about a workspace git answered for only once, nor
    // when either photograph is empty because git named too much.
    if (!before.git || !footprintAvailable(before) || !footprintAvailable(after)) {
      return { changes, partial: true };
    }
    for (const [path, current] of after.files) {
      // Not named before: it matched HEAD, or was not there at all.
      const previous = before.files.get(path);
      if (previous === current) continue;
      const operation =
        current === ABSENT
          ? "delete"
          : previous === ABSENT || (previous === undefined && after.git.added.has(path))
            ? "create"
            : "update";
      changes.push({ path, expectedKind: "file", operation });
    }
  } else {
    for (const [path, current] of after.files) {
      const previous = before.files.get(path);
      if (previous === undefined) {
        changes.push({ path, expectedKind: "file", operation: "create" });
      } else if (previous !== current) {
        changes.push({ path, expectedKind: "file", operation: "update" });
      }
    }
    for (const path of before.files.keys()) {
      if (!after.files.has(path)) {
        changes.push({ path, expectedKind: "file", operation: "delete" });
      }
    }
  }
  changes.sort((left, right) => left.path.localeCompare(right.path));
  return { changes, partial };
}

/** How many paths to name before summarizing the rest. */
const MAX_NAMED = 12;

/**
 * One line the model can act on, or undefined when the command changed nothing
 * that could be seen.
 */
export function describeFootprint(diff: FootprintDiff): string | undefined {
  if (diff.changes.length === 0) {
    return diff.partial
      ? "Workspace changes were not tracked: too many files to compare cheaply."
      : undefined;
  }
  const counts = { create: 0, update: 0, delete: 0, move: 0 };
  for (const change of diff.changes) counts[change.operation] += 1;
  const summary = [
    counts.create > 0 ? `${counts.create} created` : undefined,
    counts.update > 0 ? `${counts.update} modified` : undefined,
    counts.delete > 0 ? `${counts.delete} deleted` : undefined,
  ]
    .filter((part): part is string => part !== undefined)
    .join(", ");

  const named = diff.changes.slice(0, MAX_NAMED).map((change) => `${change.operation[0]!.toUpperCase()} ${change.path}`);
  const rest = diff.changes.length - named.length;
  return (
    `This command changed the workspace: ${summary}.` +
    (diff.partial ? " The comparison was partial: not every file could be tracked." : "") +
    `\n${named.join("\n")}${rest > 0 ? `\n... and ${rest} more` : ""}`
  );
}
