/**
 * What the privacy scanner must recognise as belonging to this workspace.
 *
 * Two lists, read from the tree and from git, never from file contents beyond
 * a few manifests:
 *
 * - identifiers: the names of files and folders (a Java class is its file
 *   name), reported by the scanner only when distinctive;
 * - identity terms: the organisation of the reverse-domain packages
 *   (`com/<org>/...`), the `groupId`/`artifactId` of the root `pom.xml`, the
 *   name of `package.json`, the workspace folder, the owner and name of the
 *   git remotes, and the names and addresses of the authors. These are
 *   reported wherever they stand.
 *
 * The walk is bounded (entries and depth) and skips build output and
 * dependencies: a name inside `node_modules` is someone else's public name.
 */

import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { identifierParts, isCommonWord, type PrivacyVocabulary } from "@localharness/core";
import { runGit } from "../git/runGit.js";

const SKIP = new Set([
  ".git", "node_modules", "target", "dist", "build", "out", ".gradle", ".idea", ".vscode", ".venv", "venv",
  "__pycache__", "coverage", ".next", ".nuxt", ".angular", ".cache", "vendor", "bin", "obj", ".mvn", ".terraform",
  ".localharness", "tmp", "temp", "logs",
]);
const MAX_ENTRIES = 20_000;
const MAX_DEPTH = 14;
const REVERSE_DOMAIN_ROOTS = new Set(["com", "org", "net", "it", "eu", "io", "de", "fr", "es", "ch", "uk", "nl", "be", "at", "co", "dev", "app"]);
const SOURCE_ROOTS = new Set(["java", "kotlin", "scala", "groovy"]);

export interface WorkspaceVocabulary {
  identifiers: string[];
  terms: string[];
}

/** The name without every extension: `OrderService.spec.ts` -> `OrderService`. */
function stem(name: string): string {
  const dot = name.indexOf(".", 1);
  return dot > 0 ? name.slice(0, dot) : name;
}

function identityWords(value: string, into: Set<string>): void {
  for (const part of identifierParts(value)) {
    if (part.length >= 3 && !isCommonWord(part)) into.add(part.toLowerCase());
  }
}

async function readSmall(path: string): Promise<string | undefined> {
  try {
    const text = await readFile(path, "utf8");
    return text.length > 200_000 ? text.slice(0, 200_000) : text;
  } catch {
    return undefined;
  }
}

async function walk(root: string, identifiers: Set<string>, terms: Set<string>): Promise<void> {
  let entries = 0;
  const queue: Array<{ dir: string; depth: number; segments: string[] }> = [{ dir: root, depth: 0, segments: [] }];
  while (queue.length > 0 && entries < MAX_ENTRIES) {
    const { dir, depth, segments } = queue.shift()!;
    let listing: import("node:fs").Dirent[];
    try {
      listing = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of listing) {
      if (++entries > MAX_ENTRIES) break;
      const name = entry.name;
      if (entry.isDirectory()) {
        if (SKIP.has(name)) continue;
        identifiers.add(name);
        // src/main/java/com/<org>/...: the organisation of a reverse-domain package.
        const sourceAt = segments.findIndex((segment) => SOURCE_ROOTS.has(segment));
        if (sourceAt >= 0 && segments.length === sourceAt + 2 && REVERSE_DOMAIN_ROOTS.has(segments[sourceAt + 1]!)) {
          identityWords(name, terms);
        }
        if (depth < MAX_DEPTH) queue.push({ dir: join(dir, name), depth: depth + 1, segments: [...segments, name] });
      } else if (entry.isFile()) {
        const base = stem(name);
        if (base !== "") identifiers.add(base);
      }
    }
  }
}

async function manifests(root: string, terms: Set<string>, identifiers: Set<string>): Promise<void> {
  const pkg = await readSmall(join(root, "package.json"));
  if (pkg !== undefined) {
    try {
      const parsed = JSON.parse(pkg) as { name?: unknown; author?: unknown };
      if (typeof parsed.name === "string") {
        identityWords(parsed.name, terms);
        identifiers.add(parsed.name.replace(/^@[^/]+\//u, ""));
      }
      if (typeof parsed.author === "string") identityWords(parsed.author.replace(/<[^>]*>/gu, ""), terms);
    } catch {
      // Not JSON: nothing to learn.
    }
  }
  const pom = await readSmall(join(root, "pom.xml"));
  if (pom !== undefined) {
    // The project's own coordinates: the first ones outside <parent>.
    const own = pom.replace(/<parent>[\s\S]*?<\/parent>/u, "");
    for (const tag of ["groupId", "artifactId"]) {
      const value = new RegExp(`<${tag}>\\s*([^<\\s]+)\\s*</${tag}>`, "u").exec(own)?.[1];
      if (value === undefined) continue;
      if (tag === "groupId") {
        // com.<org>.<module>: the organisation is identity, the rest are names of modules.
        const parts = value.split(".");
        const rest = REVERSE_DOMAIN_ROOTS.has(parts[0]!) ? parts.slice(1) : parts;
        if (rest[0] !== undefined) identityWords(rest[0], terms);
        for (const part of rest.slice(1)) identifiers.add(part);
      } else {
        identifiers.add(value);
        identityWords(value, terms);
      }
    }
  }
  const gradle = (await readSmall(join(root, "settings.gradle"))) ?? (await readSmall(join(root, "settings.gradle.kts")));
  const rootProject = gradle && /rootProject\.name\s*=\s*["']([^"']+)["']/u.exec(gradle)?.[1];
  if (rootProject) identityWords(rootProject, terms);
  const goMod = await readSmall(join(root, "go.mod"));
  const module = goMod && /^module\s+(\S+)/mu.exec(goMod)?.[1];
  if (module) for (const segment of module.split("/").slice(1)) identityWords(segment, terms);
}

async function gitIdentity(root: string, terms: Set<string>, signal?: AbortSignal): Promise<void> {
  const git = async (args: string[]) => {
    const result = await runGit(root, args, signal).catch(() => undefined);
    return result?.exitCode === 0 ? result.stdout : "";
  };
  for (const line of (await git(["config", "--get-regexp", "^remote\\..*\\.url$"])).split("\n")) {
    const url = line.split(/\s+/u)[1];
    if (!url) continue;
    // https://host/owner/repo.git, git@host:owner/repo.git, ssh://git@host/owner/repo
    const path = url.replace(/^[a-z+]+:\/\/[^/]+\//iu, "").replace(/^[^@]+@[^:]+:/u, "").replace(/\.git$/u, "");
    const host = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)/iu.exec(url)?.[1];
    if (host && !/^(?:github\.com|gitlab\.com|bitbucket\.org)$/iu.test(host)) terms.add(host.toLowerCase());
    for (const segment of path.split("/")) identityWords(segment, terms);
  }
  for (const key of ["user.name", "user.email"]) {
    const value = (await git(["config", "--get", key])).trim();
    if (value === "") continue;
    if (key === "user.email") terms.add(value.toLowerCase());
    identityWords(value.replace(/@.*/u, ""), terms);
  }
  const authors = await git(["log", "-n", "200", "--format=%an%x00%ae"]);
  for (const line of authors.split("\n")) {
    const [name, email] = line.split("\0");
    if (name) identityWords(name, terms);
    if (email && !/noreply/iu.test(email)) terms.add(email.toLowerCase());
  }
}

/** Read the vocabulary of a workspace; failures leave a list shorter, never throw. */
export async function workspaceVocabulary(root: string, signal?: AbortSignal): Promise<WorkspaceVocabulary> {
  const identifiers = new Set<string>();
  const terms = new Set<string>();
  identityWords(basename(root), terms);
  identifiers.add(basename(root));
  await walk(root, identifiers, terms);
  await manifests(root, terms, identifiers);
  await gitIdentity(root, terms, signal);
  return { identifiers: [...identifiers], terms: [...terms] };
}

/** The scanner's vocabulary: the workspace's plus the profile's terms. */
export function consultVocabulary(
  workspace: WorkspaceVocabulary,
  privacy: { blockedTerms: readonly string[]; allowedTerms: readonly string[] },
): PrivacyVocabulary {
  return {
    identifiers: workspace.identifiers,
    terms: [...new Set([...privacy.blockedTerms, ...workspace.terms])],
    allowed: privacy.allowedTerms,
  };
}
