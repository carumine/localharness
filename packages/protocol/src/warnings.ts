/**
 * Warnings the host raises about a change it just applied, in a shape the loop
 * can act on instead of merely printing.
 *
 * Until now a warning was a sentence inside an observation. The 09/08 run
 * recorded in the README's Patch-warnings section shows what that buys: the host said "the app navigates
 * to 'piani' but no route defines it", the model ran the visible verifier
 * instead, the verifier passed, and the turn closed as `completed` with every
 * menu in the application broken. Between a signal that says "there is a
 * problem" and one that says "green", green wins — so the fix is not a louder
 * sentence, it is denying the green until the red is answered.
 *
 * That requires three things prose cannot provide: an **identity**, so the same
 * problem seen twice is one warning and not two; a **severity**, so a relaxed
 * match does not carry the weight of a broken route; and **subjects**, so the
 * detector can be asked again later whether the problem is still there. Only
 * the detector may close a warning it opened. A model that repeats the warning
 * back has not resolved it, and a host that says "resolved" without re-running
 * the check is guessing.
 */

/**
 * How much a warning is allowed to hold up a turn.
 *
 * `advisory` describes something the author may well have meant: a hunk that
 * matched across a blank line, a call the patch removed on purpose. It informs
 * and never blocks.
 *
 * `blocking` describes a change that is defective as it stands — navigation
 * with no route behind it, a rename applied to a body but not to its signature.
 * These are silent (nothing in the workspace fails), frequent, and wrong, which
 * is exactly the combination no verifier catches.
 */
export type WarningSeverity = "advisory" | "blocking";

/** Which detector spoke. Stable: reports and transcripts group on it. */
export type WarningKind =
  /** A hunk anchored across blank lines the patch omitted. */
  | "relaxed_match"
  /** The host repaired the patch text before applying it. */
  | "patch_repaired"
  /** The patch removed the last call to a name the file used to call. */
  | "vanished_calls"
  /** A body uses a name this file declares as another method's parameter. */
  | "half_done_rename"
  /** The workspace navigates to segments no route defines any more. */
  | "dangling_routes"
  /** A file the patch wrote imports a relative path nothing answers to. */
  | "unresolved_imports";

export interface WorkspaceWarning {
  /**
   * Stable across re-detection of the same problem: kind, paths and subjects
   * decide it, never a counter or a timestamp. Re-running a detector after
   * another edit must produce the same id for the same defect, or the ledger
   * would open a second warning and never close the first.
   */
  id: string;
  kind: WarningKind;
  severity: WarningSeverity;
  /** The sentence a human and the model both read. */
  message: string;
  /** Workspace-relative paths the warning is about. */
  paths: string[];
  /**
   * What the detector must look for to decide whether this is still true —
   * route segments, `method:name` pairs, removed call names. Opaque to
   * everything except the detector that produced them.
   */
  subjects: string[];
}

/**
 * A warning's life in one turn. `open` until the detector stops finding it
 * (`resolved`) or a human decides to keep it anyway (`acknowledged`).
 * Nothing else may move it: not the model's assurance, not a passing verifier.
 */
export type WarningStatus = "open" | "resolved" | "acknowledged";

/**
 * Build the stable identity of a warning. Subjects are sorted so that a
 * detector which reports the same set in a different order does not open a
 * second warning for one defect.
 */
export function warningId(
  kind: WarningKind,
  paths: readonly string[],
  subjects: readonly string[],
): string {
  return [
    kind,
    [...paths].sort().join(","),
    [...subjects].sort().join(","),
  ].join("|");
}
