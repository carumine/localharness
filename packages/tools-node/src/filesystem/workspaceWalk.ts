/**
 * Shared bounded workspace traversal for observation tools (search, map).
 * Deterministic order, no symlink following, generated/dependency
 * directories excluded — the walk must never leave the workspace or drown
 * in artifacts the model has no business reading.
 */

import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { throwIfCancelled } from "../common.js";

/** Directory names that are dependency/build output, never project source. */
export const EXCLUDED_DIRECTORIES: ReadonlySet<string> = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "dist",
  "build",
  "out",
  "coverage",
  "__pycache__",
  ".venv",
  "venv",
  ".idea",
  ".vscode",
  ".vscode-test",
  ".tmp",
  ".next",
  ".turbo",
  "target",
]);

export interface WalkEntry {
  /** Absolute path of the entry. */
  absolute: string;
  /** Path relative to the walk root, forward slashes. */
  relative: string;
  kind: "file" | "directory";
  /** Zero for the walk root's direct children. */
  depth: number;
}

export interface WalkOptions {
  /** Stop descending below this depth (root children are depth 0). */
  maxDepth?: number;
  /** Hard cap on yielded entries; the walk reports hitting it. */
  maxEntries?: number;
  /**
   * Directories the caller will discard anyway, tested on the walk-relative
   * path before descending. A skipped directory is neither yielded nor
   * entered, so its subtree does not spend `maxEntries` — the budget that
   * decides whether the rest of the tree is covered at all.
   */
  skipDirectory?: (relative: string) => boolean;
  /**
   * The user's Stop. A wide tree is the longest read-only wait in the
   * product, so the walk is where cancellation has to be felt: it throws
   * ToolCancelledError at the next directory instead of finishing a traversal
   * whose result nobody will read.
   */
  signal?: AbortSignal;
}

export interface WalkResult {
  entries: WalkEntry[];
  /** True when maxEntries stopped the walk before the tree was covered. */
  truncated: boolean;
}

/**
 * Breadth-first so a shallow overview survives truncation: when the entry
 * budget runs out, what was already collected is the TOP of the tree, not an
 * arbitrary deep corner.
 */
export async function walkWorkspace(
  root: string,
  options: WalkOptions = {},
): Promise<WalkResult> {
  const maxDepth = options.maxDepth ?? Number.POSITIVE_INFINITY;
  const maxEntries = options.maxEntries ?? 20_000;
  const entries: WalkEntry[] = [];
  const queue: Array<{ absolute: string; relative: string; depth: number }> = [
    { absolute: root, relative: "", depth: 0 },
  ];
  // Head index instead of shift(): shifting re-indexes the whole array and
  // turns a wide tree into quadratic queue maintenance.
  for (let head = 0; head < queue.length; head += 1) {
    throwIfCancelled(options.signal, "the workspace walk");
    const directory = queue[head]!;
    let children: Dirent[];
    try {
      children = await readdir(directory.absolute, { withFileTypes: true });
    } catch {
      continue; // unreadable directory: skip, never abort the whole walk
    }
    children.sort((a, b) => a.name.localeCompare(b.name));
    for (const child of children) {
      // Symlinks/junctions may point outside the workspace; skip them all.
      if (child.isSymbolicLink()) continue;
      const relative = directory.relative
        ? `${directory.relative}/${child.name}`
        : child.name;
      const absolute = join(directory.absolute, child.name);
      if (child.isDirectory()) {
        if (EXCLUDED_DIRECTORIES.has(child.name)) continue;
        if (options.skipDirectory?.(relative)) continue;
        if (entries.length >= maxEntries) return { entries, truncated: true };
        entries.push({ absolute, relative, kind: "directory", depth: directory.depth });
        if (directory.depth + 1 <= maxDepth) {
          queue.push({ absolute, relative, depth: directory.depth + 1 });
        }
      } else if (child.isFile()) {
        if (entries.length >= maxEntries) return { entries, truncated: true };
        entries.push({ absolute, relative, kind: "file", depth: directory.depth });
      }
    }
  }
  return { entries, truncated: false };
}
