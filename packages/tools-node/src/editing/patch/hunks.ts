/**
 * Applying hunks to file text: locating each hunk by content and rebuilding the
 * file around the results. Everything here is pure string algebra — no
 * filesystem — so the planner can compute a complete new file and validate it
 * before any write happens.
 */

import { ToolArgumentError } from "../../common.js";
import { escapingDiagnosis } from "./escaping.js";
import { diffLines, type LineEdit } from "./lineDiff.js";

/** One replacement: the lines expected in the file and the lines that take their place. */
export interface UpdateChunk {
  context?: string;
  oldLines: string[];
  newLines: string[];
  endOfFile: boolean;
}

interface SourceLines {
  lines: string[];
  /** Terminator that followed each line ("" only for a last line without one). */
  terminators: string[];
  /** Terminator given to lines the patch appends past the end of the file. */
  fill: string;
  /**
   * How the file itself ends, "" for a file with no final newline. This is a
   * property of the file rather than of whichever line happens to be last, so
   * it survives a patch that replaces or appends past that line.
   */
  final: string;
}

interface Replacement {
  start: number;
  oldLength: number;
  newLines: string[];
}

/**
 * Where a hunk matched, plus the indentation that has to be put back on the
 * lines it inserts. `indent` is empty unless the indentation-insensitive tier
 * was the one that matched.
 */
export type Located =
  | { status: "found"; index: number; indent: string }
  | { status: "missing" }
  | { status: "ambiguous"; count: number };

/** Codex-compatible tiers: exact, trailing-space-blind, indentation-blind. */
const COMPARISONS: ReadonlyArray<(left: string, right: string) => boolean> = [
  (left, right) => left === right,
  (left, right) => left.trimEnd() === right.trimEnd(),
  (left, right) => left.trim() === right.trim(),
];

export function applyUpdateChunks(
  content: string,
  chunks: readonly UpdateChunk[],
  path: string,
  /** Collects anything the matcher had to relax, so the outcome can say so. */
  repairs?: string[],
): string {
  const source = splitSourceLines(content);
  const { lines } = source;
  const replacements: Replacement[] = [];
  let cursor = 0;
  // Whether anything has fixed a position in the file yet. A hunk that only
  // adds lines has no text of its own to match against, so it depends on an
  // anchor from its @@ context or from the hunk before it; with neither, the
  // end of the file is the only defensible place left for it.
  let anchored = false;

  for (const chunk of chunks) {
    if (chunk.context !== undefined) {
      const context = locate(lines, [chunk.context], cursor, false);
      if (context.status !== "found") {
        throw new ToolArgumentError(
          "INVALID_CONTEXT",
          `failed to find context "${chunk.context}" in ${path}`,
        );
      }
      cursor = context.index + 1;
      anchored = true;
    }

    if (chunk.oldLines.length === 0) {
      if (chunk.newLines.length === 0) continue;
      replacements.push({
        start: anchored && !chunk.endOfFile ? cursor : lines.length,
        oldLength: 0,
        newLines: chunk.newLines,
      });
      continue;
    }

    const found = locateHunk(lines, chunk, cursor, path, repairs);
    replacements.push(found);
    cursor = found.start + found.oldLength;
    anchored = true;
  }

  return rebuild(source, replacements, path);
}

/**
 * Match one hunk's removed and context lines against the file. A hunk whose
 * last line is empty is retried without it, because local models routinely
 * append a blank line the file does not have; and, as a last resort, the whole
 * hunk is retried ignoring blank lines the file has and the hunk omits.
 */
function locateHunk(
  lines: readonly string[],
  chunk: UpdateChunk,
  cursor: number,
  path: string,
  repairs?: string[],
): Replacement {
  const attempts: Array<[string[], string[]]> = [[chunk.oldLines, chunk.newLines]];
  if (chunk.oldLines.at(-1) === "") {
    attempts.push([
      chunk.oldLines.slice(0, -1),
      chunk.newLines.at(-1) === "" ? chunk.newLines.slice(0, -1) : chunk.newLines,
    ]);
  }

  let ambiguous: Extract<Located, { status: "ambiguous" }> | undefined;
  for (const [oldLines, newLines] of attempts) {
    const found = locate(lines, oldLines, cursor, chunk.endOfFile);
    if (found.status === "found") {
      return {
        start: found.index,
        oldLength: oldLines.length,
        newLines: reindent(newLines, found.indent),
      };
    }
    if (found.status === "ambiguous") ambiguous = found;
  }

  // Last resort before failing: the file has a blank line the hunk left out.
  // Measured on a large Java repair, where a hunk differed from the
  // file by exactly one empty line and cost two rejected patches and five
  // re-reads. Only a UNIQUE match is accepted — guessing between candidates
  // would be worse than the rejection it replaces.
  if (!ambiguous) {
    const relaxed = locateIgnoringBlankLines(lines, chunk.oldLines, cursor);
    if (relaxed) {
      // The path only: the reporter aggregates, so three hunks recovered in
      // the same file do not repeat one long path three times.
      repairs?.push(path);
      return {
        start: relaxed.start,
        oldLength: relaxed.oldLength,
        newLines: chunk.newLines,
      };
    }
  }

  // Before the nearest region, the one mistake it cannot explain: a hunk that
  // misses only because its text was escaped like a string literal.
  const escaping = ambiguous
    ? undefined
    : escapingDiagnosis(chunk.oldLines, (pattern) => locate(lines, pattern, 0, false).status !== "missing");
  throw new ToolArgumentError(
    "INVALID_CONTEXT",
    `failed to find expected lines in ${path}${quotedHunk(chunk.oldLines)}\n` +
      "No file was changed. " +
      (ambiguous
        ? `Those lines occur ${ambiguous.count} times earlier in the file than the ` +
          "previous hunk, so the intended one cannot be identified. Send the hunks in " +
          "the order they appear in the file, or add unique surrounding context."
        : "The patch grammar itself was accepted. " +
          (escaping ? `${escaping} ` : "") +
          missDiagnosis(lines, chunk.oldLines)),
  );
}

/**
 * Hunks up to this many lines are answered the way they always were: the hunk
 * quoted back, then the closest region in full. Both are short, and the region
 * can be copied as it stands.
 */
const FULL_REPORT_MAX_HUNK_LINES = 12;
/** Lines of a long hunk quoted to identify it. */
const LONG_HUNK_QUOTED_LINES = 3;
/** Past this many differing places a list is no shorter than the region. */
const MAX_LISTED_DIFFERENCES = 8;
/** Lines of the closest region shown for a long hunk that cannot be itemized. */
const MAX_REGION_LINES_FOR_LONG_HUNK = 30;
/** A hunk restating at least this share of the file is a rewrite, not an edit. */
const WHOLE_FILE_SHARE = 0.6;
const MAX_QUOTED_LINE_CHARS = 200;

function clipLine(line: string): string {
  return line.length > MAX_QUOTED_LINE_CHARS ? `${line.slice(0, MAX_QUOTED_LINE_CHARS)}…` : line;
}

/** The hunk as the failure names it: whole when short, its opening when long. */
function quotedHunk(oldLines: readonly string[]): string {
  if (oldLines.length <= FULL_REPORT_MAX_HUNK_LINES) return `:\n${oldLines.join("\n")}`;
  const opening = oldLines.slice(0, LONG_HUNK_QUOTED_LINES).map(clipLine).join("\n");
  return ` — a hunk of ${oldLines.length} lines that begins:\n${opening}\n...`;
}

/**
 * What to tell the model about a hunk that matched nowhere.
 *
 * For a short hunk, the closest region in full. For a long one that would be
 * the problem rather than the answer: in one session a 65-line hunk that was
 * wrong in ONE line came back as its own 65 lines followed by the 65 nearest
 * lines of the file. The model did not find the line that differed, blamed
 * line endings, and deleted and re-added the whole file. So a long hunk is
 * told only where it departs from the file, each place with the file's own
 * text to copy — and, when it restates most of the file, to send less.
 */
function missDiagnosis(lines: readonly string[], pattern: readonly string[]): string {
  if (pattern.length <= FULL_REPORT_MAX_HUNK_LINES) {
    return (
      nearestRegion(lines, pattern) +
      " Copy those current lines verbatim into the hunk — you do not need to re-read the file."
    );
  }
  const advice =
    pattern.length >= lines.length * WHOLE_FILE_SHARE
      ? ` This hunk restates ${pattern.length} of the file's ${lines.length} lines: send small ` +
        "hunks instead, two or three unchanged lines around each change, so that one wrong " +
        "line cannot fail the whole edit."
      : " Prefer several small hunks, two or three unchanged lines around each change, over one long one.";
  if (lines.length === 0) return "The file is empty.";
  const at = nearestStart(lines, pattern);
  if (at === undefined) {
    return `No region of ${lines.length} line(s) resembles it; the hunk may target the wrong file.${advice}`;
  }
  const width = Math.min(pattern.length, lines.length);
  const departures = regionDepartures(lines, pattern, at, width);
  if (departures && departures.places.length <= MAX_LISTED_DIFFERENCES) {
    const { first, last, matched, places } = departures;
    return (
      `The closest region is lines ${first + 1}-${last + 1}: ${matched} of the hunk's ` +
      `${pattern.length} lines match it, and it departs from the file in ${places.length} ` +
      `place(s). Each is shown with the file's current line, numbered:\n${places.join("\n")}\n` +
      "Correct only those lines of the hunk, copying the file's text; the rest already " +
      `matches and you do not need to re-read the file.${advice}`
    );
  }
  const shown = Math.min(width, MAX_REGION_LINES_FOR_LONG_HUNK);
  return (
    renderRegion(lines, at, shown).trimEnd() +
    (shown < width
      ? `\n[... ${width - shown} more line(s) of the region not shown; read them with read_file ` +
        `start_line/end_line if the hunk needs them]`
      : "") +
    `\nThe hunk differs from that region in too many places to list.${advice}`
  );
}

/** File lines read either side of the nearest window when aligning a hunk. */
const ALIGNMENT_SLACK_LINES = 6;

/**
 * Align a hunk with the region nearest to it and describe every place where
 * the two part ways. Lines are compared as the matcher's most tolerant tier
 * compares them — ignoring indentation — so only differences that really made
 * the hunk miss are reported. Undefined when the two share nothing to align on.
 */
function regionDepartures(
  lines: readonly string[],
  pattern: readonly string[],
  at: number,
  width: number,
): { first: number; last: number; matched: number; places: string[] } | undefined {
  const from = Math.max(0, at - ALIGNMENT_SLACK_LINES);
  const to = Math.min(lines.length, at + width + ALIGNMENT_SLACK_LINES);
  const region = lines.slice(from, to);
  const edits = diffLines(
    pattern.map((line) => line.trim()),
    region.map((line) => line.trim()),
  );
  if (!edits) return undefined;
  const firstEqual = edits.findIndex((edit) => edit.kind === "equal");
  if (firstEqual < 0) return undefined;
  let lastEqual = edits.length - 1;
  while (edits[lastEqual]!.kind !== "equal") lastEqual -= 1;

  const places: string[] = [];
  const fileLine = (index: number): string => `${from + index + 1}\t${clipLine(region[index]!)}`;
  /** One block of the hunk's own lines against the file lines standing there. */
  const block = (hunkLines: number[], fileLines: number[], before: number): void => {
    const paired = Math.min(hunkLines.length, fileLines.length);
    for (let index = 0; index < paired; index += 1) {
      places.push(
        `${fileLine(fileLines[index]!)}\n   the hunk has: ${clipLine(pattern[hunkLines[index]!]!)}`,
      );
    }
    for (const index of fileLines.slice(paired)) {
      places.push(`${fileLine(index)}\n   the hunk has no such line here.`);
    }
    for (const index of hunkLines.slice(paired)) {
      places.push(
        `after line ${from + before + 1} the file has no line for the hunk's: ` +
          clipLine(pattern[index]!),
      );
    }
  };

  // Before the first match, the hunk's lines pair with the file lines just
  // above it; what the file has further up is only the slack that was read.
  const leading = edits.slice(0, firstEqual);
  const leadingHunk = leading.flatMap((edit) => (edit.kind === "delete" ? [edit.before] : []));
  const leadingFile = leading.flatMap((edit) => (edit.kind === "insert" ? [edit.after] : []));
  const firstMatch = edits[firstEqual] as Extract<LineEdit, { kind: "equal" }>;
  block(
    leadingHunk,
    leadingHunk.length === 0 ? [] : leadingFile.slice(-leadingHunk.length),
    firstMatch.after - 1,
  );

  let matched = 0;
  let pendingHunk: number[] = [];
  let pendingFile: number[] = [];
  let lastMatch = firstMatch.after;
  for (const edit of edits.slice(firstEqual, lastEqual + 1)) {
    if (edit.kind === "delete") pendingHunk.push(edit.before);
    else if (edit.kind === "insert") pendingFile.push(edit.after);
    else {
      block(pendingHunk, pendingFile, lastMatch);
      pendingHunk = [];
      pendingFile = [];
      matched += 1;
      lastMatch = edit.after;
    }
  }

  const trailing = edits.slice(lastEqual + 1);
  const trailingHunk = trailing.flatMap((edit) => (edit.kind === "delete" ? [edit.before] : []));
  const trailingFile = trailing.flatMap((edit) => (edit.kind === "insert" ? [edit.after] : []));
  block(trailingHunk, trailingFile.slice(0, trailingHunk.length), lastMatch);

  const paired = Math.min(leadingHunk.length, leadingFile.length);
  const pairedAfter = Math.min(trailingHunk.length, trailingFile.length);
  return {
    first: from + firstMatch.after - paired,
    last: from + lastMatch + pairedAfter,
    matched,
    places,
  };
}

/**
 * Find the hunk's lines in the file while stepping over blank lines the hunk
 * does not carry, and report the span that actually has to be replaced.
 *
 * Deliberately narrow. Comparison stays trailing-space-blind rather than
 * indentation-blind, so this recovers a missing empty line and nothing else,
 * and a match is returned only when it is the single one in the file: an
 * ambiguous relaxation would silently edit the wrong region, which is worse
 * than the rejection it is meant to replace.
 */
function locateIgnoringBlankLines(
  lines: readonly string[],
  oldLines: readonly string[],
  cursor: number,
): { start: number; oldLength: number; blanks: number } | undefined {
  const wanted = oldLines.filter((line) => line.trim() !== "");
  // Nothing to pin a position with: an all-blank hunk would match anywhere.
  if (wanted.length === 0) return undefined;

  let match: { start: number; oldLength: number; blanks: number } | undefined;
  for (let start = cursor; start < lines.length; start += 1) {
    if (lines[start].trim() === "") continue;
    let index = start;
    let matched = 0;
    let blanks = 0;
    while (index < lines.length && matched < wanted.length) {
      if (lines[index].trim() === "") {
        blanks += 1;
        index += 1;
        continue;
      }
      if (lines[index].trimEnd() !== wanted[matched].trimEnd()) break;
      matched += 1;
      index += 1;
    }
    if (matched < wanted.length) continue;
    // Without an absorbed blank line the exact tiers would already have matched.
    if (blanks === 0) continue;
    if (match) return undefined;
    match = { start, oldLength: index - start, blanks };
  }
  return match;
}

/** Context lines shown either side of the closest region when a hunk misses. */
const NEAREST_CONTEXT_LINES = 3;
/** Mean per-line similarity below which a region is not worth showing. */
const NEAREST_MIN_SIMILARITY = 0.3;

/**
 * Cheap line similarity in [0, 1] from the shared prefix and suffix. The typical
 * miss is a line the model got *almost* right ("findById(id)" for "find(id)"),
 * which exact comparison scores as zero — so ranking regions by equality finds
 * nothing and the model is told to look elsewhere.
 */
function lineSimilarity(left: string, right: string): number {
  const a = left.trim();
  const b = right.trim();
  if (a === b) return 1;
  if (a === "" || b === "") return 0;
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  return (prefix + suffix) / Math.max(a.length, b.length);
}

/**
 * The region of the file that most resembles the hunk that failed to match,
 * rendered with 1-based line numbers.
 *
 * A bare "re-read that region" costs a full read_file round-trip before the
 * model can retry, and one benchmark campaign rejected roughly one edit
 * attempt in three this way. Carrying the current lines in the failure itself
 * turns fail -> read -> patch into fail -> patch.
 */
export function nearestRegion(
  lines: readonly string[],
  pattern: readonly string[],
): string {
  if (lines.length === 0) return "The file is empty.";
  const at = nearestStart(lines, pattern);
  return at === undefined
    ? `No region of ${lines.length} line(s) resembles it; the hunk may target the wrong file.`
    : renderRegion(lines, at, Math.min(pattern.length, lines.length));
}

/**
 * The file index where the hunk's first line would sit in the region that most
 * resembles it, or undefined when nothing in the file does.
 */
function nearestStart(
  lines: readonly string[],
  pattern: readonly string[],
): number | undefined {
  const width = Math.min(pattern.length, lines.length);
  // A pattern line that occurs once in the file pins the region outright, and
  // beats any averaged score. Observed on a by-id.yml whose get: and delete:
  // blocks share every line except the first and the operationId: a mean over
  // twenty lines is dominated by the shared boilerplate and confidently points
  // at the wrong section, while "operationId: deleteX" names it exactly.
  const landmark = landmarkStart(lines, pattern);
  if (landmark !== undefined) return landmark;

  const frequency = new Map<string, number>();
  for (const line of lines) {
    const key = line.trim();
    frequency.set(key, (frequency.get(key) ?? 0) + 1);
  }
  const weights = pattern
    .slice(0, width)
    .map((line) => 1 / (1 + (frequency.get(line.trim()) ?? 0)));
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);

  let bestIndex = 0;
  let bestScore = -1;
  for (let index = 0; index + width <= lines.length; index += 1) {
    let score = 0;
    for (let offset = 0; offset < width; offset += 1) {
      score += weights[offset]! * lineSimilarity(lines[index + offset]!, pattern[offset]!);
    }
    if (score > bestScore) {
      bestScore = score;
      bestIndex = index;
    }
  }
  return totalWeight === 0 || bestScore / totalWeight < NEAREST_MIN_SIMILARITY
    ? undefined
    : bestIndex;
}

/** Highest occurrence count that still makes a line a usable landmark. */
const LANDMARK_MAX_OCCURRENCES = 3;

/**
 * Where the hunk's most distinctive line puts it. Rarest wins; among equally
 * rare lines the longest is the most specific. The returned index is the file
 * position the hunk's first line would occupy, so the rendered window frames
 * the whole hunk rather than starting at the landmark.
 */
function landmarkStart(
  lines: readonly string[],
  pattern: readonly string[],
): number | undefined {
  const positions = new Map<string, number[]>();
  lines.forEach((line, index) => {
    const key = line.trim();
    const hits = positions.get(key);
    if (hits) hits.push(index);
    else positions.set(key, [index]);
  });

  let best: { count: number; length: number; index: number; offset: number } | undefined;
  for (const [offset, line] of pattern.entries()) {
    const key = line.trim();
    if (key === "") continue;
    const hits = positions.get(key);
    if (!hits || hits.length > LANDMARK_MAX_OCCURRENCES) continue;
    const candidate = { count: hits.length, length: key.length, index: hits[0]!, offset };
    if (
      !best ||
      candidate.count < best.count ||
      (candidate.count === best.count && candidate.length > best.length)
    ) {
      best = candidate;
    }
  }
  return best === undefined ? undefined : Math.max(0, best.index - best.offset);
}

function renderRegion(lines: readonly string[], at: number, width: number): string {
  const start = Math.max(0, at - NEAREST_CONTEXT_LINES);
  const end = Math.min(lines.length, at + width + NEAREST_CONTEXT_LINES);
  const region = lines.slice(start, end);
  const numbered = region
    .map((line, offset) => `${start + offset + 1}\t${line}`)
    .join("\n");
  const delimiterCounts = region
    .map((line, offset) => delimiterCount(line, start + offset + 1))
    .filter((value): value is string => value !== undefined);
  const delimiterHint = delimiterCounts.length
    ? `Delimiter counts (annotations only, not file content): ${delimiterCounts.join(", ")}.\n`
    : "";
  return (
    `The closest region is lines ${start + 1}-${end}:\n${numbered}\n` +
    delimiterHint
  );
}

/**
 * Repeated Markdown fences are visually ambiguous to a model: the live Qwen
 * incident repeatedly read five backticks as six even after receiving the
 * exact current lines. Keep the copyable region untouched and state the count
 * separately, so strict matching stays strict and the retry need not guess.
 */
function delimiterCount(line: string, lineNumber: number): string | undefined {
  const delimiter = line.trim().match(/^(`{3,}|~{3,})$/)?.[1];
  if (!delimiter) return undefined;
  const name = delimiter[0] === "`" ? "backticks" : "tildes";
  return `line ${lineNumber} has exactly ${delimiter.length} ${name}`;
}

/**
 * Find `pattern` in `lines`. The three comparison tiers are tried in order and
 * inside a tier the first match at or after `from` wins, which is what keeps
 * hunks applying in file order.
 *
 * Only when a tier finds nothing forward is an earlier position accepted, so a
 * hunk sent out of order still applies. That fallback insists on the match
 * being the file's only one: choosing between equally plausible sites is
 * exactly the silent mis-edit this function exists to prevent.
 */
function locate(
  lines: readonly string[],
  pattern: readonly string[],
  from: number,
  endOfFile: boolean,
): Located {
  if (pattern.length > lines.length) return { status: "missing" };
  const last = lines.length - pattern.length;
  if (pattern.length === 0) return { status: "found", index: from, indent: "" };

  let ambiguous = 0;
  for (const equal of COMPARISONS) {
    // Ordered hunks are the overwhelmingly common case. Search the part of the
    // file that follows the previous hunk first instead of re-walking its whole
    // prefix for every chunk. Only pay for the earlier scan when the model sent
    // hunks out of order and no forward match exists.
    if (!endOfFile) {
      for (let index = Math.min(from, last + 1); index <= last; index += 1) {
        if (pattern.every((line, offset) => equal(lines[index + offset]!, line))) {
          return found(lines, pattern, index);
        }
      }
    } else if (
      pattern.every((line, offset) => equal(lines[last + offset]!, line)) &&
      last >= from
    ) {
      return found(lines, pattern, last);
    }

    const earlier: number[] = [];
    const earlierEnd = Math.min(from, last + 1);
    for (
      let index = endOfFile ? last : 0;
      index < earlierEnd;
      index += 1
    ) {
      if (!pattern.every((line, offset) => equal(lines[index + offset]!, line))) {
        continue;
      }
      earlier.push(index);
    }
    if (earlier.length === 1) return found(lines, pattern, earlier[0]!);
    ambiguous = Math.max(ambiguous, earlier.length);
  }
  return ambiguous > 1 ? { status: "ambiguous", count: ambiguous } : { status: "missing" };
}

function found(
  lines: readonly string[],
  pattern: readonly string[],
  index: number,
): Located {
  return {
    status: "found",
    index,
    indent: indentDelta(lines[index]!, pattern[0]!),
  };
}

/**
 * Indentation the file carries in front of a pattern line. Only the
 * indentation-blind tier can return anything here, and only when the model
 * dropped leading whitespace rather than rewriting it — without this, a hunk
 * matched on trimmed text would insert its lines at the model's own column.
 */
function indentDelta(fileLine: string, patternLine: string): string {
  const fileIndent = leadingWhitespace(fileLine);
  const patternIndent = leadingWhitespace(patternLine);
  return fileIndent.endsWith(patternIndent)
    ? fileIndent.slice(0, fileIndent.length - patternIndent.length)
    : "";
}

function leadingWhitespace(line: string): string {
  return line.slice(0, line.length - line.trimStart().length);
}

/** Blank lines are left alone so restored indentation cannot become trailing space. */
function reindent(lines: readonly string[], indent: string): string[] {
  return indent === ""
    ? [...lines]
    : lines.map((line) => (line === "" ? line : `${indent}${line}`));
}

/**
 * Where `pattern` sits in the file, found with the same tiers and the same
 * uniqueness rule a hunk is applied with — so a diagnosis never names a
 * position the apply path itself would not have chosen.
 */
export function locateLines(
  lines: readonly string[],
  pattern: readonly string[],
): Located {
  return locate(lines, pattern, 0, false);
}

/** The file's lines without their terminators, split as a hunk sees them. */
export function fileLines(content: string): string[] {
  return splitSourceLines(content).lines;
}

/**
 * Split into lines while remembering each line's own terminator, so every line
 * the patch does not touch stays byte-identical even in a file with mixed or
 * non-LF endings.
 */
function splitSourceLines(content: string): SourceLines {
  const lines: string[] = [];
  const terminators: string[] = [];
  const breaks = /\r\n|\r|\n/g;
  let start = 0;
  for (let match = breaks.exec(content); match; match = breaks.exec(content)) {
    lines.push(content.slice(start, match.index));
    terminators.push(match[0]);
    start = breaks.lastIndex;
  }
  if (start < content.length) {
    lines.push(content.slice(start));
    terminators.push("");
  }
  const fill = terminators.includes("\r\n") ? "\r\n" : "\n";
  return { lines, terminators, fill, final: terminators.at(-1) ?? fill };
}

/**
 * Rebuild the file front to back, so hunks that arrived out of order still
 * come out in file order. Overlapping hunks are refused rather than spliced
 * over each other, and inserted lines inherit the terminator of the region
 * they replace.
 */
function rebuild(
  source: SourceLines,
  replacements: readonly Replacement[],
  path: string,
): string {
  const outLines: string[] = [];
  const outTerminators: string[] = [];
  const copy = (index: number): void => {
    outLines.push(source.lines[index]!);
    outTerminators.push(source.terminators[index]!);
  };

  let cursor = 0;
  for (const replacement of [...replacements].sort((a, b) => a.start - b.start)) {
    if (replacement.start < cursor) {
      throw new ToolArgumentError(
        "OVERLAPPING_HUNKS",
        `two hunks of the patch change the same lines of ${path}; no file was changed`,
      );
    }
    for (; cursor < replacement.start; cursor += 1) copy(cursor);
    const terminator = source.terminators[replacement.start] ?? source.fill;
    for (const line of replacement.newLines) {
      outLines.push(line);
      outTerminators.push(terminator);
    }
    cursor += replacement.oldLength;
  }
  for (; cursor < source.lines.length; cursor += 1) copy(cursor);

  if (outTerminators.length > 0) {
    // An inherited "" only ever belonged to the old last line, so any interior
    // one is a line the patch appended past and now needs a real break.
    for (let index = 0; index < outTerminators.length - 1; index += 1) {
      if (outTerminators[index] === "") outTerminators[index] = source.fill;
    }
    outTerminators[outTerminators.length - 1] = source.final;
  }
  return outLines.map((line, index) => line + outTerminators[index]!).join("");
}
