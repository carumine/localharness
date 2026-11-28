/**
 * Ask a detector, later, whether what it reported is still true.
 *
 * This is the half that makes a warning more than a sentence. Opening one is
 * cheap and every host already did it; closing one honestly is the part that
 * was missing, and it has exactly one acceptable implementation — run the same
 * check again against the workspace as it now stands, and believe the answer.
 *
 * Two rules govern every branch below, and they point the same way:
 *
 *   - **Absence of evidence is not evidence of absence.** An unreadable file,
 *     a parser without a grammar, a walk that threw: each answers "still
 *     there". A check that cannot look must never be the reason a defect is
 *     declared repaired.
 *   - **A warning is re-checked by its subjects, not by re-running detection.**
 *     Re-detecting would find *new* problems and mistake them for the old one;
 *     asking "are these three route segments still dangling?" is a question
 *     with an answer that cannot drift.
 *
 * The host-repair warnings — a normalized patch, a relaxed match — have no
 * re-checkable subject, because they describe an edit already made rather than
 * a state of the workspace. They stay open forever and are advisory forever,
 * which is the truthful pairing.
 */

import { readFile } from "node:fs/promises";
import type { RecheckWarningsFn } from "@localharness/core";
import type { WorkspaceWarning } from "@localharness/protocol";
import { TreeSitterAnalyzer } from "@localharness/syntax-tree";
import { resolveRealWithinWorkspace } from "../../common.js";
import { danglingRoutesStillPresent } from "./danglingRoutes.js";
import { halfDoneRenameStillPresent } from "./halfDoneRename.js";
import { unresolvedImportsStillPresent } from "./unresolvedImports.js";
import { vanishedCallsStillPresent } from "./vanishedCalls.js";

/** Current bytes of a workspace file, or undefined when it cannot be read. */
async function currentContent(
  workspaceRoot: string,
  path: string | undefined,
): Promise<string | undefined> {
  if (path === undefined) return undefined;
  try {
    return await readFile(
      await resolveRealWithinWorkspace(workspaceRoot, path),
      "utf8",
    );
  } catch {
    return undefined;
  }
}

async function stillPresent(
  workspaceRoot: string,
  analyzer: TreeSitterAnalyzer,
  warning: WorkspaceWarning,
): Promise<boolean> {
  switch (warning.kind) {
    case "dangling_routes":
      return await danglingRoutesStillPresent(warning, workspaceRoot);
    case "half_done_rename":
      return await halfDoneRenameStillPresent(
        warning,
        await currentContent(workspaceRoot, warning.paths[0]),
        analyzer,
      );
    case "vanished_calls":
      return vanishedCallsStillPresent(
        warning,
        await currentContent(workspaceRoot, warning.paths[0]),
      );
    case "unresolved_imports":
      return await unresolvedImportsStillPresent(
        warning,
        workspaceRoot,
        await currentContent(workspaceRoot, warning.paths[0]),
      );
    default:
      // Host repairs, and any kind a future detector adds without teaching
      // this switch how to close it. Staying open is the safe default: an
      // advisory that never resolves costs nothing, while a blocking one that
      // resolves by accident is the bug this module exists to prevent.
      return true;
  }
}

/**
 * Build the re-check the orchestrator calls after every verified mutation.
 * Returns the ids that are STILL true; the ledger closes the rest.
 */
export function workspaceWarningRecheck(
  workspaceRoot: string,
  analyzer: TreeSitterAnalyzer = new TreeSitterAnalyzer(),
): RecheckWarningsFn {
  return async (warnings) => {
    const present: string[] = [];
    for (const warning of warnings) {
      let alive: boolean;
      try {
        alive = await stillPresent(workspaceRoot, analyzer, warning);
      } catch {
        alive = true;
      }
      if (alive) present.push(warning.id);
    }
    return present;
  };
}
