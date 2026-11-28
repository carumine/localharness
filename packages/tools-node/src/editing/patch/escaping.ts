/**
 * A hunk that fails only because its text was escaped like a string literal.
 *
 * The patch travels inside a JSON tool argument, and a model that loses track
 * of which layer it is writing escapes the patch text a second time: `"`
 * becomes `\"`, `\` becomes `\\`. The hunk then describes lines the file does
 * not have. The generic answer — here is the nearest region, copy it — did not
 * reach the cause: in one session a local model sent the same
 * `case \"verbose\":` hunk against `commands.ts` six times in a row, each time
 * told where the closest lines were, never told what was wrong with its own.
 *
 * This names the cause instead. It repairs nothing: the escaped text could be
 * what the model means in the lines it adds, and guessing that silently is the
 * kind of edit this tool exists to refuse. It only says which escape made the
 * hunk miss, so the next attempt can be right.
 */

interface Unescape {
  /** What the hunk wrote, as the model will recognise it. */
  written: string;
  /** What the file has in its place. */
  file: string;
  apply(line: string): string;
}

const UNESCAPES: readonly Unescape[] = [
  { written: '\\"', file: '"', apply: (line) => line.replaceAll('\\"', '"') },
  { written: "\\'", file: "'", apply: (line) => line.replaceAll("\\'", "'") },
  { written: "\\\\", file: "\\", apply: (line) => line.replaceAll("\\\\", "\\") },
];

/**
 * If undoing one layer of escaping makes `oldLines` occur in the file, the
 * sentence that says so; otherwise undefined. `occurs` is the matcher's own
 * test, so "occurs" means exactly what a successful hunk would have meant.
 */
export function escapingDiagnosis(
  oldLines: readonly string[],
  occurs: (pattern: readonly string[]) => boolean,
): string | undefined {
  const applicable = UNESCAPES.filter((rule) =>
    oldLines.some((line) => line.includes(rule.written)),
  );
  if (applicable.length === 0) return undefined;
  // Each escape alone first, then all of them together: a hunk escaped twice
  // over usually carries both `\"` and `\\`.
  const attempts = [...applicable.map((rule) => [rule]), applicable];
  for (const attempt of attempts) {
    const unescaped = oldLines.map((line) =>
      attempt.reduce((current, rule) => rule.apply(current), line),
    );
    if (!occurs(unescaped)) continue;
    const pairs = attempt.map((rule) => `\`${rule.written}\` where the file has \`${rule.file}\``);
    return (
      `Those lines are in the file once their escaping is undone: the hunk writes ${pairs.join(" and ")}. ` +
      "Patch text is literal, not a string literal: write every removed, context and added line " +
      "exactly as it appears in the file, with no backslash escaping."
    );
  }
  return undefined;
}
