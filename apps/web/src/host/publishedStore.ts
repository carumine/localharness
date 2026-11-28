/**
 * The hub's half of an artifact: the folder another machine's pages land in,
 * and the rules that decide whether a page is written at all.
 *
 * This is a COPY with a publisher that is not here. Everything the store knows
 * about a page came over the network in one JSON body, so the store trusts
 * none of it as a fact about this filesystem:
 *
 *   - the bytes are hashed and the hash is compared with the one the push
 *     declares, BEFORE anything is written: an entry whose sha256 does not
 *     match its content would lie in every listing forever;
 *   - the path is accepted only in the one shape the tool writes
 *     (`<date>/<slug>-<id12>.<ext>`, checked by the protocol parser) and the
 *     id inside that path must be the id the push declares — otherwise a
 *     sender could name another artifact's file and replace its bytes while
 *     the index kept the old hash;
 *   - the write is confined with `resolveWithinArtifacts`, the same lexical
 *     and physical check the local artifacts server runs, so a symlink inside
 *     the folder cannot point outside it;
 *   - retention runs on `receivedAt`, this machine's clock: a publisher that
 *     dated its page 2030 would otherwise keep it here forever.
 *
 * The folder is deliberately NOT `~/.localharness/artifacts`. That one belongs
 * to the host that publishes, and this container's chat publishes into it too:
 * the index is rewritten without a lock («last rename wins»), so two writers
 * on one index lose entries. The hub keeps `~/.localharness/published`, its
 * own index, and its own retention.
 *
 * One process owns the folder at a time, but pushes interleave on every await.
 * Every read-modify-write of the index therefore runs through one queue, so
 * two publishes in the same tick cannot each read the old index and drop one.
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { type ArtifactPush, type ArtifactKind, isArtifactFile, type PublishedArtifact } from "@localharness/protocol";
import { resolveWithinArtifacts } from "@localharness/tools-node";

/** Index file inside the hub folder, same name and shape as the local store's. */
export const PUBLISHED_INDEX_FILENAME = "index.json";

/**
 * How long a copy stays. The original lives in the publisher's workspace
 * forever, so what leaves the hub is a convenience copy, not a loss.
 */
export const PUBLISHED_RETENTION_DAYS_DEFAULT = 90;

/** Ceiling of the whole folder: a hub that grows without a limit is a disk full. */
export const PUBLISHED_MAX_BYTES_DEFAULT = 1024 * 1024 * 1024;

/** `<date>/<slug>-<12 hex>.<ext>` — the id is the last 12 hex before the extension. */
const FILE_ID_PATTERN = /-([0-9a-f]{12})\.[a-z]+$/u;

/** One page in the hub's index: what the push carried, plus what this machine adds. */
export type PublishedEntry = Omit<PublishedArtifact, "url"> & {
  /**
   * Hash of the bytes as they were verified on arrival. `PublishedArtifact`
   * carries no hash — the transcript never needed one — so the hub records the
   * one it checked, and a reader can prove a served file is that page.
   */
  sha256: string;
  /** Label of the machine that published it, for the listing. */
  origin?: string;
  /** This machine's clock, and the timestamp retention works from. */
  receivedAt: string;
};

export interface PublishedIndex {
  schemaVersion: 1;
  artifacts: PublishedEntry[];
}

/** Why the hub refused a push that was well-formed enough to reach the store. */
export type PublishedIngestCode =
  /** The bytes do not hash to the declared sha256. */
  | "PUSH_HASH"
  /** The declared size and the bytes received disagree. */
  | "PUSH_SIZE"
  /** The path does not carry the id the push declares. */
  | "PUSH_PATH"
  /** That id is already here with different content. */
  | "CONFLICT"
  /** The folder is full and pruning did not free enough. */
  | "QUOTA"
  /** The disk refused the write or the index. */
  | "WRITE_FAILED";

export type PublishedIngestResult =
  | { ok: true; duplicate: false; entry: PublishedEntry }
  | { ok: true; duplicate: true; entry: PublishedEntry }
  | { ok: false; code: PublishedIngestCode; message: string };

export interface PublishedRetentionReport {
  /** Entries dropped, newest last. */
  removed: PublishedEntry[];
  freedBytes: number;
}

export interface PublishedStoreOptions {
  /** Absolute folder of this hub, e.g. `~/.localharness/published`. */
  directory: string;
  retentionDays?: number;
  maxBytes?: number;
  /** Seam for tests; the real clock by default. */
  now?: () => Date;
}

/** `~/.localharness/published` — the default folder of a hub. */
export function defaultPublishedDirectory(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME?.trim() || homedir();
  return join(home, ".localharness", "published");
}

function sha256Hex(content: Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

/** The 12 hex characters the store's file naming puts before the extension. */
export function artifactFileId(file: string): string | undefined {
  return FILE_ID_PATTERN.exec(file)?.[1];
}

function totalBytes(entries: readonly PublishedEntry[]): number {
  return entries.reduce((sum, entry) => sum + entry.sizeBytes, 0);
}

/** Newest first: the order the listing and the quota walk both want. */
function byReceivedAtDesc(a: PublishedEntry, b: PublishedEntry): number {
  const byTime = b.receivedAt.localeCompare(a.receivedAt);
  return byTime !== 0 ? byTime : b.id.localeCompare(a.id);
}

async function fileSizeBytes(absolutePath: string): Promise<number | undefined> {
  try {
    const info = await stat(absolutePath);
    return info.isFile() ? info.size : undefined;
  } catch {
    return undefined;
  }
}

export class PublishedStore {
  readonly directory: string;
  private readonly retentionDays: number;
  private readonly maxBytes: number;
  private readonly now: () => Date;
  /** One link per running read-modify-write; see the header of this module. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: PublishedStoreOptions) {
    this.directory = options.directory;
    this.retentionDays = options.retentionDays ?? PUBLISHED_RETENTION_DAYS_DEFAULT;
    this.maxBytes = options.maxBytes ?? PUBLISHED_MAX_BYTES_DEFAULT;
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Take one push that the protocol parser already accepted.
   *
   * Order matters: verify, then look for the id, then measure the quota, then
   * write. Nothing is written before the bytes are known to be the bytes the
   * push promised, so a refused push leaves the folder exactly as it was.
   */
  accept(push: ArtifactPush): Promise<PublishedIngestResult> {
    return this.serialize(() => this.acceptExclusive(push));
  }

  /** Drop what aged out and what does not fit; safe to call at any time. */
  prune(): Promise<PublishedRetentionReport> {
    return this.serialize(() => this.pruneExclusive());
  }

  /** The index as it stands, newest first. */
  async list(): Promise<PublishedEntry[]> {
    return [...(await this.readIndex()).artifacts].sort(byReceivedAtDesc);
  }

  /**
   * The newest version of one name, for the stable `/a/latest/<name>` link.
   * Version wins over the clock: a republish that arrives out of order is
   * still the version the publisher numbered last.
   */
  async newestByName(name: string): Promise<PublishedEntry | undefined> {
    const entries = (await this.readIndex()).artifacts.filter((entry) => entry.name === name);
    return entries.sort(
      (a, b) => b.version - a.version || b.publishedAt.localeCompare(a.publishedAt),
    )[0];
  }

  /**
   * Absolute path of a request under this folder, confined.
   * Throws the store's own error shape callers turn into a 404.
   */
  async resolveForServing(urlPath: string): Promise<string> {
    return resolveWithinArtifacts(this.directory, urlPath);
  }

  /** The index entry of one served file, when the index still knows it. */
  async entryForFile(file: string): Promise<PublishedEntry | undefined> {
    return (await this.readIndex()).artifacts.find((entry) => entry.file === file);
  }

  private async acceptExclusive(push: ArtifactPush): Promise<PublishedIngestResult> {
    const { artifact, sha256 } = push;

    // The path names WHICH version this is; it must not name someone else's.
    const fileId = artifactFileId(artifact.file);
    if (fileId !== artifact.id) {
      return {
        ok: false,
        code: "PUSH_PATH",
        message: `artifact.file carries id ${fileId ?? "none"}, the push declares ${artifact.id}`,
      };
    }

    const content = Buffer.from(push.contentBase64, "base64");
    if (content.length !== artifact.sizeBytes) {
      return {
        ok: false,
        code: "PUSH_SIZE",
        message: `artifact.sizeBytes says ${artifact.sizeBytes}, the content holds ${content.length}`,
      };
    }
    if (sha256Hex(content) !== sha256) {
      return {
        ok: false,
        code: "PUSH_HASH",
        message: "the content does not hash to the sha256 the push declares",
      };
    }

    await this.ensureDirectory();
    const index = await this.readIndex();
    const existing = index.artifacts.find((entry) => entry.id === artifact.id);
    if (existing !== undefined && (existing.sha256 !== sha256 || existing.file !== artifact.file)) {
      return {
        ok: false,
        code: "CONFLICT",
        message: `id ${artifact.id} is already published here as different content`,
      };
    }

    // What the folder would hold with this page in it. An id already here is
    // replaced, not added, so its bytes are not counted twice.
    const othersBytes = (entries: readonly PublishedEntry[]): number =>
      totalBytes(entries.filter((item) => item.id !== artifact.id));
    if (othersBytes(index.artifacts) + artifact.sizeBytes > this.maxBytes) {
      await this.pruneExclusive(artifact.sizeBytes, artifact.id);
      const afterPrune = await this.readIndex();
      const others = othersBytes(afterPrune.artifacts);
      if (others + artifact.sizeBytes > this.maxBytes) {
        return {
          ok: false,
          code: "QUOTA",
          message:
            `the hub holds ${others} bytes and this page needs ${artifact.sizeBytes}, ` +
            `over its ${this.maxBytes} byte limit`,
        };
      }
      index.artifacts = afterPrune.artifacts;
    }

    // Whether the bytes are already there, which decides if a write is needed.
    // Looked up after the prune, which may just have evicted this very file.
    // A retry whose file went missing is written again: a listing that points
    // at an absent page is worse than a second write of the same bytes.
    const alreadyOnDisk =
      existing !== undefined &&
      (await fileSizeBytes(join(this.directory, existing.file))) !== undefined;

    // A repeated id keeps the entry it already has: a retry does not restart
    // the retention clock, and a second machine holding the push token cannot
    // rename who published it.
    const entry: PublishedEntry = existing ?? {
      id: artifact.id,
      name: artifact.name,
      title: artifact.title,
      kind: artifact.kind,
      version: artifact.version,
      file: artifact.file,
      publishedAt: artifact.publishedAt,
      sizeBytes: artifact.sizeBytes,
      sha256,
      ...(artifact.description === undefined ? {} : { description: artifact.description }),
      ...(push.origin === undefined ? {} : { origin: push.origin }),
      receivedAt: this.now().toISOString(),
    };

    if (!alreadyOnDisk) {
      try {
        await this.writeArtifactFile(entry.file, content);
      } catch (error) {
        return {
          ok: false,
          code: "WRITE_FAILED",
          message: `the page could not be written: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }

    try {
      if (existing === undefined || index.artifacts.find((item) => item.id === entry.id) !== entry) {
        await this.writeIndex({
          schemaVersion: 1,
          artifacts: [...index.artifacts.filter((item) => item.id !== entry.id), entry],
        });
      }
    } catch (error) {
      // The page is on disk and the index does not know it: it is unreachable
      // rather than wrong, and the next push of the same id writes it in.
      return {
        ok: false,
        code: "WRITE_FAILED",
        message: `the index could not be rewritten: ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    // Retention after a store, so the folder never grows past its ceiling
    // between publishes. A failure here must not undo a stored page.
    await this.pruneExclusive().catch(() => undefined);

    // `duplicate` answers "was this id already here", which is what the
    // publisher repeats to the user; whether bytes were re-written is a detail
    // of this folder, not of the answer.
    return { ok: true, duplicate: existing !== undefined, entry };
  }

  /**
   * Drop what aged out, then what does not fit — with room for one more page
   * when `extraBytes` says a publish is waiting on it.
   *
   * Evicting to admit a new page is deliberate: the newest page is the one
   * someone just asked for, the original of everything here stays in the
   * publisher's workspace, and a hub that only refuses eventually stops
   * working until an operator clears it.
   */
  private async pruneExclusive(extraBytes = 0, exceptId?: string): Promise<PublishedRetentionReport> {
    const index = await this.readIndex();
    const cutoff = new Date(this.now().getTime() - this.retentionDays * 24 * 60 * 60 * 1000)
      .toISOString();
    const kept: PublishedEntry[] = [];
    const removed: PublishedEntry[] = [];
    for (const entry of index.artifacts) {
      if (entry.receivedAt < cutoff) removed.push(entry);
      else kept.push(entry);
    }

    // Oldest first until the folder fits again: the newest page is the one
    // someone is most likely opening right now.
    // `exceptId` is the page about to replace its own entry: its stored bytes
    // are not counted on top of the bytes that are waiting.
    const newestFirst = [...kept].sort(byReceivedAtDesc);
    let held = totalBytes(kept.filter((entry) => entry.id !== exceptId)) + extraBytes;
    while (held > this.maxBytes && newestFirst.length > 0) {
      const oldest = newestFirst.pop()!;
      kept.splice(kept.indexOf(oldest), 1);
      removed.push(oldest);
      held -= oldest.sizeBytes;
    }

    if (removed.length === 0) return { removed, freedBytes: 0 };

    for (const entry of removed) {
      await unlink(join(this.directory, entry.file)).catch(() => undefined);
    }
    await this.writeIndex({ schemaVersion: 1, artifacts: kept });
    return { removed, freedBytes: removed.reduce((sum, entry) => sum + entry.sizeBytes, 0) };
  }

  /** Write the page at its confined path: temp file in the folder, then rename. */
  private async writeArtifactFile(file: string, content: Buffer): Promise<void> {
    const target = await this.resolveForServing(`/${file}`);
    await this.ensureDirectory();
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    const temp = join(dirname(target), `.${basenameForTemp(file)}.${process.pid}-${randomUUID()}.tmp`);
    await writeThenRename(temp, target, content);
  }

  /** Pages of other machines are not for other users of this one: owner-only. */
  private async ensureDirectory(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
  }

  /** A missing or unreadable index is an empty hub, not an error. */
  async readIndex(): Promise<PublishedIndex> {
    try {
      const parsed = JSON.parse(
        await readFile(join(this.directory, PUBLISHED_INDEX_FILENAME), "utf8"),
      ) as Partial<PublishedIndex>;
      if (!Array.isArray(parsed.artifacts)) return { schemaVersion: 1, artifacts: [] };
      return {
        schemaVersion: 1,
        artifacts: parsed.artifacts.filter(isPublishedEntry),
      };
    } catch {
      return { schemaVersion: 1, artifacts: [] };
    }
  }

  /** Rewrite the index atomically: a reader sees the old file or the new one. */
  async writeIndex(index: PublishedIndex): Promise<void> {
    await this.ensureDirectory();
    const target = join(this.directory, PUBLISHED_INDEX_FILENAME);
    const temp = join(this.directory, `.${PUBLISHED_INDEX_FILENAME}.${process.pid}-${randomUUID()}.tmp`);
    await writeThenRename(temp, target, `${JSON.stringify(index, null, 2)}\n`);
  }

  /** Run one task after every task queued before it, whatever they did. */
  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

/**
 * Keep only entries this store could have written.
 *
 * An index file is on disk and could have been edited by hand or left by an
 * older build; a half-entry served as a page would point the listing at a file
 * whose hash nobody knows.
 */
function isPublishedEntry(value: unknown): value is PublishedEntry {
  const entry = value as Partial<PublishedEntry> | null;
  return (
    entry !== null &&
    typeof entry === "object" &&
    typeof entry.id === "string" &&
    typeof entry.name === "string" &&
    typeof entry.title === "string" &&
    typeof entry.file === "string" &&
    isArtifactFile(entry.file) &&
    typeof entry.publishedAt === "string" &&
    typeof entry.receivedAt === "string" &&
    typeof entry.sha256 === "string" &&
    typeof entry.sizeBytes === "number" &&
    typeof entry.version === "number" &&
    (entry.kind === "html" || entry.kind === "markdown" || entry.kind === "svg")
  );
}

/**
 * Write to a temp file beside the target, then rename over it. A write or a
 * rename that fails leaves no temp file behind: it would count for nothing
 * and be served by nobody, but it would sit in the folder until someone asked
 * why.
 */
async function writeThenRename(temp: string, target: string, content: Buffer | string): Promise<void> {
  try {
    await writeFile(temp, content);
    await rename(temp, target);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

function basenameForTemp(file: string): string {
  const slash = file.lastIndexOf("/");
  return slash === -1 ? file : file.slice(slash + 1);
}

/** Kind of a stored page by extension, for a server that serves by path alone. */
export function publishedKindOf(file: string): ArtifactKind | undefined {
  if (file.endsWith(".html")) return "html";
  if (file.endsWith(".svg")) return "svg";
  if (file.endsWith(".md")) return "markdown";
  return undefined;
}
