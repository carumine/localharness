/**
 * Checks that run on the planned result while the workspace is still
 * untouched. Both guards catch a model failure mode rather than a grammar
 * mistake: a generation loop that duplicates a block verbatim, and an edit that
 * would leave a source file unparseable. Either one refuses the whole patch.
 */

import type { TreeSitterAnalyzer } from "@localharness/syntax-tree";
import { sha256, ToolArgumentError } from "../../common.js";
import { normalizeLineBreaks } from "./plan.js";
import type { PlannedMutation, StateSnapshots } from "./plan.js";

const MIN_DUPLICATE_BLOCK_LINES = 8;
const MIN_DUPLICATE_BLOCK_CHARS = 200;
/** Above this, duplicate scanning costs more than the guard is worth. */
const MAX_DUPLICATE_SCAN_LINES = 10_000;
const MAX_DUPLICATE_BLOCK_LINES = 256;

export async function validatePlannedMutations(
  mutations: readonly PlannedMutation[],
  before: StateSnapshots,
  analyzer: TreeSitterAnalyzer,
  validateSyntax: boolean,
  normalizationRepairs: readonly string[] = [],
): Promise<{ syntaxChecked: number }> {
  let syntaxChecked = 0;
  for (const mutation of mutations) {
    if (mutation.newContent === undefined) continue;
    const baseline = before.get(mutation.sourcePath)?.state;
    const baselineContent =
      baseline?.kind === "file" ? baseline.content! : undefined;

    assertNoNewDuplication(
      mutation.newContent,
      baselineContent,
      mutation.destinationPath,
    );

    if (!validateSyntax) continue;
    const updated = await syntaxErrorsFor(
      analyzer,
      mutation.destinationPath,
      mutation.newContent,
    );
    if (updated === undefined) continue;
    // A file that was already broken stays the model's problem to fix; only a
    // NEW parse error means this patch is the regression.
    const existing =
      baselineContent === undefined
        ? false
        : await syntaxErrorsFor(analyzer, mutation.sourcePath, baselineContent);
    if (updated && existing !== true) {
      const repairDetail =
        normalizationRepairs.length > 0
          ? ` Normalization before preflight: ${normalizationRepairs.join("; ")}.`
          : "";
      const location = await syntaxErrorLocation(
        analyzer,
        mutation.destinationPath,
        mutation.newContent,
        baselineContent,
      );
      throw new ToolArgumentError(
        "SYNTAX_REGRESSION",
        `Tree-sitter rejected the planned result for ${mutation.destinationPath}; no file was changed.` +
          repairDetail +
          (location ? `\n${location}` : ""),
      );
    }
    syntaxChecked += 1;
  }
  return { syntaxChecked };
}

/**
 * Refuse a result that repeats a large block verbatim twice in a row unless the
 * file already did. Exact large adjacent copies are almost never intentional
 * and are the signature of a model that fell into a generation loop.
 */
function assertNoNewDuplication(
  newContent: string,
  baselineContent: string | undefined,
  path: string,
): void {
  const introduced = adjacentDuplicateBlocks(newContent);
  if (introduced.size === 0) return;
  const existing =
    baselineContent === undefined
      ? new Set<string>()
      : adjacentDuplicateBlocks(baselineContent);
  for (const duplicate of introduced) {
    if (existing.has(duplicate)) continue;
    throw new ToolArgumentError(
      "SUSPICIOUS_DUPLICATION",
      `this change would repeat a large block verbatim twice in a row in ` +
        `${path}; no file was changed. If the repetition is ` +
        `accidental, re-send the change with that block only once; if it is really ` +
        `wanted, the two copies have to differ.`,
    );
  }
}

/** Lines shown either side of the first parse failure. */
const SYNTAX_EXCERPT_LINES = 2;
/** A minified line must not turn one refusal into a flood. */
const MAX_EXCERPT_LINE_CHARS = 200;

/**
 * Where the planned result stops parsing, as the refusal's second paragraph.
 *
 * "Tree-sitter rejected the planned result" named the file and nothing else.
 * In a real session, that was a CSS comment carrying backticks inside a
 * TypeScript template literal: the first backtick closed the string, the
 * refusal could not say so, and the model had nowhere to look. The first
 * ERROR or MISSING node, the lines around it, and whether it falls inside the
 * lines this patch wrote are exactly what a retry needs. When it falls
 * outside them, the patch opened something it did not close, and saying so
 * saves hunting through text the patch never touched.
 */
async function syntaxErrorLocation(
  analyzer: TreeSitterAnalyzer,
  path: string,
  content: string,
  baseline: string | undefined,
): Promise<string | undefined> {
  let site: Awaited<ReturnType<TreeSitterAnalyzer["syntaxErrors"]>>[number] | undefined;
  try {
    site = (await analyzer.syntaxErrors(path, content, 1))[0];
  } catch {
    return undefined;
  }
  if (!site) return undefined;

  const lines = normalizeLineBreaks(content).split("\n");
  const line = site.range.start.line;
  const what =
    site.kind === "missing"
      ? `the parser expected ${JSON.stringify(site.expected ?? "")} there`
      : "the grammar cannot place the text there";
  let where = "";
  if (baseline !== undefined) {
    const written = writtenSpan(normalizeLineBreaks(baseline).split("\n"), lines);
    where =
      written && line >= written.start && line < written.end
        ? ", inside the lines this patch wrote"
        : ", outside the lines this patch wrote: something the new lines open — a quote, " +
          "a backtick, a comment or a bracket — most likely runs on into it";
  }
  const from = Math.max(0, line - SYNTAX_EXCERPT_LINES);
  const to = Math.min(lines.length, line + SYNTAX_EXCERPT_LINES + 1);
  const excerpt = lines.slice(from, to).map((text, offset) => {
    const number = from + offset;
    const shown =
      text.length > MAX_EXCERPT_LINE_CHARS ? `${text.slice(0, MAX_EXCERPT_LINE_CHARS)}…` : text;
    return `${number === line ? ">" : " "} ${number + 1}\t${shown}`;
  });
  return (
    `The planned result first fails to parse at line ${line + 1}, column ` +
    `${site.range.start.character + 1} (${what})${where}:\n${excerpt.join("\n")}`
  );
}

/**
 * The lines of `after` that differ from `before`, as the span between their
 * common prefix and common suffix. Undefined when the two are identical.
 */
function writtenSpan(
  before: readonly string[],
  after: readonly string[],
): { start: number; end: number } | undefined {
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) {
    prefix += 1;
  }
  if (prefix === before.length && prefix === after.length) return undefined;
  let suffix = 0;
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const writtenEnd = after.length - suffix;
  if (writtenEnd > prefix) return { start: prefix, end: writtenEnd };
  // A pure deletion writes no line; the join it leaves is what may not parse.
  return { start: Math.max(0, prefix - 1), end: Math.min(after.length, prefix + 1) };
}

async function syntaxErrorsFor(
  analyzer: TreeSitterAnalyzer,
  path: string,
  content: string,
): Promise<boolean | undefined> {
  try {
    return (await analyzer.analyze(path, content, { maxSymbols: 1 })).hasErrors;
  } catch {
    // Unsupported extensions and unavailable optional grammar assets must not
    // turn a mechanically valid text patch into a host failure: an unknown
    // result simply leaves this file unchecked.
    return undefined;
  }
}

/**
 * Digest every bounded block that is repeated verbatim immediately after
 * itself.
 */
function adjacentDuplicateBlocks(content: string): Set<string> {
  const lines = normalizeLineBreaks(content).split("\n");
  const duplicates = new Set<string>();
  if (lines.length > MAX_DUPLICATE_SCAN_LINES) return duplicates;
  const maxBlock = Math.min(
    Math.floor(lines.length / 2),
    MAX_DUPLICATE_BLOCK_LINES,
  );
  // Prefix sums of line lengths, so a block's character size is O(1).
  const chars = new Array<number>(lines.length + 1).fill(0);
  for (let index = 0; index < lines.length; index += 1) {
    chars[index + 1] = chars[index]! + lines[index]!.length;
  }

  for (let size = MIN_DUPLICATE_BLOCK_LINES; size <= maxBlock; size += 1) {
    // `run` counts, scanning backwards, how many consecutive lines from `start`
    // equal the line `size` positions later. Reaching `size` therefore means
    // the whole block at `start` is repeated immediately after itself, which
    // costs one string comparison per position instead of a block scan.
    let run = 0;
    for (let start = lines.length - size - 1; start >= 0; start -= 1) {
      run = lines[start] === lines[start + size] ? run + 1 : 0;
      if (run < size) continue;
      if (chars[start + size]! - chars[start]! + size - 1 < MIN_DUPLICATE_BLOCK_CHARS) {
        continue;
      }
      duplicates.add(sha256(lines.slice(start, start + size).join("\n")));
    }
  }
  return duplicates;
}
