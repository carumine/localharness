/**
 * What the file looks like *after* a successful patch, around the lines that
 * changed.
 *
 * A patch used to report only which paths it touched. A model sending a second
 * hunk into the same file therefore anchored it on the content it remembered
 * from before its own edit — which is how the next INVALID_CONTEXT is produced.
 * Returning the post-edit neighbourhood gives the next hunk a fresh anchor
 * without a re-read.
 *
 * One window per changed region. The first version rendered a single envelope
 * from the first change to the last and, past its cap, omitted the middle: a
 * patch with hunks near the top and bottom of a file lost exactly the
 * neighbourhood of every hunk in between, and those were re-read whole to get
 * it back. Each window now carries only its own lines, numbered.
 */

import { diffHunks } from "./lineDiff.js";
import type { PlannedMutation, StateSnapshots } from "./plan.js";

const CONTEXT_LINES = 2;
/** Per file: enough to re-anchor on, never a whole-file dump. */
const MAX_LINES_PER_FILE = 24;
const MAX_FILES = 3;

function splitLines(content: string): string[] {
  return content.split(/\r\n|\r|\n/);
}

/** A [start, end) span of the post-edit file. */
interface Span {
  start: number;
  end: number;
}

/**
 * The span between the common prefix and the common suffix: the fallback when
 * the changed middle is too large to diff region by region.
 */
function changedSpan(
  before: readonly string[],
  after: readonly string[],
): Span | undefined {
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) {
    prefix += 1;
  }
  if (prefix === before.length && prefix === after.length) return undefined; // identical
  let suffix = 0;
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  return {
    start: Math.max(0, prefix - CONTEXT_LINES),
    end: Math.min(after.length, after.length - suffix + CONTEXT_LINES),
  };
}

/** Each changed region of the post-edit file, context included. */
function changedWindows(before: readonly string[], after: readonly string[]): Span[] {
  const hunks = diffHunks(before, after, CONTEXT_LINES);
  if (hunks === undefined) {
    const span = changedSpan(before, after);
    return span ? [span] : [];
  }
  return hunks.map((hunk) => ({
    start: hunk.afterStart,
    end: hunk.afterStart + hunk.afterLength,
  }));
}

function render(path: string, after: readonly string[], windows: readonly Span[]): string {
  const numbered = (index: number): string => `${index + 1}\t${after[index]}`;
  const [only] = windows;
  if (windows.length === 1 && only!.end - only!.start > MAX_LINES_PER_FILE) {
    // One long window: its two ends are what a following hunk anchors on.
    const half = Math.floor(MAX_LINES_PER_FILE / 2);
    const head = after.slice(only!.start, only!.start + half).map((_, offset) => numbered(only!.start + offset));
    const tailStart = only!.end - half;
    const tail = after.slice(tailStart, only!.end).map((_, offset) => numbered(tailStart + offset));
    return (
      `${path} now reads (${only!.end - only!.start} changed lines, middle omitted):\n` +
      `${head.join("\n")}\n…\n${tail.join("\n")}`
    );
  }

  const body: string[] = [];
  const omitted: string[] = [];
  let shown = 0;
  for (const window of windows) {
    const size = window.end - window.start;
    if (shown > 0 && shown + size > MAX_LINES_PER_FILE) {
      omitted.push(size > 0 ? `${window.start + 1}-${window.end}` : `after ${window.start}`);
      continue;
    }
    if (body.length > 0) body.push("…");
    const end = Math.min(window.end, window.start + MAX_LINES_PER_FILE - shown);
    for (let index = window.start; index < end; index += 1) body.push(numbered(index));
    shown += end - window.start;
  }
  const rest =
    omitted.length > 0
      ? `\n… ${omitted.length} more changed region(s) not shown, at lines ${omitted.join(", ")}`
      : "";
  return `${path} now reads:\n${body.join("\n")}${rest}`;
}

/** One block per updated file whose content actually changed. */
export function changedRegions(
  mutations: readonly PlannedMutation[],
  before: StateSnapshots,
): string[] {
  const blocks: string[] = [];
  for (const mutation of mutations) {
    if (blocks.length >= MAX_FILES) break;
    if (mutation.operation.type !== "update" || mutation.newContent === undefined) continue;
    const previous = before.get(mutation.sourcePath)?.state;
    if (previous?.kind !== "file" || previous.content === undefined) continue;
    const after = splitLines(mutation.newContent);
    const windows = changedWindows(splitLines(previous.content), after);
    if (windows.length === 0) continue;
    blocks.push(render(mutation.destinationPath, after, windows));
  }
  return blocks;
}
