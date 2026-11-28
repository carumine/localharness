/**
 * What happens to a plan once it exists: the same for every tool that changes
 * file content, however the plan was arrived at.
 *
 * `write_file`, `edit_file` and `delete_file` each build a plan from a path
 * and some text — and from there nothing may differ. The
 * planned result is checked while the workspace is still untouched, the commit
 * is journalled and rolled back if it fails, the detectors look at what the
 * change left behind, and Verify re-reads every path against the hash the plan
 * promised. A second route to disk with a shorter list of guarantees would be
 * the route models learn to prefer for exactly that reason.
 */

import type {
  RawExecution,
  Verification,
  WorkspaceWarning,
} from "@localharness/protocol";
import { warningId } from "@localharness/protocol";
import type { TreeSitterAnalyzer } from "@localharness/syntax-tree";
import {
  observe,
  resolveRealWithinWorkspace,
  resolveWritableWithinWorkspace,
  throwIfCancelled,
} from "../common.js";
import { changedRegions } from "./patch/changedRegions.js";
import {
  commitMutations,
  expectedStates,
  mutationPathChanges,
  patchSummary,
  restoreStates,
} from "./patch/commit.js";
import { danglingRoutes } from "./patch/danglingRoutes.js";
import { halfDoneRenames } from "./patch/halfDoneRename.js";
import { assertStatesCurrent, readState } from "./patch/plan.js";
import type { ExpectedState, PatchPlan } from "./patch/plan.js";
import { validatePlannedMutations } from "./patch/preflight.js";
import { unresolvedImports } from "./patch/unresolvedImports.js";
import { vanishedCalls } from "./patch/vanishedCalls.js";

export interface TransactionOptions {
  /** The tool this plan belongs to, for the sentences that name it. */
  tool: string;
  analyzer: TreeSitterAnalyzer;
  validateSyntax: boolean;
  /**
   * What the host changed in the request before planning it — a match it
   * relaxed — so the outcome says the plan is not the
   * request as sent.
   */
  requestRepairs?: readonly string[];
  /** Further lines for the notice a human is shown. */
  notes?: readonly string[];
  /** The user's Stop, honoured until the commit begins and not after. */
  signal?: AbortSignal;
}

/** Preflight, commit and report one plan. Throws what the preflight refuses. */
export async function commitPlan(
  workspaceRoot: string,
  plan: PatchPlan,
  options: TransactionOptions,
): Promise<RawExecution> {
  const { tool, analyzer } = options;
  const { mutations, before, repairs: matchRepairs } = plan;
  const requestRepairs = options.requestRepairs ?? [];
  // Every route to disk passes here, so the `.git` rule is enforced here too
  // and not only where each tool names its path: a plan that touches
  // repository internals is refused before anything is staged.
  for (const mutation of mutations) {
    await resolveWritableWithinWorkspace(workspaceRoot, mutation.sourceAbsolute);
    await resolveWritableWithinWorkspace(workspaceRoot, mutation.destinationAbsolute);
  }
  const preflight = await validatePlannedMutations(
    mutations,
    before,
    analyzer,
    options.validateSyntax,
    requestRepairs,
  );

  // Last chance: after this line the transaction owns the outcome. Once the
  // commit starts, Stop must not be honored: a transaction interrupted halfway
  // would leave the workspace in a state no rollback was prepared for, which
  // is a worse outcome than the extra second the user waits.
  throwIfCancelled(options.signal, `the ${tool} preflight`);

  // Optimistic concurrency check immediately before committing: no
  // source or destination may have changed since planning.
  await assertStatesCurrent(before);

  try {
    await commitMutations(workspaceRoot, mutations);
  } catch (error) {
    const rollback = await restoreStates(before);
    const message =
      `${tool} commit failed: ${String(error)}; ` +
      (rollback.ok
        ? "all affected paths were restored"
        : `rollback incomplete: ${rollback.errors.join("; ")}`);
    return {
      observations: [observe("system", message)],
      changedPaths: [],
      error: {
        code: rollback.ok ? "PATCH_WRITE_FAILED" : "ROLLBACK_INCOMPLETE",
        message,
      },
    };
  }

  // Every detector speaks once, in a structured form the turn loop can
  // re-check and in the sentence a human reads. The sentence is derived
  // from the warning, never written twice: two renderings of one finding
  // drift, and the day they disagree nobody knows which one to believe.
  const changedPaths = mutations.map((mutation) => mutation.destinationPath);
  const warnings: WorkspaceWarning[] = [
    ...(requestRepairs.length > 0
      ? [
          hostRepairWarning(
            "patch_repaired",
            changedPaths,
            requestRepairs,
            `Normalized request: ${requestRepairs.join("; ")}`,
          ),
        ]
      : []),
    // A relaxed match changed which lines were replaced, so it is
    // reported rather than absorbed: the model must be able to see
    // that its hunk was not taken literally.
    ...(matchRepairs.length > 0
      ? [
          hostRepairWarning(
            "relaxed_match",
            [...new Set(matchRepairs)],
            [...new Set(matchRepairs)],
            relaxedMatchSummary(matchRepairs),
          ),
        ]
      : []),
    ...vanishedCalls(mutations, before),
    ...(await halfDoneRenames(mutations, before, analyzer)),
    ...(await danglingRoutes(workspaceRoot, mutations)),
    ...(await unresolvedImports(workspaceRoot, mutations, before)),
  ];
  const advisories = [
    patchSummary(mutations),
    ...(options.notes ?? []),
    ...warnings.map((warning) => warning.message),
    ...(preflight.syntaxChecked > 0
      ? [
          `Preflight: Tree-sitter accepted ${preflight.syntaxChecked} changed source file(s)`,
        ]
      : []),
  ];
  // Fresh anchors for a following hunk: without these the model re-uses
  // the pre-edit lines it remembers and misses.
  const anchors = changedRegions(mutations, before);

  return {
    // Two observations, because they have two audiences. What the host
    // repaired and what it wants to warn about is a notice: a human who
    // never sees it cannot know the host rewrote the request or that the
    // patch left a dangling route behind. The anchors are addressed to
    // the next hunk, so they stay system detail a host may hide.
    observations: [
      observe("notice", advisories.join("\n")),
      ...(anchors.length > 0 ? [observe("system", anchors.join("\n"))] : []),
    ],
    changedPaths: mutationPathChanges(mutations),
    warnings,
    verificationHint: {
      states: expectedStates(mutations),
      repairs: requestRepairs.length,
    },
  };
}

/** Verify: re-read every path of the plan against the hash it promised. */
export async function verifyPlan(
  workspaceRoot: string,
  raw: RawExecution,
  tool: string,
): Promise<Verification> {
  const expected = raw.verificationHint?.states;
  if (!Array.isArray(expected) || expected.length === 0) {
    return { status: "failure", details: `no ${tool} evidence to verify` };
  }
  for (const entry of expected as ExpectedState[]) {
    const absolute = await resolveRealWithinWorkspace(workspaceRoot, entry.path);
    const current = await readState(absolute);
    if (entry.kind === "missing") {
      if (current.kind !== "missing") {
        return {
          status: "failure",
          details: `expected ${entry.path} to be absent, found ${current.kind}`,
        };
      }
      continue;
    }
    if (current.kind !== "file" || current.sha256 !== entry.sha256) {
      return {
        status: "failure",
        details: `post-patch content mismatch at ${entry.path}`,
        evidence: `expected=${entry.sha256} actual=${current.sha256 ?? current.kind}`,
      };
    }
  }
  // The postcondition was built from the plan the host chose to apply,
  // not from the request the model sent. When those differ the success line
  // has to say so, or a repair that changed the meaning of the request
  // would be certified without ever being stated.
  const repairs = raw.verificationHint?.repairs;
  const repaired = typeof repairs === "number" ? repairs : 0;
  return {
    status: "success",
    details:
      `all ${expected.length} ${tool} postconditions match` +
      (repaired > 0
        ? ` — against the request after ${repaired} host repair(s), not the request as sent`
        : ""),
  };
}

/**
 * A warning about what the HOST did to the request, not about what the change
 * left behind. Always advisory: the patch was applied, and the repair is
 * reported so a human can see the host rewrote what the model asked for.
 *
 * These are the only warnings a later re-check cannot close. That is not a
 * gap: "this hunk was matched across a blank line" is a fact about an edit
 * already made, and no subsequent edit makes it untrue. They stay open, cost
 * nothing, and never hold up a turn.
 */
function hostRepairWarning(
  kind: "patch_repaired" | "relaxed_match",
  paths: readonly string[],
  subjects: readonly string[],
  message: string,
): WorkspaceWarning {
  return {
    id: warningId(kind, paths, subjects),
    kind,
    severity: "advisory",
    paths: [...paths],
    subjects: [...subjects],
    message,
  };
}

/**
 * One line for every file whose hunks had to be matched across blank lines the
 * patch omitted. Reported so the model can see its hunk was not taken
 * literally; aggregated so three rescued hunks do not repeat one long path
 * three times.
 */
function relaxedMatchSummary(paths: readonly string[]): string {
  const perFile = new Map<string, number>();
  for (const path of paths) perFile.set(path, (perFile.get(path) ?? 0) + 1);
  const parts = [...perFile].map(
    ([path, count]) =>
      `${count} hunk(s) in ${path} matched across blank line(s) the patch omitted`,
  );
  return `Relaxed match: ${parts.join("; ")}`;
}
