/**
 * Crash recovery for a multi-file publication.
 *
 * A single destination is already crash-safe: content is staged in a temporary
 * file beside it, synced, and published with an atomic directory-entry switch.
 * The gap this module closes is wider. A patch publishes several destinations,
 * and a process killed between two of those switches leaves part of the set
 * published, part not, and a staging file nobody owns. Rollback covers errors
 * the process catches; it cannot cover the process dying.
 *
 * The protocol is intent-first. Every destination is staged and synced *before*
 * anything is published, and only then is a journal written naming each staged
 * file and the exact bytes it must become. From that moment the set can always
 * be finished: whatever the kill interrupted, either the destination already
 * holds the new content or its staged file is still there to be published. So
 * recovery rolls *forward*, and the answer to "previous or new" is decided by
 * one fact — whether the journal made it to disk. Before it, no destination has
 * been touched; after it, every one of them can be completed.
 *
 * Ownership is explicit rather than inferred from the file name. A sweep for
 * `.localharness-*.tmp` would be a sweep of other processes' work in progress:
 * two agents patching the same workspace is normal. Recovery therefore only
 * ever touches temporaries a journal names, and only adopts a journal whose
 * owning process is gone. And because the journal also records the state each
 * delete or move source had when the intent was written, recovery never
 * removes a source that no longer matches it: if the file was recreated or
 * edited after the crash, that new work wins over the dead process's plan,
 * and the entry is reported unresolved instead of being forced.
 */

import { randomUUID } from "node:crypto";
import {
  link,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  unlink,
} from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { sha256, statKind } from "../../common.js";

/**
 * Version 2 added `sourceState` to delete and move entries so recovery can
 * refuse to remove a source that changed after the crash. Version 1 journals
 * are still read; their sources are preserved rather than removed, because
 * the state needed to tell original content from new work is missing.
 */
const JOURNAL_VERSION = 2;

export type JournalOperation = "add" | "update" | "move" | "delete";

export interface JournalEntry {
  operation: JournalOperation;
  /** Path removed once the destination is published (move and delete only). */
  sourceAbsolute: string;
  destinationAbsolute: string;
  /** Staged temporary holding the new bytes; absent for delete. */
  staged?: string;
  /** Digest of the new content, the proof a destination is already published. */
  sha256?: string;
  /**
   * The state the source had when the journal was written (delete and move
   * only). Recovery removes the source only while it still matches: a file
   * recreated or edited after the crash is someone's new work, not the
   * original, and is left in place with the entry reported unresolved.
   * Absent in version-1 journals, whose sources are therefore never removed.
   */
  sourceState?: { kind: "file"; sha256: string };
}

/**
 * How far the commit got. `staging` means no destination has been touched;
 * `publishing` means the switch-over has begun. The move between the two is a
 * single atomic rename of the journal itself, which is what makes "previous or
 * new" a decidable question rather than an inspection of half-written files.
 */
export type JournalPhase = "staging" | "publishing";

export interface PatchJournal {
  version: number;
  id: string;
  phase: JournalPhase;
  /** Owner process. A live foreign owner means "in flight", not "abandoned". */
  pid: number;
  startedAt: string;
  workspaceRoot: string;
  entries: JournalEntry[];
}

export interface RecoveredJournal {
  id: string;
  startedAt: string;
  /**
   * `discarded` when the crash landed before the point of no return and the
   * workspace was left exactly as it was; `completed` when the publication was
   * finished on the dead process's behalf.
   */
  outcome: "discarded" | "completed";
  /** Destinations this pass had to publish itself. */
  completed: string[];
  /** Destinations already published before the kill. */
  alreadyDone: string[];
  /** Staged temporaries removed because their journal owned them. */
  removedTemporaries: string[];
  /**
   * Destinations that could be neither confirmed nor published: the staged
   * file is gone and the content on disk is not what the patch intended. The
   * journal is kept so a human can look, because deleting it would erase the
   * only record that the set is half published.
   */
  unresolved: string[];
}

/**
 * Journals live beside the other per-user state (`~/.localharness`) rather than
 * inside the workspace: a recovery record is not a project file, and a repo
 * should not gain a dot-directory because a patch was interrupted. One
 * subdirectory per workspace keeps an unrelated project's leftovers out of the
 * way of this one's recovery.
 */
export function journalDirectory(workspaceRoot: string): string {
  return join(
    homedir(),
    ".localharness",
    "patch-journal",
    sha256(journalKey(workspaceRoot)).slice(0, 16),
  );
}

/**
 * The identity of a workspace for journal purposes.
 *
 * Hashing the path exactly as given looked harmless until the packaged
 * extension was measured in a real editor: VS Code hands an extension
 * `c:\dir` — `Uri.fsPath` lowercases the drive letter — while a shell, the CLI
 * and `resolve()` all produce `C:\dir`. Same folder, two buckets: a
 * publication interrupted under one spelling became invisible to a host using
 * the other, and the workspace stayed half published with nobody told. So the
 * key is normalised, and case-folded on Windows only, where the filesystem
 * itself treats those two strings as one path.
 */
function journalKey(workspaceRoot: string): string {
  const resolved = resolve(workspaceRoot);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** Durably record the intent. Nothing may be published before this returns. */
export async function writeJournal(journal: PatchJournal): Promise<string> {
  const directory = journalDirectory(journal.workspaceRoot);
  await mkdir(directory, { recursive: true });
  const path = join(directory, `${journal.id}.json`);
  // Written under a temporary name and renamed in: a journal that is itself
  // half written would be a recovery record nobody can trust.
  const staged = `${path}.writing`;
  const handle = await open(staged, "wx");
  try {
    await handle.writeFile(JSON.stringify(journal, null, 2), "utf8");
    await handle.sync();
  } finally {
    await handle.close().catch(() => undefined);
  }
  await rename(staged, path);
  await syncDirectory(directory);
  return path;
}

/** Erase the intent. Returning from this call is the commit point. */
export async function removeJournal(
  workspaceRoot: string,
  id: string,
): Promise<void> {
  const directory = journalDirectory(workspaceRoot);
  await unlink(join(directory, `${id}.json`)).catch(() => undefined);
  await syncDirectory(directory);
}

/**
 * Finish every publication this workspace left half done.
 *
 * Called at startup, before any tool touches the workspace. Journals owned by
 * a process that is still running belong to that process and are left alone.
 */
export async function recoverJournals(
  workspaceRoot: string,
): Promise<RecoveredJournal[]> {
  const directory = journalDirectory(workspaceRoot);
  let names: string[];
  try {
    names = await readdir(directory);
  } catch {
    return [];
  }

  const recovered: RecoveredJournal[] = [];
  for (const name of names.filter((entry) => entry.endsWith(".json")).sort()) {
    const path = join(directory, name);
    const journal = await readJournal(path);
    // An unreadable journal is not a licence to guess: without the intent
    // there is no way to tell a staged file from an unrelated one.
    if (journal === undefined) continue;
    // A live owner owns its journal — and that includes us. Recovery runs at
    // startup, before any commit of ours can exist, so a journal bearing our
    // pid is one a dead process left behind and the OS has since reissued the
    // number. Adopting it would mean finishing someone else's patch on the
    // strength of a coincidence; worse, if this ever ran mid-session it would
    // pull the staging files out from under a commit still in flight.
    if (isProcessAlive(journal.pid)) continue;
    // A journal that claims another workspace root, or paths outside this
    // one, is not ours to act on: finishing it could mutate another
    // project's files. Leave it untouched for a human to inspect.
    if (!(await journalBelongsToWorkspace(journal, workspaceRoot))) continue;

    const result =
      journal.phase === "staging"
        ? await discardStaging(journal)
        : await rollForward(journal);
    recovered.push(result);
    if (result.unresolved.length === 0) {
      await unlink(path).catch(() => undefined);
      await syncDirectory(directory);
    }
  }
  return recovered;
}

/**
 * Undo a commit that died before the point of no return. No destination was
 * touched, so there is nothing to restore: the only trace is the staging files
 * the journal claimed, and removing exactly those — never a name matched by
 * pattern — is the whole of the cleanup.
 */
async function discardStaging(
  journal: PatchJournal,
): Promise<RecoveredJournal> {
  const result: RecoveredJournal = {
    id: journal.id,
    startedAt: journal.startedAt,
    outcome: "discarded",
    completed: [],
    alreadyDone: [],
    removedTemporaries: [],
    unresolved: [],
  };
  for (const entry of journal.entries) {
    if (entry.staged === undefined) continue;
    if ((await statKind(entry.staged)) !== "file") continue;
    await unlink(entry.staged).catch(() => undefined);
    result.removedTemporaries.push(entry.staged);
  }
  return result;
}

/**
 * Publish whatever the kill left unpublished.
 *
 * Every step is written to be idempotent, because recovery can itself be
 * interrupted: a second pass over the same journal must reach the same place
 * as the first one finishing.
 */
async function rollForward(journal: PatchJournal): Promise<RecoveredJournal> {
  const result: RecoveredJournal = {
    id: journal.id,
    startedAt: journal.startedAt,
    outcome: "completed",
    completed: [],
    alreadyDone: [],
    removedTemporaries: [],
    unresolved: [],
  };

  for (const entry of journal.entries) {
    if (entry.operation === "delete") {
      if ((await statKind(entry.sourceAbsolute)) === "missing") {
        result.alreadyDone.push(entry.sourceAbsolute);
      } else if (await sourceStillExpected(entry)) {
        await unlink(entry.sourceAbsolute);
        result.completed.push(entry.sourceAbsolute);
      } else {
        // The file on disk is no longer the one this patch deleted — it was
        // recreated or edited after the crash. Removing it would destroy new
        // work, so it stays, and the journal stays as the record of why.
        result.unresolved.push(entry.sourceAbsolute);
      }
      continue;
    }

    const published = await hasContent(entry.destinationAbsolute, entry.sha256!);
    if (!published) {
      const stagedHolds =
        entry.staged !== undefined &&
        (await hasContent(entry.staged, entry.sha256!));
      if (!stagedHolds) {
        // Neither the old nor the new bytes are recoverable from here. This is
        // the one outcome the protocol cannot repair, and it is reported
        // instead of being papered over.
        result.unresolved.push(entry.destinationAbsolute);
        continue;
      }
      await mkdir(dirname(entry.destinationAbsolute), { recursive: true });
      if (entry.operation === "update") {
        await rename(entry.staged!, entry.destinationAbsolute);
      } else {
        // add and move keep their no-clobber guarantee even in recovery: a
        // bystander that took the name while we were dead is not overwritten.
        try {
          await link(entry.staged!, entry.destinationAbsolute);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") {
            result.unresolved.push(entry.destinationAbsolute);
            continue;
          }
          throw error;
        }
      }
      result.completed.push(entry.destinationAbsolute);
    } else {
      result.alreadyDone.push(entry.destinationAbsolute);
    }

    // The source of a move outlives the destination when the kill landed
    // between the two steps; removing it is what makes the move a move.
    if (entry.operation === "move") {
      if ((await statKind(entry.sourceAbsolute)) === "file") {
        if (await sourceStillExpected(entry)) {
          await unlink(entry.sourceAbsolute).catch(() => undefined);
        } else {
          // A source that changed after the crash is preserved, even though
          // the destination is published: losing the new bytes would be worse
          // than a move that now reads as a copy.
          result.unresolved.push(entry.sourceAbsolute);
        }
      }
    }

    if (entry.staged !== undefined) {
      if ((await statKind(entry.staged)) === "file") {
        await unlink(entry.staged).catch(() => undefined);
        result.removedTemporaries.push(entry.staged);
      }
    }
  }

  return result;
}

/** A journal that cannot be parsed is treated as absent, never as a sweep. */
async function readJournal(path: string): Promise<PatchJournal | undefined> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as PatchJournal;
    if (
      (parsed.version !== 1 && parsed.version !== JOURNAL_VERSION) ||
      !Array.isArray(parsed.entries)
    ) {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
}

/**
 * Whether the source a delete or move would remove is still the file the
 * journal recorded. Version-1 entries carry no recorded state, and an absent
 * record is not a licence to delete: the answer is false, so the source is
 * preserved and the entry lands in `unresolved`.
 */
async function sourceStillExpected(entry: JournalEntry): Promise<boolean> {
  if (entry.sourceState === undefined) return false;
  if ((await statKind(entry.sourceAbsolute)) !== "file") return false;
  return hasContent(entry.sourceAbsolute, entry.sourceState.sha256);
}

/**
 * The canonical form of an existing directory: links resolved, path
 * normalized. Undefined when the directory does not exist or cannot be
 * read — a root that cannot be canonicalized cannot confine anything.
 */
async function canonicalDirectory(dir: string): Promise<string | undefined> {
  try {
    return resolve(await realpath(dir));
  } catch {
    return undefined;
  }
}

/**
 * Whether a path really sits inside `realRoot` once links are resolved.
 * The deepest existing ancestor is canonicalized and the not-yet-existing
 * tail re-attached to it: lexical containment alone proves nothing about a
 * symlink or junction planted inside the workspace that resolves outside.
 */
async function resolvesWithin(realRoot: string, candidate: string): Promise<boolean> {
  let probe = resolve(candidate);
  let tail = "";
  for (;;) {
    const real = await canonicalDirectory(probe);
    if (real !== undefined) {
      const full = tail === "" ? real : join(real, tail);
      return isWithin(realRoot, full);
    }
    const parent = dirname(probe);
    if (parent === probe) return false;
    tail = tail === "" ? basename(probe) : join(basename(probe), tail);
    probe = parent;
  }
}

/**
 * Every path a journal can touch must sit inside the workspace recovering
 * it, and the root it claims must be exactly that workspace after
 * canonicalization — not a parent, not a nested directory, not a
 * link-resolved neighbour. Both roots and every entry path are resolved
 * through the filesystem before being trusted, so case, separators, path
 * aliases and links cannot smuggle a path past the check. One escaped path
 * refuses the whole journal: a partial trust check is no check, and no
 * recovery runs on a journal that is not entirely trustworthy.
 */
async function journalBelongsToWorkspace(
  journal: PatchJournal,
  workspaceRoot: string,
): Promise<boolean> {
  if (typeof journal.workspaceRoot !== "string") return false;
  const realRoot = await canonicalDirectory(workspaceRoot);
  const declaredRoot = await canonicalDirectory(journal.workspaceRoot);
  if (realRoot === undefined || declaredRoot === undefined) return false;
  if (declaredRoot !== realRoot) return false;
  for (const entry of journal.entries ?? []) {
    for (const candidate of [
      entry.sourceAbsolute,
      entry.destinationAbsolute,
      entry.staged,
    ]) {
      if (candidate === undefined) continue;
      if (typeof candidate !== "string" || !isAbsolute(candidate)) return false;
      // Only the canonical check, deliberately. A lexical one used to run
      // first and refused a journal whose paths merely SPELL the workspace
      // differently from its realpath — a junction, a redirected TEMP, an 8.3
      // short name — which is the workspace of a real user, not an attack.
      // The check below is strictly stronger anyway: it resolves links before
      // deciding, so nothing escapes by being spelled cleverly.
      if (!(await resolvesWithin(realRoot, candidate))) return false;
    }
  }
  return true;
}

/** Whether `target` is `root` itself or somewhere underneath it. */
function isWithin(root: string, target: string): boolean {
  const rel = relative(root, target);
  if (rel === "") return true;
  // A relative() answer that is itself absolute means the two paths live on
  // different drives (Windows) or roots: never inside.
  if (isAbsolute(rel)) return false;
  return !rel.split(/[\\/]/).includes("..");
}

async function hasContent(path: string, expected: string): Promise<boolean> {
  try {
    return sha256(await readFile(path)) === expected;
  } catch {
    return false;
  }
}

/**
 * Whether a pid still names a running process. `signal 0` performs the
 * permission and existence check without delivering anything, on Windows too.
 * EPERM means the process exists and belongs to someone else, which for this
 * question is the same as alive.
 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function newJournalId(): string {
  return randomUUID();
}

/**
 * Make a directory entry durable. A rename is atomic but not automatically
 * persistent: without this the entry can still be lost to a power cut. Windows
 * cannot open a directory as a file, so there the call is a no-op and the
 * guarantee falls back to the filesystem's own ordering.
 */
async function syncDirectory(directory: string): Promise<void> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(directory, "r");
    await handle.sync();
  } catch {
    // best effort
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** Test seam: the points at which a commit is killed to prove it recovers. */
export type FaultPoint =
  | "after-journal"
  | "after-stage"
  | "after-promotion"
  | "before-publish"
  | "after-publish"
  | "before-source-unlink";

export type FaultInjector = (
  point: FaultPoint,
  index: number,
) => void | Promise<void>;

export { JOURNAL_VERSION };
