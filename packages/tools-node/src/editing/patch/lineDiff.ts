/**
 * A small, bounded line diff for the host's own messages.
 *
 * Two places need to say how one version of some lines turns into another: a
 * patch that restated its new text as unchanged context (the host can then hand
 * back the marked patch it corresponds to), and a re-read of a file whose
 * earlier copy is still in the conversation (the host can send only what
 * changed). Neither needs a minimal edit script at any price, so this is the
 * plain LCS table over the lines between the common prefix and suffix, refused
 * above a size bound rather than allowed to cost more than the message it
 * serves.
 */

/** One step of the edit script, with 0-based indices into its side(s). */
export type LineEdit =
  | { kind: "equal"; before: number; after: number }
  | { kind: "delete"; before: number }
  | { kind: "insert"; after: number };

/** A run of changes with its surrounding context, in unified-diff terms. */
export interface DiffHunk {
  /** 0-based first line of the hunk in `before`. */
  beforeStart: number;
  beforeLength: number;
  /** 0-based first line of the hunk in `after`. */
  afterStart: number;
  afterLength: number;
  /** " " context, "-" removed, "+" added — as a unified diff spells them. */
  lines: string[];
}

/**
 * Cells of the LCS table beyond which no diff is attempted: 2M cells is 8 MB
 * of Uint32, and a middle that large is not something a message should render
 * line by line anyway.
 */
const MAX_TABLE_CELLS = 2_000_000;

/**
 * The edit script turning `before` into `after`, or undefined when the changed
 * middle is too large to diff within the bound. Deletions come before
 * insertions inside a changed block, which is the order a reader expects
 * (`-old` then `+new`).
 */
export function diffLines(
  before: readonly string[],
  after: readonly string[],
): LineEdit[] | undefined {
  let prefix = 0;
  while (
    prefix < before.length &&
    prefix < after.length &&
    before[prefix] === after[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const rows = before.length - prefix - suffix;
  const columns = after.length - prefix - suffix;
  if (rows * columns > MAX_TABLE_CELLS) return undefined;

  // Suffix-oriented LCS lengths, so the walk below can go front to back.
  const width = columns + 1;
  const table = new Uint32Array((rows + 1) * width);
  for (let row = rows - 1; row >= 0; row -= 1) {
    for (let column = columns - 1; column >= 0; column -= 1) {
      table[row * width + column] =
        before[prefix + row] === after[prefix + column]
          ? table[(row + 1) * width + column + 1]! + 1
          : Math.max(table[(row + 1) * width + column]!, table[row * width + column + 1]!);
    }
  }

  const edits: LineEdit[] = [];
  for (let index = 0; index < prefix; index += 1) {
    edits.push({ kind: "equal", before: index, after: index });
  }
  let row = 0;
  let column = 0;
  while (row < rows && column < columns) {
    if (before[prefix + row] === after[prefix + column]) {
      edits.push({ kind: "equal", before: prefix + row, after: prefix + column });
      row += 1;
      column += 1;
    } else if (table[(row + 1) * width + column]! >= table[row * width + column + 1]!) {
      edits.push({ kind: "delete", before: prefix + row });
      row += 1;
    } else {
      edits.push({ kind: "insert", after: prefix + column });
      column += 1;
    }
  }
  for (; row < rows; row += 1) edits.push({ kind: "delete", before: prefix + row });
  for (; column < columns; column += 1) edits.push({ kind: "insert", after: prefix + column });
  for (let index = 0; index < suffix; index += 1) {
    edits.push({
      kind: "equal",
      before: before.length - suffix + index,
      after: after.length - suffix + index,
    });
  }
  return edits;
}

/**
 * The changes between two versions as hunks carrying `context` unchanged lines
 * on each side. Changes closer than twice the context share one hunk, exactly
 * as in a unified diff. Undefined when `diffLines` refuses the size; an empty
 * array when the two versions are identical.
 */
export function diffHunks(
  before: readonly string[],
  after: readonly string[],
  context = 3,
): DiffHunk[] | undefined {
  const edits = diffLines(before, after);
  if (!edits) return undefined;

  // [start, end) ranges over `edits`, each covering its changes plus context.
  const ranges: Array<[number, number]> = [];
  let index = 0;
  while (index < edits.length) {
    while (index < edits.length && edits[index]!.kind === "equal") index += 1;
    if (index >= edits.length) break;
    const previousEnd = ranges.at(-1)?.[1] ?? 0;
    const start = Math.max(previousEnd, index - context);
    let end = index;
    while (end < edits.length) {
      if (edits[end]!.kind !== "equal") {
        end += 1;
        continue;
      }
      let run = end;
      while (run < edits.length && edits[run]!.kind === "equal") run += 1;
      if (run >= edits.length || run - end > 2 * context) {
        end = Math.min(run, end + context);
        break;
      }
      end = run;
    }
    ranges.push([start, end]);
    index = end;
  }

  const hunks: DiffHunk[] = [];
  let beforeCursor = 0;
  let afterCursor = 0;
  let position = 0;
  const advance = (edit: LineEdit): void => {
    if (edit.kind !== "insert") beforeCursor += 1;
    if (edit.kind !== "delete") afterCursor += 1;
  };
  for (const [start, end] of ranges) {
    for (; position < start; position += 1) advance(edits[position]!);
    const hunk: DiffHunk = {
      beforeStart: beforeCursor,
      beforeLength: 0,
      afterStart: afterCursor,
      afterLength: 0,
      lines: [],
    };
    for (; position < end; position += 1) {
      const edit = edits[position]!;
      if (edit.kind === "equal") {
        hunk.lines.push(` ${before[edit.before]!}`);
        hunk.beforeLength += 1;
        hunk.afterLength += 1;
      } else if (edit.kind === "delete") {
        hunk.lines.push(`-${before[edit.before]!}`);
        hunk.beforeLength += 1;
      } else {
        hunk.lines.push(`+${after[edit.after]!}`);
        hunk.afterLength += 1;
      }
      advance(edit);
    }
    hunks.push(hunk);
  }
  return hunks;
}
