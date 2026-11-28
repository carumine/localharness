/**
 * The artifact store: one host-owned folder outside every workspace, holding
 * published pages (HTML), documents (Markdown) and diagrams (SVG) under date
 * directories and one index.json.
 *
 * Every publish is a new file: versions are never overwritten. The identity
 * across versions is `name`, a slug of the workspace file the copy came from,
 * so publishing the same file again records version N+1 of the same name.
 *
 * The boundary is asymmetric on purpose. The tool READS only inside the
 * workspace (resolveRealWithinWorkspace: lexical and physical checks) and
 * WRITES only inside the artifacts directory — and because every destination
 * path is host-computed from a date, a sanitized slug and a content hash,
 * there is no model-controlled path component to inject with. The index is
 * rewritten atomically (temp file + rename) so a reader never sees half an
 * entry; concurrent publishes from two hosts can still lose one entry to the
 * last rename, which is the accepted cost of a lock-free single-user store.
 */

import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { mkdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import {
  ARTIFACT_EXTENSIONS,
  ARTIFACT_MAX_CONTENT_BYTES,
  type ArtifactKind,
} from "@localharness/protocol";
import { ToolArgumentError } from "../common.js";

export const ARTIFACTS_INDEX_FILENAME = "index.json";
export const ARTIFACTS_SERVER_FILENAME = "server.json";

/**
 * Hard ceiling on one published page: a report, not a dataset dump. The same
 * number the wire format enforces, so a page that fits on disk also fits in a
 * push to a hub.
 */
export const MAX_ARTIFACT_BYTES = ARTIFACT_MAX_CONTENT_BYTES;

/** Longest slug kept in a filename; the rest is cut, never the uniqueness. */
const MAX_SLUG_CHARS = 60;
const MAX_TITLE_CHARS = 200;
const MAX_DESCRIPTION_CHARS = 500;

/** One published page, as the index records and every surface reads it. */
export interface ArtifactEntry {
  /** Stable short id (12 hex chars) used by the UIs to open one entry. */
  id: string;
  title: string;
  description?: string;
  /** Path of the page relative to the artifacts directory. */
  file: string;
  /** Absent in entries written before Markdown and SVG: those are HTML. */
  kind?: ArtifactKind;
  /** Identity across versions (slug of the source path); absent in old entries. */
  name?: string;
  /** 1, 2, … per name; absent in old entries (version 1). */
  version?: number;
  /** Workspace-relative path the copy came from, forward slashes. */
  source?: string;
  /** Workspace the page was published from (absolute, real path). */
  workspace: string;
  /** Chat that published it, when the host knew one; session-scoped lists filter on this. */
  sessionId?: string;
  profile?: string;
  publishedAt: string;
  sizeBytes: number;
  sha256: string;
}

export interface ArtifactIndex {
  schemaVersion: 1;
  artifacts: ArtifactEntry[];
}

export interface ArtifactServerRecord {
  pid: number;
  host: string;
  port: number;
  startedAt: string;
}

/** `~/.localharness/artifacts` — the default when a profile names no folder. */
export function defaultArtifactsDirectory(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME?.trim() || homedir();
  return join(home, ".localharness", "artifacts");
}

/**
 * The artifacts directory of one profile: `~` and `~user` resolve against the
 * invoking user's home, everything else must already be absolute (validated in
 * core). The result is absolute and free of `..` segments.
 */
export function artifactsDirectory(
  config: { directory?: string } | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const raw = config?.directory?.trim();
  const candidate = raw === undefined || raw === "" ? defaultArtifactsDirectory(env) : raw;
  const expanded = candidate.startsWith("~")
    ? join(env.HOME?.trim() || homedir(), candidate.slice(1).replace(/^[\\/]/, ""))
    : candidate;
  const absolute = resolve(expanded);
  if (!isAbsolute(absolute)) {
    throw new ToolArgumentError(
      "INVALID_PATH",
      `artifacts directory must be absolute once ~ is expanded: ${candidate}`,
    );
  }
  return absolute;
}

/** The index file inside an artifacts directory. */
export function artifactsIndexPath(directory: string): string {
  return join(directory, ARTIFACTS_INDEX_FILENAME);
}

/** Read the index; a missing or unreadable file is an empty index, not an error. */
export async function readArtifactIndex(directory: string): Promise<ArtifactIndex> {
  try {
    const raw = await readFile(artifactsIndexPath(directory), "utf8");
    const parsed = JSON.parse(raw) as Partial<ArtifactIndex>;
    if (!Array.isArray(parsed.artifacts)) return { schemaVersion: 1, artifacts: [] };
    return {
      schemaVersion: 1,
      artifacts: parsed.artifacts.filter(
        (entry): entry is ArtifactEntry =>
          typeof entry?.id === "string" &&
          typeof entry?.title === "string" &&
          typeof entry?.file === "string" &&
          typeof entry?.publishedAt === "string",
      ),
    };
  } catch {
    return { schemaVersion: 1, artifacts: [] };
  }
}

/** Rewrite the index atomically: readers see the old file or the new one. */
export async function writeArtifactIndex(
  directory: string,
  index: ArtifactIndex,
): Promise<void> {
  await mkdir(directory, { recursive: true });
  const target = artifactsIndexPath(directory);
  const temp = join(directory, `.${ARTIFACTS_INDEX_FILENAME}.${process.pid}-${randomUUID()}.tmp`);
  await writeFile(temp, `${JSON.stringify(index, null, 2)}\n`, "utf8");
  await rename(temp, target);
}

/**
 * Filesystem slug of a title: ASCII-folded, lowercased, `[^a-z0-9]+` → `-`,
 * bounded. Always non-empty — an untitled page publishes as `artifact`.
 */
export function artifactSlug(title: string): string {
  const folded = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  const slug = folded
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SLUG_CHARS)
    .replace(/-+$/g, "");
  return slug === "" ? "artifact" : slug;
}

/** Local calendar date of a timestamp, `YYYY-MM-DD`, the name of the subfolder. */
export function artifactDateFolder(at: Date): string {
  const year = at.getFullYear();
  const month = String(at.getMonth() + 1).padStart(2, "0");
  const day = String(at.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** Trimmed, bounded title; falls back to the source file's basename. */
export function artifactTitle(candidate: string | undefined, fallback: string): string {
  const title = candidate?.trim();
  const base = title === undefined || title === "" ? fallback : title;
  return base.length > MAX_TITLE_CHARS ? base.slice(0, MAX_TITLE_CHARS) : base;
}

/** Trimmed, bounded description; undefined when nothing usable was given. */
export function artifactDescription(
  candidate: unknown,
): string | undefined {
  if (typeof candidate !== "string") return undefined;
  const description = candidate.trim();
  if (description === "") return undefined;
  return description.length > MAX_DESCRIPTION_CHARS
    ? description.slice(0, MAX_DESCRIPTION_CHARS)
    : description;
}

/** First `<title>…</title>` of an HTML document, or undefined. */
export function extractHtmlTitle(html: string): string | undefined {
  const match = /<title[^>]*>([^<]{1,512})<\/title[^>]*>/i.exec(html);
  const title = match?.[1]?.trim();
  return title === undefined || title === "" ? undefined : title;
}

/** A page counts as HTML when its head declares it, however loosely. */
export function looksLikeHtml(headBytes: Uint8Array): boolean {
  const head = Buffer.from(headBytes).toString("latin1").toLowerCase();
  return head.includes("<!doctype html") || head.includes("<html");
}

/** An SVG document: an `<svg` element near the top, after any prolog. */
export function looksLikeSvg(headBytes: Uint8Array): boolean {
  return Buffer.from(headBytes).toString("latin1").toLowerCase().includes("<svg");
}

/** Text, not a binary: no NUL byte in the inspected head. */
export function looksLikeText(headBytes: Uint8Array): boolean {
  return !headBytes.includes(0);
}

/**
 * The kind of a source file, from its extension and its first bytes; an
 * unknown extension is accepted only as HTML, as before Markdown and SVG.
 * Undefined when the content does not match what the extension promises.
 */
export function artifactKindOf(
  sourcePath: string,
  headBytes: Uint8Array,
): ArtifactKind | undefined {
  const extension = extname(sourcePath).toLowerCase();
  if (extension === ".md" || extension === ".markdown") {
    return looksLikeText(headBytes) ? "markdown" : undefined;
  }
  if (extension === ".svg") {
    return looksLikeText(headBytes) && looksLikeSvg(headBytes) ? "svg" : undefined;
  }
  return looksLikeHtml(headBytes) ? "html" : undefined;
}

/**
 * Identity of an artifact across versions: the slug of its workspace path
 * without the extension (`reports/Bench GPU.html` → `reports-bench-gpu`).
 */
export function artifactName(sourceRelative: string): string {
  const withoutExtension = sourceRelative.replace(/\.[^./\\]+$/, "");
  return artifactSlug(withoutExtension.replace(/[\\/]+/g, " "));
}

/** The next version of a name in this workspace: 1 + the highest recorded. */
export function nextArtifactVersion(
  index: ArtifactIndex,
  workspace: string,
  name: string,
): number {
  let highest = 0;
  for (const entry of index.artifacts) {
    if (entry.workspace !== workspace || entry.name !== name) continue;
    highest = Math.max(highest, entry.version ?? 1);
  }
  return highest + 1;
}

/**
 * The destination of one publish: `<dir>/<YYYY-MM-DD>/<slug>-<id12>.<ext>`,
 * where the id digests content, source and time. The path is host-computed
 * from sanitized parts, then checked to stay inside the directory — the
 * second check is redundant by construction and kept as the boundary that
 * must break loudly if the construction ever changes.
 */
export function artifactDestination(
  directory: string,
  dateFolder: string,
  slug: string,
  id: string,
  kind: ArtifactKind = "html",
): string {
  const destination = resolve(directory, dateFolder, `${slug}-${id}${ARTIFACT_EXTENSIONS[kind]}`);
  const rel = relative(resolve(directory), destination);
  if (rel.startsWith("..") || isAbsolute(rel) || rel === "") {
    throw new ToolArgumentError(
      "PATH_OUTSIDE_ARTIFACTS",
      `computed destination escapes the artifacts directory: ${destination}`,
    );
  }
  return destination;
}

/** Short publish id: a digest of what was published, when, and from where. */
export function artifactId(
  content: Uint8Array,
  sourcePath: string,
  publishedAtMs: number,
): string {
  return createHash("sha256")
    .update(`${sourcePath}\u0000${publishedAtMs}\u0000`)
    .update(content)
    .digest("hex")
    .slice(0, 12);
}

/** sha256 of a buffer, hex — the identity the verifier re-checks on disk. */
export function sha256Hex(content: Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

/**
 * True when `candidate` is the index or server bookkeeping file itself: the
 * server may serve the index but the tool never publishes over it.
 */
export function isStoreBookkeepingName(name: string): boolean {
  return name === ARTIFACTS_INDEX_FILENAME || name === ARTIFACTS_SERVER_FILENAME;
}

/**
 * Confine a request path to the artifacts directory, physically: symlinks
 * inside the folder may not point out of it, and the deepest existing
 * ancestor is resolved for the same reason the workspace tools do it.
 * Returns the absolute path the server may read.
 */
export async function resolveWithinArtifacts(
  directory: string,
  urlPath: string,
): Promise<string> {
  if (urlPath.includes("\0")) {
    throw new ToolArgumentError("INVALID_PATH", "path contains a NUL byte");
  }
  const absolute = resolve(directory, `.${urlPath.startsWith("/") ? urlPath : `/${urlPath}`}`);
  const rel = relative(resolve(directory), absolute);
  if (rel.startsWith("..") || isAbsolute(rel) || rel === "") {
    throw new ToolArgumentError(
      "PATH_OUTSIDE_ARTIFACTS",
      `request path escapes the artifacts directory: ${urlPath}`,
    );
  }
  let realRoot: string;
  try {
    realRoot = await realpath(directory);
  } catch {
    throw new ToolArgumentError(
      "ARTIFACTS_UNAVAILABLE",
      `the artifacts directory ${directory} cannot be reached`,
    );
  }
  const real = await realDeepestExisting(absolute);
  const realRel = relative(realRoot, real);
  if (realRel.startsWith("..") || isAbsolute(realRel)) {
    throw new ToolArgumentError(
      "PATH_OUTSIDE_ARTIFACTS",
      `request path resolves outside the artifacts directory: ${urlPath}`,
    );
  }
  return absolute;
}

/** Realpath of the deepest existing ancestor, missing tail joined back. */
async function realDeepestExisting(absolute: string): Promise<string> {
  let current = absolute;
  let tail = "";
  for (;;) {
    try {
      const real = await realpath(current);
      return tail === "" ? real : join(real, tail);
    } catch {
      const parent = dirname(current);
      if (parent === current) return absolute;
      tail = tail === "" ? relative(parent, current) : join(relative(parent, current), tail);
      current = parent;
    }
  }
}

/** Size of a file, or undefined when it is not there. */
export async function fileSizeBytes(absolutePath: string): Promise<number | undefined> {
  try {
    const info = await stat(absolutePath);
    return info.isFile() ? info.size : undefined;
  } catch {
    return undefined;
  }
}
