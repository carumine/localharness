/**
 * Deterministic synthetic sources for the Tree-sitter benchmark. Everything
 * is generated in memory: the benchmark never traverses the repository or
 * reads user files (workspaceFilesScanned stays 0 by construction).
 */

const GENERATORS = {
  typescript: (index) =>
    `export function value${index}(input: number): number { return input + ${index}; }`,
  javascript: (index) => `function value${index}(input) { return input + ${index}; }`,
  python: (index) => `def value_${index}(input):\n    return input + ${index}`,
};

export const CORPUS_KINDS = Object.keys(GENERATORS);

/**
 * Build a source of at least targetChars characters. Pure and deterministic:
 * the same (kind, targetChars) pair always yields the identical string.
 */
export function generateSource(kind, targetChars) {
  const generator = GENERATORS[kind];
  if (!generator) {
    throw new Error(`Unknown corpus kind: ${kind}`);
  }
  if (!Number.isInteger(targetChars) || targetChars <= 0) {
    throw new Error(`targetChars must be a positive integer, got ${targetChars}`);
  }
  const lines = [];
  let length = 0;
  let index = 0;
  while (length < targetChars) {
    const line = generator(index);
    // +1 accounts for the "\n" join separator of every line after the first.
    length += line.length + (index > 0 ? 1 : 0);
    lines.push(line);
    index += 1;
  }
  return lines.join("\n");
}
