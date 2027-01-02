/**
 * Detect a visible answer that is mostly a copy of the model's reasoning.
 *
 * The thresholds are deliberately conservative: a short quotation is normal,
 * and a long answer may quote code that was also discussed while reasoning.
 * Requiring both a substantial answer and a majority of matching 12-word
 * shingles keeps those cases out while catching a generation that simply
 * published its reasoning.
 */

export const MIN_COPIED_ANSWER_CHARS = 1_500;
export const REASONING_COPY_WORD_GROUP = 12;
export const REASONING_COPY_MIN_GROUP_RATIO = 0.6;
export const REASONING_COPY_HISTORY_GENERATIONS = 12;

export interface CopiedReasoningInput {
  answer?: string;
  /** Readable reasoning from the generation being examined. */
  reasoning?: string;
  /** Reasoning from earlier generations of the same human turn, oldest first. */
  previousReasoning?: readonly (string | undefined)[];
  /** The caller supplies this because a tool call makes an answer actionable. */
  hasToolCalls?: boolean;
}

interface AnswerGroup {
  text: string;
  hash: number;
}

const WORD_SEPARATOR = /[^\p{L}\p{N}_]+/u;
const GROUP_HASH_BASE = 1_000_003;

/** Normalize case and punctuation without depending on a locale. */
function words(text: string): string[] {
  return text
    .toLowerCase()
    .split(WORD_SEPARATOR)
    .filter((word) => word.length > 0);
}

/**
 * Code quoted in a final answer is not evidence that the prose is copied.
 * Remove fenced and inline code before applying the additional prose guard.
 */
function withoutCode(text: string): string {
  return text.replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, " ").replace(/`[^`\n]*`/g, " ");
}

function wordHash(word: string, cache: Map<string, number>): number {
  const cached = cache.get(word);
  if (cached !== undefined) return cached;
  let hash = 2_166_136_261;
  for (let index = 0; index < word.length; index += 1) {
    hash = Math.imul(hash ^ word.charCodeAt(index), 16_777_619);
  }
  hash >>>= 0;
  cache.set(word, hash);
  return hash;
}

/** Hash one fixed-size group. Collisions only cause an extra exact comparison. */
function groupHash(hashes: readonly number[], start: number): number {
  let hash = 0;
  for (let offset = 0; offset < REASONING_COPY_WORD_GROUP; offset += 1) {
    hash = (Math.imul(hash, GROUP_HASH_BASE) + hashes[start + offset]!) >>> 0;
  }
  return hash;
}

function answerGroups(answerWords: readonly string[], cache: Map<string, number>): AnswerGroup[] {
  if (answerWords.length < REASONING_COPY_WORD_GROUP) return [];
  const hashes = answerWords.map((word) => wordHash(word, cache));
  const groups: AnswerGroup[] = [];
  for (let start = 0; start <= answerWords.length - REASONING_COPY_WORD_GROUP; start += 1) {
    groups.push({
      text: answerWords.slice(start, start + REASONING_COPY_WORD_GROUP).join(" "),
      hash: groupHash(hashes, start),
    });
  }
  return groups;
}

/**
 * Check the answer groups against reasoning without retaining every reasoning
 * shingle. Hashes reject almost all candidates; exact text comparison makes a
 * hash collision harmless. The fixed group size keeps the scan linear with a
 * small constant, including for reasoning tens of thousands of characters long.
 */
function hasMatchingShare(answer: string, reasoningTexts: readonly string[]): boolean {
  const cache = new Map<string, number>();
  const groups = answerGroups(words(answer), cache);
  if (groups.length === 0) return false;

  const answerHashes = new Set(groups.map((group) => group.hash));
  const indicesByText = new Map<string, number[]>();
  groups.forEach((group, index) => {
    const indices = indicesByText.get(group.text);
    if (indices) indices.push(index);
    else indicesByText.set(group.text, [index]);
  });
  const matched = new Set<number>();
  const required = Math.ceil(groups.length * REASONING_COPY_MIN_GROUP_RATIO);

  for (const reasoning of reasoningTexts) {
    const reasoningWords = words(reasoning);
    if (reasoningWords.length < REASONING_COPY_WORD_GROUP) continue;
    const hashes = reasoningWords.map((word) => wordHash(word, cache));
    for (let start = 0; start <= reasoningWords.length - REASONING_COPY_WORD_GROUP; start += 1) {
      if (!answerHashes.has(groupHash(hashes, start))) continue;
      const text = reasoningWords.slice(start, start + REASONING_COPY_WORD_GROUP).join(" ");
      const indices = indicesByText.get(text);
      if (!indices) continue;
      for (const index of indices) matched.add(index);
      if (matched.size >= required) return true;
    }
  }
  return false;
}

/**
 * Return true only for a long, call-free answer whose words substantially
 * reproduce the current or recent reasoning. The prose guard prevents a
 * legitimate answer that quotes a code block from being rejected merely
 * because that code was mentioned during reasoning.
 */
export function isCopiedReasoningAnswer(input: CopiedReasoningInput): boolean {
  if (input.hasToolCalls) return false;
  const answer = input.answer;
  if (typeof answer !== "string" || answer.length < MIN_COPIED_ANSWER_CHARS) return false;

  const previous = input.previousReasoning?.slice(-REASONING_COPY_HISTORY_GENERATIONS) ?? [];
  const reasoningTexts = [input.reasoning, ...previous].filter(
    (text): text is string => typeof text === "string" && text.length > 0,
  );
  if (reasoningTexts.length === 0 || !hasMatchingShare(answer, reasoningTexts)) return false;

  // Apply the same code removal to both sides, so copied prose on either side
  // of a quoted block still compares equal. A code-only copy needs no prose
  // guard; a substantial original prose section must not be hidden by code.
  const prose = withoutCode(answer);
  if (
    prose !== answer &&
    words(prose).length >= REASONING_COPY_WORD_GROUP &&
    !hasMatchingShare(prose, reasoningTexts.map(withoutCode))
  ) {
    return false;
  }
  return true;
}
