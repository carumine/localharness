/**
 * Writing the plan out, undoing it if a write fails partway, and describing
 * what the transaction did. Nothing here decides anything: by this point the
 * plan is complete and every precondition has already been checked.
 */

import { randomUUID } from "node:crypto";
import {
  link,
  mkdir,
  open,
  readFile,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { PathChange } from "@localharness/protocol";
import { sha256, statKind } from "../../common.js";
import {
  type FaultInjector,
  type JournalEntry,
  JOURNAL_VERSION,
  newJournalId,
  type PatchJournal,
  removeJournal,
  writeJournal,
} from "./journal.js";
import type { ExpectedState, PlannedMutation, StateSnapshots } from "./plan.js";

/**
 * Publish a whole patch as one recoverable unit.
 *
 * The journal is written *before* the first temporary file, not after. That
 * ordering is the whole design: a name that exists on disk without a record
 * claiming it is garbage nobody may safely delete, because the same name in
 * another process is work in progress. So the intent is declared first — these
 * temporaries are mine, and these are the bytes they must become — and only
 * then is anything written.
 *
 * The journal then carries which phase it reached, and that single word is
 * what decides the outcome of a crash:
 *
 * - killed while `staging`: nothing has been published, so recovery deletes
 *   the temporaries the journal names and the workspace is exactly as it was;
 * - killed while `publishing`: every destination is either already switched or
 *   has its synced temporary waiting, so recovery finishes the set.
 *
 * Entirely the previous state or entirely the new one, and in both cases no
 * temporary survives that nobody owns.
 */
export async function commitMutations(
  workspaceRoot: string,
  mutations: readonly PlannedMutation[],
  injectFault?: FaultInjector,
): Promise<void> {
  const staged = mutations.map((mutation) =>
    mutation.operation.type === "delete"
      ? undefined
      : stagedPathFor(mutation.destinationAbsolute),
  );
  const entries: JournalEntry[] = [];
  for (let index = 0; index < mutations.length; index += 1) {
    entries.push(await journalEntry(mutations[index]!, staged[index]));
  }
  const journal: PatchJournal = {
    version: JOURNAL_VERSION,
    id: newJournalId(),
    phase: "staging",
    pid: process.pid,
    startedAt: new Date().toISOString(),
    workspaceRoot,
    entries,
  };
  await writeJournal(journal);
  await injectFault?.("after-journal", -1);

  try {
    for (let index = 0; index < mutations.length; index += 1) {
      await stageMutation(mutations[index]!, staged[index]);
      await injectFault?.("after-stage", index);
    }
  } catch (error) {
    await discardStaged(staged);
    await removeJournal(workspaceRoot, journal.id);
    throw error;
  }

  // The point of no return, and it is a single atomic rename: before it a
  // recovery discards, after it a recovery completes.
  await writeJournal({ ...journal, phase: "publishing" });
  await injectFault?.("after-promotion", -1);

  try {
    for (let index = 0; index < mutations.length; index += 1) {
      await injectFault?.("before-publish", index);
      await publishMutation(mutations[index]!, staged[index], injectFault, index);
      await injectFault?.("after-publish", index);
    }
  } finally {
    // A journal survives only a dead process. When an error is caught here the
    // caller rolls back, and leaving the record behind would make the next
    // startup re-apply a patch that was deliberately undone.
    await removeJournal(workspaceRoot, journal.id);
    await discardStaged(staged);
  }
}

/**
 * The journal entry for one mutation. Delete and move additionally record the
 * state the source has right now, so a later recovery can tell the original
 * file from new work someone wrote after a crash — and never removes the
 * latter.
 */
async function journalEntry(
  mutation: PlannedMutation,
  staged: string | undefined,
): Promise<JournalEntry> {
  const operation =
    mutation.operation.type === "delete"
      ? "delete"
      : mutation.operation.type === "add"
        ? "add"
        : mutation.sourcePath === mutation.destinationPath
          ? "update"
          : "move";
  const needsSourceState = operation === "delete" || operation === "move";
  return {
    operation,
    sourceAbsolute: mutation.sourceAbsolute,
    destinationAbsolute: mutation.destinationAbsolute,
    staged,
    sha256:
      mutation.newContent === undefined
        ? undefined
        : sha256(Buffer.from(mutation.newContent, "utf8")),
    sourceState: needsSourceState
      ? {
          kind: "file",
          sha256: sha256(await readFile(mutation.sourceAbsolute)),
        }
      : undefined,
  };
}

async function stageMutation(
  mutation: PlannedMutation,
  staged: string | undefined,
): Promise<void> {
  if (staged === undefined) return;
  await mkdir(dirname(mutation.destinationAbsolute), { recursive: true });
  const sourceMode =
    mutation.operation.type === "update"
      ? (await stat(mutation.sourceAbsolute)).mode & 0o777
      : undefined;
  await stageContent(staged, mutation.newContent!, sourceMode);
}

async function discardStaged(
  staged: readonly (string | undefined)[],
): Promise<void> {
  for (const path of staged) {
    if (path !== undefined) await unlink(path).catch(() => undefined);
  }
}

/** Switch one already-staged destination into place. */
async function publishMutation(
  mutation: PlannedMutation,
  staged: string | undefined,
  injectFault?: FaultInjector,
  index = -1,
): Promise<void> {
  const { operation, sourceAbsolute, destinationAbsolute } = mutation;
  if (operation.type === "delete") {
    await unlink(sourceAbsolute);
    return;
  }

  let published = false;
  try {
    // Replacing an existing file is an atomic directory-entry switch: a crash
    // exposes either the old complete file or the new complete file, never a
    // partially written destination.
    if (operation.type === "update" && mutation.sourcePath === mutation.destinationPath) {
      await rename(staged!, sourceAbsolute);
      return;
    }

    // Add and move destinations must retain their no-clobber guarantee. A hard
    // link publishes the already-synced inode atomically and fails with EEXIST
    // if a bystander appeared after planning; unlinking the staging name leaves
    // the destination as its sole directory entry.
    await link(staged!, destinationAbsolute);
    published = true;
    await unlink(staged!);
    if (operation.type === "update") {
      await injectFault?.("before-source-unlink", index);
      await unlink(sourceAbsolute);
    }
  } catch (error) {
    if (published && operation.type === "update") {
      await unlink(destinationAbsolute).catch(() => undefined);
    }
    throw error;
  }
}

/**
 * A unique name beside the final destination. Chosen before anything is
 * written so the journal can claim it in advance: recovery is allowed to
 * delete a temporary only because a record named it first.
 */
function stagedPathFor(destinationAbsolute: string): string {
  return join(
    dirname(destinationAbsolute),
    `.${basename(destinationAbsolute)}.localharness-${randomUUID()}.tmp`,
  );
}

/** Write and fsync content into an already-claimed staging name. */
async function stageContent(
  staged: string,
  content: string,
  sourceMode?: number,
): Promise<string> {
  const handle = await open(staged, "wx", sourceMode);
  let closed = false;
  try {
    await handle.writeFile(content, "utf8");
    // open(mode) is filtered through the process umask on POSIX. Restore the
    // source mode before syncing so executable bits and content reach the same
    // durable staged state.
    if (sourceMode !== undefined) await handle.chmod(sourceMode);
    await handle.sync();
    await handle.close();
    closed = true;
    return staged;
  } catch (error) {
    if (!closed) await handle.close().catch(() => undefined);
    await unlink(staged).catch(() => undefined);
    throw error;
  }
}

/** Best-effort restore of every snapshot taken before the commit began. */
export async function restoreStates(
  states: StateSnapshots,
): Promise<{ ok: boolean; errors: string[] }> {
  const errors: string[] = [];
  for (const [path, snapshot] of states) {
    try {
      const currentKind = await statKind(snapshot.absolute);
      if (snapshot.state.kind === "missing") {
        if (currentKind === "file") await unlink(snapshot.absolute);
        else if (currentKind !== "missing") {
          throw new Error(`cannot remove ${currentKind}`);
        }
      } else {
        await mkdir(dirname(snapshot.absolute), { recursive: true });
        const staged = await stageContent(
          stagedPathFor(snapshot.absolute),
          snapshot.state.content!,
          snapshot.state.mode,
        );
        try {
          if (currentKind === "file") await rename(staged, snapshot.absolute);
          else {
            await link(staged, snapshot.absolute);
            await unlink(staged);
          }
        } finally {
          await unlink(staged).catch(() => undefined);
        }
      }
    } catch (error) {
      errors.push(`${path}: ${String(error)}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

/** Postconditions the Verify phase re-reads from disk after the commit. */
export function expectedStates(
  mutations: readonly PlannedMutation[],
): ExpectedState[] {
  const expected = new Map<string, ExpectedState>();
  for (const mutation of mutations) {
    if (mutation.operation.type === "delete") {
      expected.set(mutation.sourcePath, {
        path: mutation.sourcePath,
        kind: "missing",
      });
      continue;
    }
    if (mutation.sourcePath !== mutation.destinationPath) {
      expected.set(mutation.sourcePath, {
        path: mutation.sourcePath,
        kind: "missing",
      });
    }
    expected.set(mutation.destinationPath, {
      path: mutation.destinationPath,
      kind: "file",
      sha256: sha256(mutation.newContent!),
    });
  }
  return [...expected.values()];
}

export function mutationPathChanges(
  mutations: readonly PlannedMutation[],
): PathChange[] {
  const changes: PathChange[] = [];
  for (const mutation of mutations) {
    if (mutation.operation.type === "add") {
      changes.push({
        path: mutation.destinationPath,
        expectedKind: "file",
        operation: "create",
      });
    } else if (mutation.operation.type === "delete") {
      changes.push({
        path: mutation.sourcePath,
        expectedKind: "file",
        operation: "delete",
      });
    } else if (mutation.sourcePath !== mutation.destinationPath) {
      changes.push(
        { path: mutation.sourcePath, expectedKind: "file", operation: "move" },
        {
          path: mutation.destinationPath,
          expectedKind: "file",
          operation: "move",
        },
      );
    } else {
      changes.push({
        path: mutation.sourcePath,
        expectedKind: "file",
        operation: "update",
      });
    }
  }
  return changes;
}

/** Git-style status letters, the summary the model reads back. */
export function patchSummary(mutations: readonly PlannedMutation[]): string {
  const lines = ["Success. Updated the following files:"];
  for (const mutation of mutations) {
    if (mutation.operation.type === "add") {
      lines.push(`A ${mutation.destinationPath}`);
    } else if (mutation.operation.type === "delete") {
      lines.push(`D ${mutation.sourcePath}`);
    } else if (mutation.sourcePath !== mutation.destinationPath) {
      lines.push(`R ${mutation.sourcePath} -> ${mutation.destinationPath}`);
    } else {
      lines.push(`M ${mutation.sourcePath}`);
    }
  }
  return lines.join("\n");
}
