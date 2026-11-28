/**
 * What an answer sounds like: Markdown rewritten into prose a voice can say.
 *
 * A transcript is already prose; an answer is Markdown, and Markdown read aloud
 * is a list of punctuation. The rule for what a voice may say lives here, in
 * one pure module, because two voices use it: the host's speech route, which
 * hands the result to the profile's synthesiser, and the page, which hands it
 * to a voice installed on the device when the profile has no synthesiser. One
 * rule, tested once, whichever voice ends up reading.
 *
 * The placeholders — what a code block or a table becomes — are in the
 * language of the voice. An Italian voice announcing "there is a code block in
 * the chat" in the middle of an Italian answer is exactly the kind of glitch
 * that makes a voice feel broken.
 */

export type SpeakableLocale = "en" | "it";

interface Placeholders {
  code: string;
  table: string;
  image: string;
  link: string;
  tail: string;
}

const PLACEHOLDERS: Record<SpeakableLocale, Placeholders> = {
  en: {
    code: "(there is a code block in the chat)",
    table: "(there is a table in the chat)",
    image: "(there is an image in the chat)",
    link: "a link",
    tail: " The rest is in the chat.",
  },
  it: {
    code: "(c'è un blocco di codice nella chat)",
    table: "(c'è una tabella nella chat)",
    image: "(c'è un'immagine nella chat)",
    link: "un link",
    tail: " Il resto è nella chat.",
  },
};

/** Whether a string names a language this module has placeholders for. */
export function speakableLocale(value: unknown): SpeakableLocale {
  return value === "it" ? "it" : "en";
}

/**
 * Pictographs, and the invisible characters that compose them.
 *
 * Removed rather than transliterated because a synthesiser does not skip what
 * it cannot say: it spells it, or it announces "grinning face", in the middle of
 * a sentence about a build that failed.
 */
const EMOJI = /\p{Extended_Pictographic}|\p{Emoji_Modifier}|‍|︎|️/gu;

/** The row of dashes and pipes that makes a block of text a table. */
const TABLE_SEPARATOR = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

/**
 * Turn an answer written to be read into one written to be heard.
 *
 * Returns `undefined` rather than an empty string when nothing survives, and
 * that is the whole contract: an answer made only of a code block has nothing to
 * say, and the caller must be able to tell that from "say nothing". It becomes a
 * 204, not a request for silence and not an error.
 *
 * The order of the rewrites is the part that matters. Fences go first, because
 * code is the one place where a pipe, an asterisk or a hash is itself and not
 * markup; tables go next, for the same reason; only then is the prose that
 * remains stripped of the characters that formatted it.
 */
export function speakableText(
  markdown: string,
  maxChars: number,
  locale: SpeakableLocale = "en",
): string | undefined {
  const words = PLACEHOLDERS[locale];
  const withoutCode = markdown.replace(/```[\s\S]*?(?:```|$)/g, words.code);
  // Display math is dropped: LaTeX read aloud is a string of symbol names. Only
  // closed formulas go, and `$$` only at the start of a line, so a price or a
  // stray bracket in prose cannot swallow the rest of the answer.
  const withoutMath = withoutCode
    .replace(/^[ \t]*\$\$[\s\S]*?\$\$[ \t]*$/gm, "")
    .replace(/\\\[[\s\S]*?\\\]/g, "");
  const withoutTables = stripTables(withoutMath.split("\n"), words.table).join("\n");
  const spoken = normalizeWhitespace(stripInlineMarkup(withoutTables, words));
  // Punctuation alone is not something to say: a synthesiser handed "." answers
  // with a click of silence that sounds like a fault.
  if (!/[\p{L}\p{N}]/u.test(spoken)) return undefined;
  return cutToLength(spoken, maxChars, words.tail);
}

/**
 * Split speech into sentences short enough for any synthesiser.
 *
 * Browser voices in particular stop, or go silent, part-way through a long
 * utterance; queueing one sentence at a time avoids that and lets Stop act
 * between sentences. A sentence longer than `maxChars` is split again on the
 * last space that fits, never inside a word.
 */
export function speechChunks(text: string, maxChars = 220): string[] {
  const sentences = text.match(/[^.!?…]+(?:[.!?…]+["'»)]*|$)\s*/g) ?? [text];
  const chunks: string[] = [];
  let current = "";
  for (const sentence of sentences) {
    const piece = sentence.trim();
    if (piece === "") continue;
    if (current !== "" && current.length + 1 + piece.length <= maxChars) {
      current = `${current} ${piece}`;
      continue;
    }
    if (current !== "") chunks.push(current);
    current = piece;
    while (current.length > maxChars) {
      const space = current.lastIndexOf(" ", maxChars);
      const cut = space > 0 ? space : maxChars;
      chunks.push(current.slice(0, cut).trim());
      current = current.slice(cut).trim();
    }
  }
  if (current !== "") chunks.push(current);
  return chunks;
}

/**
 * Replace a run of table rows with the statement that there was one.
 *
 * A table is recognised by its separator row rather than by its pipes, because
 * pipes alone are also how a shell command or a sentence with a vertical bar
 * looks. The header above the separator and every pipe-carrying line below it
 * are one table, and all of it is unreadable aloud: "column one, column two,
 * column three" repeated is not information, it is noise with a rhythm.
 */
function stripTables(lines: readonly string[], placeholder: string): string[] {
  const kept: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const separator = lines[index + 1];
    if (
      separator === undefined ||
      !line.includes("|") ||
      !TABLE_SEPARATOR.test(separator)
    ) {
      kept.push(line);
      continue;
    }
    kept.push(placeholder);
    index += 1;
    while (index + 1 < lines.length && lines[index + 1]!.includes("|")) index += 1;
  }
  return kept;
}

/**
 * Remove the markup from prose, keeping every word of it.
 *
 * Links keep their text and lose their address, because "https colon slash
 * slash" is how a URL sounds and nobody has ever wanted to hear one; a bare URL
 * with no text to keep becomes "a link". Emphasis markers are removed only where
 * they are emphasis: an underscore between two letters is part of an identifier
 * like `snake_case`, and reading it as italics would delete it from the name.
 */
function stripInlineMarkup(text: string, words: Placeholders): string {
  return (
    text
      // An image is a link with a bang in front, so it is matched first.
      .replace(
        /!\[([^\]]*)\]\([^)]*\)/g,
        (_match, alt: string) => (alt.trim() === "" ? words.image : alt),
      )
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/<https?:\/\/[^>\s]+>/gi, words.link)
      .replace(/\bhttps?:\/\/[^\s<>()]+/gi, words.link)
      .replace(/\\\((.*?)\\\)/g, "$1")
      .replace(/`([^`]*)`/g, "$1")
      .replace(/^#{1,6}\s+/gm, "")
      .replace(/^\s{0,3}>\s?/gm, "")
      .replace(/^\s*[-*+]\s+(?:\[[ xX]\]\s+)?/gm, "")
      .replace(/^\s*\d+[.)]\s+/gm, "")
      .replace(/^\s*([-*_])\1{2,}\s*$/gm, "")
      .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, "$2")
      .replace(/(?<![A-Za-z0-9_])\*(?=\S)([^*\n]*?\S)\*(?![A-Za-z0-9_])/g, "$1")
      .replace(/(?<![A-Za-z0-9_])_(?=\S)([^_\n]*?\S)_(?![A-Za-z0-9_])/g, "$1")
      .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "$1")
      .replace(EMOJI, "")
      // What is left of a marker this did not recognise is still punctuation
      // nobody wants to hear. An underscore is deliberately kept: it is the one
      // of these that appears inside words.
      .replace(/[*`]/g, "")
  );
}

/**
 * Collapse the whitespace that markup left behind.
 *
 * A paragraph break becomes a full stop rather than a silence, because a
 * synthesiser splits on punctuation and treats a run of spaces as nothing at
 * all: without this, two paragraphs are read as one sentence at one speed.
 */
function normalizeWhitespace(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    // A paragraph ends on its last visible character: spaces before the break
    // must neither hide the full stop nor become one on their own.
    .replace(/([^\s.!?:;])[ \t]*(?:\n[ \t]*){2,}/g, "$1. ")
    .replace(/\n{2,}/g, " ")
    .replace(/\n/g, " ")
    .replace(/\s+([.,;:!?])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/**
 * Cut an answer that is too long to read, on a sentence boundary.
 *
 * The ceiling is a promise about how long someone waits, so it is honored
 * including the tail that explains the cut — a function that overshot by the
 * length of its own apology would overshoot exactly when it had already
 * overshot. Where there is no sentence boundary to cut on, the last space is
 * used instead: a word cut in half is heard as a different word, which is the
 * one failure mode a truncation must not have.
 */
function cutToLength(text: string, maxChars: number, tail: string): string {
  if (text.length <= maxChars) return text;
  const budget = Math.max(1, maxChars - tail.length);
  const window = text.slice(0, budget);
  const sentence = Math.max(
    window.lastIndexOf(". "),
    window.lastIndexOf("? "),
    window.lastIndexOf("! "),
  );
  const cut =
    sentence > 0
      ? window.slice(0, sentence + 1)
      : window.slice(0, Math.max(window.lastIndexOf(" "), 0));
  return `${cut.trimEnd()}${tail}`.trim();
}
