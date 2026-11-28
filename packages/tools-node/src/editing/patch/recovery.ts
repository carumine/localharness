/**
 * The sentence a host prints when a previous run died mid-publication.
 *
 * Recovery that repairs silently teaches nobody anything: the next time a file
 * looks odd, the person reading has no way to know a patch was completed for
 * them after a crash. So the outcome is stated, once, in the terms that matter
 * — what was finished, what was already there, and what could not be decided.
 */

import type { RecoveredJournal } from "./journal.js";

export function describeRecovery(
  recovered: readonly RecoveredJournal[],
): string | undefined {
  if (recovered.length === 0) return undefined;

  const lines: string[] = [];
  for (const journal of recovered) {
    const finished = journal.completed.length;
    const already = journal.alreadyDone.length;
    const temporaries = journal.removedTemporaries.length;
    lines.push(
      `Recovered an interrupted patch from ${journal.startedAt}: ` +
        `${finished} destination(s) published now, ${already} already published, ` +
        `${temporaries} staging file(s) removed.`,
    );
    // The unresolved case is the only one worth interrupting someone over: the
    // set is neither wholly old nor wholly new and no automatic step can fix
    // it, so it is named path by path rather than counted.
    if (journal.unresolved.length > 0) {
      lines.push(
        `  Could not decide ${journal.unresolved.length} path(s); the journal was kept for inspection:`,
        ...journal.unresolved.map((path) => `    ${path}`),
      );
    }
  }
  return lines.join("\n");
}
