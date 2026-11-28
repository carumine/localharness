/**
 * The open warnings of one turn, and the rule that decides when they close.
 *
 * The rule is the whole point, so it is stated once here and enforced nowhere
 * else: **only the detector closes what the detector opened.** A model that
 * repeats a warning back has not fixed it; a verifier that passes has not
 * looked at it; a second edit "meant to address it" is a claim, not evidence.
 * On 09/08 all three of those happened in sequence and the turn closed green
 * (the README's Patch-warnings section). So this ledger holds a warning open until a re-run of the same
 * detector stops finding it, or until a human explicitly accepts it.
 *
 * The ledger lives and dies with the turn. A warning is a statement about a
 * change that was just made, and carrying it into the next human turn would
 * mean re-litigating work the user has already moved on from.
 */

import type { WarningStatus, WorkspaceWarning } from "@localharness/protocol";

export interface LedgerEntry {
  warning: WorkspaceWarning;
  status: WarningStatus;
  /** Verified workspace mutations in this turn when the warning was raised. */
  openedAtRevision: number;
}

export class WarningLedger {
  private readonly entries = new Map<string, LedgerEntry>();
  /** Verified workspace mutations so far in this turn. */
  private revision = 0;

  /** Forget everything: a new human message starts a new turn. */
  reset(): void {
    this.entries.clear();
    this.revision = 0;
  }

  /** One more verified mutation happened; warnings are stamped against it. */
  advanceRevision(): number {
    this.revision += 1;
    return this.revision;
  }

  get currentRevision(): number {
    return this.revision;
  }

  /**
   * Record warnings a detector just produced and return the ones that are new.
   *
   * A warning already known is NOT re-opened, whatever its current status: an
   * id is the identity of a defect, so seeing it again is the same defect
   * still there, and a resolved-then-reappeared warning would be a detector
   * disagreeing with itself rather than a second problem.
   */
  open(warnings: readonly WorkspaceWarning[]): WorkspaceWarning[] {
    const opened: WorkspaceWarning[] = [];
    for (const warning of warnings) {
      if (this.entries.has(warning.id)) continue;
      this.entries.set(warning.id, {
        warning,
        status: "open",
        openedAtRevision: this.revision,
      });
      opened.push(warning);
    }
    return opened;
  }

  /** Every warning still awaiting an answer, in the order they were opened. */
  openEntries(): LedgerEntry[] {
    return [...this.entries.values()].filter((entry) => entry.status === "open");
  }

  /** Open warnings that are allowed to hold up the end of the turn. */
  blocking(): LedgerEntry[] {
    return this.openEntries().filter(
      (entry) => entry.warning.severity === "blocking",
    );
  }

  /**
   * Close every open warning the detector no longer finds.
   *
   * The argument is what the re-check DID find, so absence is the evidence:
   * a detector that cannot run must report the ids it was given, never an
   * empty list, or an unavailable checker would silently clear the board.
   */
  resolveMissing(stillPresent: readonly string[]): string[] {
    const present = new Set(stillPresent);
    const resolved: string[] = [];
    for (const entry of this.openEntries()) {
      if (present.has(entry.warning.id)) continue;
      entry.status = "resolved";
      resolved.push(entry.warning.id);
    }
    return resolved;
  }

  /** Record a human decision to keep a change the detector still objects to. */
  acknowledge(id: string): boolean {
    const entry = this.entries.get(id);
    if (entry?.status !== "open") return false;
    entry.status = "acknowledged";
    return true;
  }

  /** The ids a re-check should be asked about: only what is still open. */
  openWarnings(): WorkspaceWarning[] {
    return this.openEntries().map((entry) => entry.warning);
  }
}

/** How many blocking warnings the continuation message names before summarizing. */
const MAX_LISTED = 4;

/**
 * The host's message when the model tries to finish with blocking warnings
 * open. Deliberately explicit that repeating the warning is not an answer:
 * the measured failure is a model that restates the problem in its final text
 * and calls the task done.
 */
export function unresolvedWarningsMessage(
  entries: readonly LedgerEntry[],
): string {
  const listed = entries.slice(0, MAX_LISTED);
  const rest = entries.length - listed.length;
  const items = listed
    .map((entry) => `- [${entry.warning.kind}] ${entry.warning.message}`)
    .join("\n");
  return (
    "<host-turn-continuation>\n" +
    `You stopped calling tools while ${entries.length} host warning(s) about your own change are still open. ` +
    "The host re-ran its check after your latest edit and the problem is still there.\n" +
    `${items}${rest > 0 ? `\n- ... and ${rest} more` : ""}\n` +
    "Fix the workspace now, with an edit that makes the check stop finding it. " +
    "Restating the warning, running a verifier that does not cover it, or asserting it is intended does not close it: " +
    "the host re-runs the detector and only its silence ends this. " +
    "If the change is deliberate and correct, say so plainly and stop — the host will record it as accepted rather than done.\n" +
    "</host-turn-continuation>"
  );
}

/** The stop detail when the turn ends with blocking warnings still open. */
export function unresolvedWarningsDetail(
  entries: readonly LedgerEntry[],
): string {
  const kinds = [...new Set(entries.map((entry) => entry.warning.kind))].join(", ");
  const paths = [...new Set(entries.flatMap((entry) => entry.warning.paths))]
    .slice(0, MAX_LISTED)
    .join(", ");
  return (
    `${entries.length} blocking warning(s) still open after the final check ` +
    `(${kinds}${paths === "" ? "" : ` in ${paths}`}); ` +
    "the change is not finished, so the turn is not recorded as completed"
  );
}
