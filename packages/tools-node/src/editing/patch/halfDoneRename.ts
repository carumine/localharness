/**
 * Catch a rename left half done: a method body that starts using a name which
 * is a parameter *somewhere else* in the file, but not of the method it now
 * sits in.
 *
 * Measured on a two-key API repair: the model changed a method body to use the
 * new parameter name while its signature still declared the old one. The result does not
 * compile — and nothing in the loop noticed. Tree-sitter validates syntax, not
 * symbol resolution, and the workspace tasks have no build, so the model wrote,
 * the hidden verifier rejected, and in between there was no signal at all.
 *
 * Real scope analysis needs a resolver this host does not have — loop variables,
 * lambda parameters, catch bindings, enum constants, static imports and
 * inherited members all resolve without appearing in any outline, so a general
 * "undeclared identifier" check would fire on correct code. This rule is
 * deliberately much narrower and buys precision with reach:
 *
 *   - the name must be a parameter of another method in the same file, which is
 *     what a half-applied rename looks like and what an unrelated local does not;
 *   - the patch must have introduced it into this body, so pre-existing oddities
 *     never produce noise;
 *   - the body must not declare it as a local;
 *   - the name must not be a field of the class, which is in scope everywhere;
 *   - the method must already have existed, with its body edited by this patch:
 *     a declaration this patch created has no earlier version to be half-way
 *     from, and an untouched body is not this patch's doing however the rest of
 *     the file moved around it;
 *   - the name must appear where a variable can be read — not after a dot and
 *     not as a property key, which resolve against an object and not against
 *     the scope this rule is reasoning about.
 *
 * The last two came from a false positive observed live: adding an `HttpError`
 * class whose property is named like an existing parameter was read as a rename
 * left half done. A guard that fires on new declarations teaches the reader to
 * ignore it, and an advisory nobody reads is worse than no advisory.
 *
 * It reports and never blocks (severity "advisory"): only the author
 * knows whether the surrounding code is about to change too.
 */

import type { TreeSitterAnalyzer } from "@localharness/syntax-tree";
import type { WorkspaceWarning } from "@localharness/protocol";
import { warningId } from "@localharness/protocol";
import type { PlannedMutation, StateSnapshots } from "./plan.js";

/** Per file, so one large rewrite cannot flood the turn. */
const MAX_REPORTED = 4;

interface MethodBody {
  name: string;
  parameters: Set<string>;
  text: string;
}

interface FileScope {
  bodies: MethodBody[];
  /** Class fields: in scope inside every method, so never a suspect. */
  fields: Set<string>;
}
/**
 * Discriminated union: callers decide what failure means.
 *
 * Detection treats *analyzed:false* as "no finding" (silence).
 * Re-check treats it as "still there" — the parser could not confirm a repair.
 */
type ScopeAnalysis = { analyzed: true; scope: FileScope } | { analyzed: false };

async function fileScope(
  analyzer: TreeSitterAnalyzer,
  path: string,
  source: string,
): Promise<ScopeAnalysis> {
  let analysis: Awaited<ReturnType<TreeSitterAnalyzer["analyze"]>>;
  try {
    // Fields are opt-in and asked for here only: they are what keeps a
    // legitimate field reference from looking like a half-applied rename. The
    // shared outline leaves them out on purpose, where they would eat the
    // symbol budget and push the methods out.
    analysis = await analyzer.analyze(path, source, { maxSymbols: 500, includeFields: true });
  } catch {
    // No grammar for this extension, or the parser refused the file.
    // The caller decides what this means: detection silences, re-check
    // keeps the warning open.  The union type forces every site to choose.
    return { analyzed: false };
  }
  if (analysis.hasErrors) return { analyzed: false };
  const lines = source.split(/\r?\n/);
  const bodies: MethodBody[] = [];
  const fields = new Set<string>();
  for (const symbol of analysis.symbols) {
    if (symbol.kind.includes("field") || symbol.kind.includes("property")) {
      fields.add(symbol.name);
      continue;
    }
    if (!symbol.bodyRange || !symbol.kind.includes("method")) continue;
    const { start, end } = symbol.bodyRange;
    bodies.push({
      name: symbol.name,
      parameters: new Set(symbol.parameters.map((parameter) => parameter.name)),
      text: lines.slice(start.line, end.line + 1).join("\n"),
    });
  }
  return { analyzed: true, scope: { bodies, fields } };
}

/**
 * An identifier read as a value: nothing that makes it belong to an object.
 *
 * The lookbehind drops member access (`error.status`, `error?.status`, `#tag`),
 * where the name is resolved by the receiver's type and never by the enclosing
 * scope. The lookahead drops property keys and annotations (`{ status: code }`),
 * where the name is not a read at all. Both were seen firing on correct code.
 * A ternary branch (`flag ? status : 0`) is lost with them, and that is the
 * trade this rule makes everywhere: silence over a report it cannot stand behind.
 */
const IDENTIFIER = /(?<![.?#\w$])[a-z][A-Za-z0-9_$]*\b(?!\s*:)/g;

/** `Integer orderId =` or `var orderId =`: the body declares it itself. */
function declaresLocal(body: string, name: string): boolean {
  return new RegExp(`\\b[A-Za-z_$][\\w.<>\\[\\],\\s]*\\s${name}\\s*[=;)]`).test(body);
}

/**
 * Method name to body text, for the two questions the patch itself answers:
 * did this method exist before, and did this patch touch it? Overloads collapse
 * onto one entry — the same coarseness the `method:name` subjects already carry,
 * and one that can only silence the rule, never make it speak.
 */
function bodyTexts(scope: FileScope): Map<string, string> {
  const texts = new Map<string, string>();
  for (const body of scope.bodies) texts.set(body.name, body.text);
  return texts;
}

function suspectsIn(scope: FileScope): Map<string, Set<string>> {
  const elsewhere = new Set<string>();
  for (const body of scope.bodies) for (const parameter of body.parameters) elsewhere.add(parameter);

  const found = new Map<string, Set<string>>();
  for (const body of scope.bodies) {
    const names = new Set<string>();
    for (const match of body.text.matchAll(IDENTIFIER)) {
      const name = match[0];
      if (body.parameters.has(name)) continue;
      // A field is in scope everywhere: reading it is not a half-applied
      // rename, even when some other method happens to name a parameter alike.
      if (scope.fields.has(name)) continue;
      if (!elsewhere.has(name)) continue;
      if (declaresLocal(body.text, name)) continue;
      names.add(name);
    }
    if (names.size > 0) found.set(body.name, names);
  }
  return found;
}

/**
 * One warning per method whose body this patch taught to use a parameter name
 * that belongs to a different method. Empty when nothing changed in that
 * direction, which is the common case.
 *
 * Blocking, unlike the other advisories, and for a reason that is not about
 * how bad it looks: the file it describes does not compile, and the workspaces
 * where this was measured have no build to say so. There is no reading of
 * "intended" under which a body referring to another method's parameter is
 * finished work.
 *
 * The subjects are `method:name` pairs, which is what makes the warning
 * re-checkable from the file alone: the question "does this body still use a
 * name it cannot see?" needs no memory of the patch that introduced it.
 */
export async function halfDoneRenames(
  mutations: readonly PlannedMutation[],
  before: StateSnapshots,
  analyzer: TreeSitterAnalyzer,
): Promise<WorkspaceWarning[]> {
  const warnings: WorkspaceWarning[] = [];
  for (const mutation of mutations) {
    if (mutation.operation.type !== "update" || mutation.newContent === undefined) continue;
    const baseline = before.get(mutation.sourcePath)?.state;
    if (baseline?.kind !== "file" || baseline.content === undefined) continue;
    const afterAnalysis = await fileScope(analyzer, mutation.destinationPath, mutation.newContent);
    const afterScope = afterAnalysis.analyzed ? afterAnalysis.scope : ({ bodies: [], fields: new Set() } as FileScope);
    const after = suspectsIn(afterScope);
    if (after.size === 0) continue;
    // Only what this patch introduced: anything already there is not its doing.
    const beforeAnalysis = await fileScope(analyzer, mutation.sourcePath, baseline.content);
    const beforeScope = beforeAnalysis.analyzed ? beforeAnalysis.scope : ({ bodies: [], fields: new Set() } as FileScope);
    const beforeMap = suspectsIn(beforeScope);
    const beforeBodies = bodyTexts(beforeScope);
    const afterBodies = bodyTexts(afterScope);
    const fresh: string[] = [];
    const subjects: string[] = [];
    for (const [method, names] of after) {
      const previous = beforeBodies.get(method);
      // A method this patch created cannot be half-way through a rename: there
      // is no earlier version of it to have renamed from.
      if (previous === undefined) continue;
      // A body the patch left alone is not its doing either. Without this, a
      // declaration added elsewhere in the file — one more parameter name in
      // scope — turns untouched code into a finding.
      if (previous === afterBodies.get(method)) continue;
      const known = beforeMap.get(method) ?? new Set<string>();
      const added = [...names].filter((name) => !known.has(name));
      if (added.length === 0) continue;
      fresh.push(`${method} uses ${added.join(", ")}`);
      for (const name of added) subjects.push(`${method}:${name}`);
    }
    if (fresh.length === 0 || fresh.length > MAX_REPORTED) continue;

    const paths = [mutation.destinationPath];
    warnings.push({
      id: warningId("half_done_rename", paths, subjects),
      kind: "half_done_rename",
      severity: "advisory",
      paths,
      subjects,
      message:
        `Note: in ${mutation.destinationPath}, ${fresh.join("; ")} — ` +
        "names this file declares as parameters of other methods, not of these. " +
        "If you are renaming a parameter, change the signature too, or the file will not compile.",
    });
  }
  return warnings;
}

/**
 * Is this warning still true? Yes while any named body still uses a name it
 * cannot see — whether because the signature was fixed, the body reverted, or
 * the method was renamed away, the question is asked of the file as it is now.
 *
 * An unreadable or unparseable file answers "still there": silence from the
 * parser is not evidence that the defect was repaired.
 */
export async function halfDoneRenameStillPresent(
  warning: WorkspaceWarning,
  currentContent: string | undefined,
  analyzer: TreeSitterAnalyzer,
): Promise<boolean> {
  if (currentContent === undefined) return true;
  const path = warning.paths[0];
  if (path === undefined) return true;
  const analysis = await fileScope(analyzer, path, currentContent);
  if (!analysis.analyzed) return true;
  const suspects = suspectsIn(analysis.scope);
  return warning.subjects.some((subject) => {
    const separator = subject.lastIndexOf(":");
    const method = subject.slice(0, separator);
    const name = subject.slice(separator + 1);
    return suspects.get(method)?.has(name) === true;
  });
}
