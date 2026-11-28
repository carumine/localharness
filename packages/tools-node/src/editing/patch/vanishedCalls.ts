/**
 * Say when a patch removed the last call to something.
 *
 * Measured on a two-key API repair. Asked to rename one key, the model rewrote
 * the body as well: a logical archive call that sets a cancellation date became a native `DELETE`
 * through the repository. Plausible code, real method, opposite semantics: a
 * reversible deletion turned irreversible while the task had only asked to fix
 * the keys. Every other postcondition passed; that one call was the whole
 * failure, and nothing in the loop mentioned that a call had disappeared.
 *
 * So this reports, and never blocks. Removing a call is ordinary work; removing
 * one *by accident, while doing something else* is the mistake, and only the
 * author can tell the two apart. The rule stays deliberately narrow — the last
 * call to a name, nothing about renames or moved code — because a signal that
 * fires on every edit is one nobody reads.
 */

import type { WorkspaceWarning } from "@localharness/protocol";
import { warningId } from "@localharness/protocol";
import type { PlannedMutation, StateSnapshots } from "./plan.js";

/** Identifier immediately followed by "(": a call, not a mention. */
const CALL = /\b([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g;

/** Control flow and declarations read as calls by a purely lexical scan. */
const KEYWORDS = new Set([
  "if", "for", "while", "switch", "catch", "return", "throw", "new", "super",
  "this", "function", "class", "record", "synchronized", "do", "else", "try",
  "assert", "yield", "await", "typeof", "instanceof", "sizeof", "with", "print",
]);

/** At most this many names per file, so one large rewrite cannot flood the turn. */
const MAX_NAMES = 6;
/** Beyond this many removed calls the patch is a rewrite, and listing them is noise. */
const MAX_BEFORE_REPORTING = 12;

/**
 * Blank out comments and string literals, keeping every offset intact.
 *
 * Without this the scan reads prose as code: measured over 169 replayed
 * patches, the only false positives were a javadoc phrase shaped like
 * "Inventory Total (net available)", from which prose identifiers came back as
 * vanished calls. Scanning text for identifiers followed by "(" is cheap and
 * language-agnostic, but only if it never looks at the text.
 */
function stripCommentsAndStrings(source: string): string {
  let out = "";
  let index = 0;
  while (index < source.length) {
    const two = source.slice(index, index + 2);
    if (two === "//" || (source[index] === "#" && source[index + 1] !== "{")) {
      while (index < source.length && source[index] !== "\n") {
        out += " ";
        index += 1;
      }
      continue;
    }
    if (two === "/*") {
      while (index < source.length && source.slice(index, index + 2) !== "*/") {
        out += source[index] === "\n" ? "\n" : " ";
        index += 1;
      }
      out += "  ";
      index += 2;
      continue;
    }
    const quote = source[index];
    if (quote === '"' || quote === "'" || quote === "`") {
      out += " ";
      index += 1;
      while (index < source.length && source[index] !== quote) {
        // A backslash escapes the next character, quote included.
        if (source[index] === "\\") {
          out += "  ";
          index += 2;
          continue;
        }
        out += source[index] === "\n" ? "\n" : " ";
        index += 1;
      }
      out += " ";
      index += 1;
      continue;
    }
    out += source[index];
    index += 1;
  }
  return out;
}

export function callNames(source: string): Set<string> {
  const names = new Set<string>();
  for (const match of stripCommentsAndStrings(source).matchAll(CALL)) {
    const name = match[1];
    if (!KEYWORDS.has(name)) names.add(name);
  }
  return names;
}

/**
 * One warning per updated file whose patch left no call to a name the file
 * called before. Empty when nothing vanished, which is the common case.
 *
 * Advisory, and it stays advisory however alarming the list looks: removing a
 * call is ordinary work, and only the author can tell a deliberate removal from
 * one made in passing. The subjects are the vanished names, which is exactly
 * what a later re-check needs — the warning is true for as long as any of them
 * is still uncalled, and needs no memory of the file as it used to be.
 */
export function vanishedCalls(
  mutations: readonly PlannedMutation[],
  before: StateSnapshots,
): WorkspaceWarning[] {
  const warnings: WorkspaceWarning[] = [];
  for (const mutation of mutations) {
    if (mutation.operation.type !== "update" || mutation.newContent === undefined) continue;
    const previous = before.get(mutation.sourcePath)?.state;
    if (previous?.kind !== "file" || previous.content === undefined) continue;

    const after = callNames(mutation.newContent);
    const gone = [...callNames(previous.content)].filter((name) => !after.has(name));
    if (gone.length === 0 || gone.length > MAX_BEFORE_REPORTING) continue;

    const shown = gone.slice(0, MAX_NAMES).join(", ");
    const rest = gone.length > MAX_NAMES ? ` (+${gone.length - MAX_NAMES} more)` : "";
    const paths = [mutation.destinationPath];
    warnings.push({
      id: warningId("vanished_calls", paths, gone),
      kind: "vanished_calls",
      severity: "advisory",
      paths,
      subjects: gone,
      message:
        `Note: after this patch ${mutation.destinationPath} no longer calls ${shown}${rest}. ` +
        "Intended removals are fine — but if you meant only to change an argument or a name, " +
        "put the call back.",
    });
  }
  return warnings;
}

/**
 * Is this warning still true? Yes for as long as the file exists and at least
 * one of the named calls is still absent from it.
 */
export function vanishedCallsStillPresent(
  warning: WorkspaceWarning,
  currentContent: string | undefined,
): boolean {
  if (currentContent === undefined) return true;
  const called = callNames(currentContent);
  return warning.subjects.some((name) => !called.has(name));
}
