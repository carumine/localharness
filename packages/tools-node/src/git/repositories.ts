/**
 * Which git work trees a workspace is made of.
 *
 * Every git question this package asks used to assume the answer was "one, at
 * the workspace root". A folder that merely CONTAINS checkouts broke that
 * silently: a run opened on `c:\Workspace`, whose projects are
 * each their own repository, got `GIT_NO_REPOSITORY` from a root-only query and
 * no command footprint at all, because the stat walk gave up past its file cap.
 *
 * The answer is still cheap to find. Either the workspace sits inside a work
 * tree — one `rev-parse` — or its repositories are a few levels below it, and
 * a bounded directory scan that stops at the first `.git` of each branch finds
 * them without reading a single file.
 */

import type { Dirent } from "node:fs";
import { readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { EXCLUDED_DIRECTORIES } from "../filesystem/workspaceWalk.js";
import { runGit } from "./runGit.js";

/** Levels below the workspace searched for a checkout (its children are 1). */
const MAX_NESTED_DEPTH = 3;
/** A scan this wide has stopped being a folder of projects. */
const MAX_DIRECTORIES_SCANNED = 2_000;
const MAX_NESTED_REPOSITORIES = 24;

export interface WorkspaceRepository {
  /** Absolute root of the work tree. */
  root: string;
  /**
   * The root as a workspace-relative path with forward slashes: "" when the
   * work tree is the workspace itself, ".." segments when it encloses it.
   */
  prefix: string;
}

/** Resolve through the filesystem so short names and junctions compare equal. */
async function physical(path: string): Promise<string> {
  try {
    return await realpath(resolve(path));
  } catch {
    return resolve(path);
  }
}

async function describe(workspaceRoot: string, root: string): Promise<WorkspaceRepository> {
  const prefix = relative(await physical(workspaceRoot), await physical(root));
  return { root, prefix: prefix.replaceAll("\\", "/") };
}

/** The work tree `directory` is inside, or undefined when it is in none. */
export async function enclosingRepository(
  directory: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const output = await runGit(directory, ["rev-parse", "--show-toplevel"], signal);
  const top = output.stdout.trim();
  return output.exitCode === 0 && top !== "" ? resolve(top) : undefined;
}

/**
 * Checkouts below a directory that is not itself in one, in path order. A
 * directory holding a `.git` entry — a folder, or the file a worktree and a
 * submodule use — is a repository and is not searched further.
 */
export async function nestedRepositories(root: string): Promise<string[]> {
  const found: string[] = [];
  const queue: Array<{ absolute: string; depth: number }> = [{ absolute: root, depth: 0 }];
  for (let head = 0; head < queue.length && head < MAX_DIRECTORIES_SCANNED; head += 1) {
    const directory = queue[head]!;
    let children: Dirent[];
    try {
      children = await readdir(directory.absolute, { withFileTypes: true });
    } catch {
      continue;
    }
    if (directory.depth > 0 && children.some((child) => child.name === ".git")) {
      found.push(directory.absolute);
      if (found.length >= MAX_NESTED_REPOSITORIES) break;
      continue;
    }
    if (directory.depth >= MAX_NESTED_DEPTH) continue;
    for (const child of children.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!child.isDirectory() || child.isSymbolicLink()) continue;
      if (EXCLUDED_DIRECTORIES.has(child.name)) continue;
      queue.push({ absolute: join(directory.absolute, child.name), depth: directory.depth + 1 });
    }
  }
  return found.sort((a, b) => a.localeCompare(b));
}

/**
 * The work trees git questions about this workspace have to be put to: the
 * one that encloses it, or else the ones nested inside it. Empty when git is
 * missing or the workspace holds no repository at all.
 */
export async function workspaceRepositories(
  workspaceRoot: string,
  signal?: AbortSignal,
): Promise<WorkspaceRepository[]> {
  const enclosing = await enclosingRepository(workspaceRoot, signal);
  if (enclosing !== undefined) return [await describe(workspaceRoot, enclosing)];
  const nested = await nestedRepositories(workspaceRoot);
  return Promise.all(nested.map((root) => describe(workspaceRoot, root)));
}

/**
 * A repository-relative path as the workspace names it, or undefined when it
 * lies outside the workspace (a repository that encloses the workspace has
 * files the workspace cannot see).
 */
export function workspacePathOf(
  repository: WorkspaceRepository,
  repositoryPath: string,
): string | undefined {
  const joined = join(repository.prefix, repositoryPath).replaceAll("\\", "/");
  return joined === ".." || joined.startsWith("../") || isAbsolute(joined) ? undefined : joined;
}

/** The repository whose work tree contains an absolute path, innermost first. */
export async function repositoryContaining(
  repositories: readonly WorkspaceRepository[],
  absolutePath: string,
): Promise<{ repository: WorkspaceRepository; path: string } | undefined> {
  const target = await physicalDeepest(absolutePath);
  let best: { repository: WorkspaceRepository; path: string } | undefined;
  for (const repository of repositories) {
    const inside = relative(await physical(repository.root), target);
    if (inside.startsWith("..") || isAbsolute(inside)) continue;
    if (!best || repository.root.length > best.repository.root.length) {
      best = { repository, path: inside.replaceAll("\\", "/") };
    }
  }
  return best;
}

/** `physical`, for a path whose tail may not exist yet or any more. */
async function physicalDeepest(absolutePath: string): Promise<string> {
  let current = resolve(absolutePath);
  const tail: string[] = [];
  for (;;) {
    try {
      return join(await realpath(current), ...tail);
    } catch {
      const parent = resolve(current, "..");
      if (parent === current) return resolve(absolutePath);
      tail.unshift(relative(parent, current));
      current = parent;
    }
  }
}

/**
 * Whether git ignores a path: build output, caches, anything a `.gitignore`
 * says is not the project's source. False when no repository contains it or
 * git cannot say, so an unanswered question never reads as permission.
 */
export async function isGitIgnored(
  repositories: readonly WorkspaceRepository[],
  absolutePath: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const located = await repositoryContaining(repositories, absolutePath);
  if (!located || located.path === "") return false;
  const output = await runGit(
    located.repository.root,
    ["check-ignore", "--quiet", "--", located.path],
    signal,
  );
  return output.exitCode === 0;
}

/**
 * `isGitIgnored` for one workspace, finding its repositories on the first
 * question and not before: most callers never need to ask.
 */
export function gitIgnoreProbe(
  workspaceRoot: string,
  signal?: AbortSignal,
): (absolutePath: string) => Promise<boolean> {
  let repositories: Promise<WorkspaceRepository[]> | undefined;
  return async (absolutePath) => {
    repositories ??= workspaceRepositories(workspaceRoot, signal);
    return isGitIgnored(await repositories, absolutePath, signal);
  };
}
