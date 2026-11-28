/**
 * Markdown for model output, parsed into data and never into HTML.
 *
 * Every answer a model writes is Markdown, and until this module the page
 * showed it as raw text: `## headings`, `**stars**` and table pipes in the
 * middle of the prose. The obvious fix — a Markdown library and `innerHTML` —
 * is the one this page cannot take. Its first rule is that nothing it did not
 * write itself becomes markup, and the CSP backs that rule by forbidding inline
 * script, so an HTML string built from model output would be a hole in both.
 *
 * So the parse ends here, in plain objects. `render.ts` turns them into
 * elements one `createElement` at a time, and text only ever reaches the DOM as
 * a text node. What this module cannot express simply does not exist on the
 * page: raw HTML in an answer is shown as the characters it is made of.
 *
 * The dialect is the one models actually write — CommonMark blocks and inlines,
 * plus GitHub's tables, task lists, strikethrough and bare-URL links — with two
 * deliberate differences, both chosen for chat rather than for documents:
 *
 *   - a single newline inside a paragraph is a line break. Models do not
 *     hard-wrap prose; when they break a line (an address, a verse, a list of
 *     short facts written without markers) they mean it;
 *   - a `---` under a line of text is a rule, not a setext heading. Models put
 *     rules between sections and rarely leave the blank line CommonMark wants.
 *
 * The parser is total: any string is a document, and malformed input degrades
 * to text rather than throwing. That matters while an answer streams — a fence
 * that has not closed yet is an open code block, not an error.
 */

export type Inline =
  | { type: "text"; text: string }
  | { type: "strong"; children: Inline[] }
  | { type: "em"; children: Inline[] }
  | { type: "del"; children: Inline[] }
  | { type: "code"; text: string }
  | { type: "math"; text: string }
  | { type: "link"; href: string; title?: string; children: Inline[] }
  | { type: "image"; href: string; alt: string }
  | { type: "break" };

export type Align = "left" | "center" | "right" | undefined;

export interface ListItem {
  /** Present only on a task-list item: `- [ ]` or `- [x]`. */
  checked?: boolean;
  children: Block[];
}

export type Block =
  | { type: "paragraph"; children: Inline[] }
  | { type: "heading"; level: number; children: Inline[] }
  | { type: "code"; lang: string; text: string; closed: boolean }
  | { type: "math"; text: string }
  | { type: "list"; ordered: boolean; start: number; tight: boolean; items: ListItem[] }
  | { type: "blockquote"; children: Block[] }
  | { type: "table"; align: Align[]; head: Inline[][]; rows: Inline[][][] }
  | { type: "hr" };

/** One top-level block and the exact source it was parsed from. */
export interface TopLevelBlock {
  block: Block;
  raw: string;
}

/** Parse a whole document. */
export function parseMarkdown(source: string): Block[] {
  return parseTopLevel(source).map((entry) => entry.block);
}

/**
 * Parse a document keeping, for each top-level block, the lines it came from.
 *
 * The source slices are what make streaming cheap: while an answer grows, every
 * block but the last keeps the same `raw`, so the renderer can keep the nodes it
 * already built for them and redraw only the tail.
 */
export function parseTopLevel(source: string): TopLevelBlock[] {
  const lines = normalizeLines(source);
  const result: TopLevelBlock[] = [];
  parseBlocks(lines, (block, start, end) => {
    result.push({ block, raw: lines.slice(start, end).join("\n") });
  });
  return result;
}

function normalizeLines(source: string): string[] {
  return source.replace(/\r\n?/g, "\n").split("\n").map(expandLeadingTabs);
}

/** Leading tabs become four spaces, so indentation is measured in one unit. */
function expandLeadingTabs(line: string): string {
  if (!line.startsWith("\t") && !line.startsWith(" \t")) return line;
  const match = /^[ \t]+/.exec(line)!;
  let width = 0;
  for (const character of match[0]) width = character === "\t" ? width + 4 - (width % 4) : width + 1;
  return " ".repeat(width) + line.slice(match[0].length);
}

const FENCE_OPEN = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
const RULE = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const QUOTE = /^ {0,3}> ?(.*)$/;
const LIST_ITEM = /^( {0,3})([-*+]|(\d{1,9})([.)]))(?:([ \t]+)(.*)|$)/;
const TABLE_DELIMITER = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const SETEXT_H1 = /^ {0,3}=+[ \t]*$/;

function isBlank(line: string | undefined): boolean {
  return line === undefined || line.trim() === "";
}

function indentOf(line: string): number {
  return /^ */.exec(line)![0].length;
}

type Emit = (block: Block, start: number, end: number) => void;

/**
 * The block loop. Each branch consumes the lines of one block and emits it with
 * the range it came from; a line nothing claims becomes part of a paragraph.
 */
function parseBlocks(lines: string[], emit: Emit): void {
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    if (isBlank(line)) {
      index += 1;
      continue;
    }
    const start = index;
    const next = parseOneBlock(lines, index);
    emit(next.block, start, next.end);
    index = next.end;
  }
}

function parseOneBlock(lines: string[], index: number): { block: Block; end: number } {
  const line = lines[index]!;

  const fence = FENCE_OPEN.exec(line);
  if (fence && !(fence[2]![0] === "`" && fence[3]!.includes("`"))) {
    return parseFence(lines, index, fence);
  }

  const math = parseMathBlock(lines, index);
  if (math) return math;

  const heading = HEADING.exec(line);
  if (heading) {
    const text = (heading[2] ?? "").replace(/[ \t]+#+[ \t]*$/, "").replace(/^#+$/, "");
    return {
      block: { type: "heading", level: heading[1]!.length, children: parseInline(text) },
      end: index + 1,
    };
  }

  if (RULE.test(line)) return { block: { type: "hr" }, end: index + 1 };

  if (QUOTE.test(line)) return parseQuote(lines, index);

  if (LIST_ITEM.test(line)) return parseList(lines, index);

  const table = parseTable(lines, index);
  if (table) return table;

  return parseParagraph(lines, index);
}

function parseFence(
  lines: string[],
  index: number,
  fence: RegExpExecArray,
): { block: Block; end: number } {
  const indent = fence[1]!.length;
  const marker = fence[2]!;
  const lang = fence[3]!.trim().split(/\s+/)[0] ?? "";
  const closing = new RegExp(`^ {0,3}${marker[0] === "`" ? "`" : "~"}{${marker.length},}[ \\t]*$`);
  const body: string[] = [];
  let cursor = index + 1;
  while (cursor < lines.length) {
    const current = lines[cursor]!;
    if (closing.test(current)) {
      return {
        block: { type: "code", lang, text: body.join("\n"), closed: true },
        end: cursor + 1,
      };
    }
    // Content lines lose as much of the opening fence's indentation as they have.
    body.push(current.slice(Math.min(indent, indentOf(current))));
    cursor += 1;
  }
  // An unclosed fence runs to the end of the document: while an answer streams,
  // this is simply a code block whose closing line has not arrived yet.
  return { block: { type: "code", lang, text: body.join("\n"), closed: false }, end: cursor };
}

/**
 * Display math, in the two spellings models use: `$$ … $$` and `\[ … \]`.
 *
 * There is no TeX renderer behind this — it would be the largest thing on the
 * page, and a CSP-clean one does not exist — so the formula is shown as the
 * source it is, set apart, which is legible to anyone who wrote it.
 */
function parseMathBlock(lines: string[], index: number): { block: Block; end: number } | undefined {
  const line = lines[index]!.trim();
  const pairs: Array<[string, string]> = [["$$", "$$"], ["\\[", "\\]"]];
  for (const [open, close] of pairs) {
    if (!line.startsWith(open)) continue;
    const rest = line.slice(open.length);
    if (rest.endsWith(close) && rest.length >= close.length && rest.trim() !== "") {
      return { block: { type: "math", text: rest.slice(0, -close.length).trim() }, end: index + 1 };
    }
    if (rest.trim() !== "") continue;
    const body: string[] = [];
    for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
      const current = lines[cursor]!;
      if (current.trim().endsWith(close)) {
        const tail = current.trim().slice(0, -close.length).trim();
        if (tail !== "") body.push(tail);
        return { block: { type: "math", text: body.join("\n") }, end: cursor + 1 };
      }
      body.push(current);
    }
    return { block: { type: "math", text: body.join("\n") }, end: lines.length };
  }
  return undefined;
}

/** Whether a line would start a block of its own, so a paragraph must stop. */
function interruptsParagraph(lines: string[], index: number): boolean {
  const line = lines[index]!;
  if (isBlank(line)) return true;
  const fence = FENCE_OPEN.exec(line);
  if (fence && !(fence[2]![0] === "`" && fence[3]!.includes("`"))) return true;
  if (HEADING.test(line) || RULE.test(line) || QUOTE.test(line)) return true;
  const trimmed = line.trim();
  if (trimmed === "$$" || trimmed === "\\[") return true;
  const item = LIST_ITEM.exec(line);
  // An ordered item interrupts a paragraph only when it starts at 1, or a
  // sentence such as "2020. Poi…" would become a list.
  if (item && item[6] !== undefined && item[6].trim() !== "" && (item[3] === undefined || item[3] === "1")) {
    return true;
  }
  return isTableStart(lines, index);
}

function parseParagraph(lines: string[], index: number): { block: Block; end: number } {
  const body = [lines[index]!.trim()];
  let cursor = index + 1;
  while (cursor < lines.length && !interruptsParagraph(lines, cursor)) {
    if (SETEXT_H1.test(lines[cursor]!)) {
      return {
        block: { type: "heading", level: 1, children: parseInline(body.join("\n")) },
        end: cursor + 1,
      };
    }
    body.push(lines[cursor]!.trim());
    cursor += 1;
  }
  return { block: { type: "paragraph", children: parseInline(body.join("\n")) }, end: cursor };
}

function parseQuote(lines: string[], index: number): { block: Block; end: number } {
  const body: string[] = [];
  let cursor = index;
  while (cursor < lines.length) {
    const current = lines[cursor]!;
    const quoted = QUOTE.exec(current);
    if (quoted) {
      body.push(quoted[1]!);
      cursor += 1;
      continue;
    }
    // Lazy continuation: a plain line right after quoted prose still belongs
    // to it, as long as it does not open a block of its own.
    const previous = body[body.length - 1];
    if (!isBlank(current) && previous !== undefined && !isBlank(previous) && !interruptsParagraph(lines, cursor)) {
      body.push(current);
      cursor += 1;
      continue;
    }
    break;
  }
  const children: Block[] = [];
  parseBlocks(body, (block) => children.push(block));
  return { block: { type: "blockquote", children }, end: cursor };
}

interface ItemMarker {
  indent: number;
  bullet: string;
  ordered: boolean;
  number: number;
  contentOffset: number;
  firstLine: string;
}

function itemMarker(line: string): ItemMarker | undefined {
  const match = LIST_ITEM.exec(line);
  if (!match) return undefined;
  const indent = match[1]!.length;
  const marker = match[2]!;
  const spacing = (match[5] ?? "").length;
  const ordered = match[3] !== undefined;
  // Five or more spaces after a marker are the start of indented content, not
  // a wider gap: the item's own text then starts one column after the marker.
  const gap = spacing >= 1 && spacing <= 4 ? spacing : 1;
  return {
    indent,
    bullet: ordered ? match[4]! : marker,
    ordered,
    number: ordered ? Number.parseInt(match[3]!, 10) : 1,
    contentOffset: indent + marker.length + gap,
    firstLine: spacing > 4 ? `${" ".repeat(spacing - 1)}${match[6] ?? ""}` : (match[6] ?? ""),
  };
}

/**
 * A list, and every item in it, with nested blocks parsed recursively.
 *
 * Nesting follows CommonMark — a line belongs to an item when it is indented to
 * the item's content — with one leniency models need: a list marker indented
 * past its parent's marker is nested even when it falls short of the content
 * column. "1. Step" followed by "  - detail" is a sub-list in every answer that
 * writes it, whatever the specification says about two spaces under three.
 */
function parseList(lines: string[], index: number): { block: Block; end: number } {
  const first = itemMarker(lines[index]!)!;
  const items: ListItem[] = [];
  let tight = true;
  let cursor = index;

  while (cursor < lines.length) {
    const marker = itemMarker(lines[cursor]!);
    if (
      !marker ||
      marker.ordered !== first.ordered ||
      marker.bullet !== first.bullet ||
      marker.indent >= first.contentOffset
    ) {
      break;
    }
    const body = [marker.firstLine];
    cursor += 1;
    let sawBlank = false;
    while (cursor < lines.length) {
      const current = lines[cursor]!;
      if (isBlank(current)) {
        body.push("");
        sawBlank = true;
        cursor += 1;
        continue;
      }
      const indent = indentOf(current);
      const nested = itemMarker(current);
      if (indent >= marker.contentOffset || (nested && indent > marker.indent)) {
        body.push(current.slice(Math.min(indent, marker.contentOffset)));
        if (sawBlank) tight = false;
        sawBlank = false;
        cursor += 1;
        continue;
      }
      if (!sawBlank && !interruptsParagraph(lines, cursor) && !nested) {
        // Lazy continuation of the item's last paragraph.
        body.push(current.trim());
        cursor += 1;
        continue;
      }
      break;
    }
    // Blank lines at the end of an item belong between items, where they decide
    // whether the list is loose — but only if another item actually follows.
    while (body.length > 1 && body[body.length - 1] === "") body.pop();
    if (sawBlank && cursor < lines.length) {
      const following = itemMarker(lines[cursor]!);
      if (following && following.ordered === first.ordered && following.bullet === first.bullet) tight = false;
    }

    let checked: boolean | undefined;
    const task = /^\[([ xX])\][ \t]+/.exec(body[0]!);
    if (task) {
      checked = task[1] !== " ";
      body[0] = body[0]!.slice(task[0].length);
    }
    const children: Block[] = [];
    parseBlocks(body, (block) => children.push(block));
    items.push(checked === undefined ? { children } : { checked, children });
  }

  // Trailing blank lines are not part of the list.
  let end = cursor;
  while (end > index && isBlank(lines[end - 1])) end -= 1;
  return {
    block: { type: "list", ordered: first.ordered, start: first.number, tight, items },
    end,
  };
}

function isTableStart(lines: string[], index: number): boolean {
  const header = lines[index];
  const delimiter = lines[index + 1];
  if (header === undefined || delimiter === undefined) return false;
  if (!header.includes("|") || !TABLE_DELIMITER.test(delimiter)) return false;
  if (!delimiter.includes("|") && !header.trim().startsWith("|")) return false;
  return splitRow(header).length === splitRow(delimiter).length;
}

function parseTable(lines: string[], index: number): { block: Block; end: number } | undefined {
  if (!isTableStart(lines, index)) return undefined;
  const headCells = splitRow(lines[index]!);
  const align = splitRow(lines[index + 1]!).map((cell): Align => {
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    return left && right ? "center" : right ? "right" : left ? "left" : undefined;
  });
  const rows: Inline[][][] = [];
  let cursor = index + 2;
  while (cursor < lines.length) {
    const current = lines[cursor]!;
    if (isBlank(current) || !current.includes("|")) break;
    if (FENCE_OPEN.test(current) || HEADING.test(current) || QUOTE.test(current)) break;
    const cells = splitRow(current);
    rows.push(headCells.map((_, column) => parseInline(cells[column] ?? "")));
    cursor += 1;
  }
  return {
    block: { type: "table", align, head: headCells.map((cell) => parseInline(cell)), rows },
    end: cursor,
  };
}

/** Split a table row on unescaped pipes that are not inside a code span. */
function splitRow(line: string): string[] {
  let text = line.trim();
  if (text.startsWith("|")) text = text.slice(1);
  if (text.endsWith("|") && !text.endsWith("\\|")) text = text.slice(0, -1);
  const cells: string[] = [];
  let current = "";
  let inCode = 0;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]!;
    if (character === "\\" && text[index + 1] === "|") {
      current += "|";
      index += 1;
      continue;
    }
    if (character === "`") {
      let run = 1;
      while (text[index + run] === "`") run += 1;
      inCode = inCode === run ? 0 : inCode === 0 ? run : inCode;
      current += "`".repeat(run);
      index += run - 1;
      continue;
    }
    if (character === "|" && inCode === 0) {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += character;
  }
  cells.push(current.trim());
  return cells;
}

// ── Inlines ────────────────────────────────────────────────────────────────

interface Delimiter {
  kind: "delim";
  character: "*" | "_" | "~";
  count: number;
  canOpen: boolean;
  canClose: boolean;
}

type Item = Inline | Delimiter;

const ASCII_PUNCTUATION = /^[!-/:-@[-`{-~]$/;
const PUNCTUATION = /[\p{P}\p{S}]/u;
const WHITESPACE = /\s/;
const BARE_URL = /(?:https?:\/\/|www\.)[^\s<]+/iy;
const AUTOLINK = /<([a-z][a-z0-9+.-]{1,31}:[^\s<>]*)>/iy;
const EMAIL_AUTOLINK = /<([^\s@<>]+@[^\s@<>]+\.[^\s@<>]+)>/y;

function isDelimiter(item: Item): item is Delimiter {
  return (item as Delimiter).kind === "delim";
}

/**
 * Parse one run of inline text.
 *
 * A single left-to-right scan produces text, code spans, links and delimiter
 * runs; emphasis is then resolved over the delimiter runs with CommonMark's
 * flanking rules, which is what keeps `snake_case_name` and `2*3*4` out of
 * italics while `**bold**` and `_this_` go in.
 */
export function parseInline(source: string): Inline[] {
  const items: Item[] = [];
  let text = "";
  const flush = (): void => {
    if (text !== "") {
      items.push({ type: "text", text });
      text = "";
    }
  };

  let index = 0;
  while (index < source.length) {
    const character = source[index]!;

    if (character === "\\") {
      const next = source[index + 1];
      if (next === "\n") {
        flush();
        items.push({ type: "break" });
        index += 2;
        continue;
      }
      if (next === "(") {
        const end = source.indexOf("\\)", index + 2);
        if (end > index + 2) {
          flush();
          items.push({ type: "math", text: source.slice(index + 2, end).trim() });
          index = end + 2;
          continue;
        }
      }
      if (next !== undefined && ASCII_PUNCTUATION.test(next)) {
        text += next;
        index += 2;
        continue;
      }
      text += character;
      index += 1;
      continue;
    }

    if (character === "`") {
      let run = 1;
      while (source[index + run] === "`") run += 1;
      const close = findCodeClose(source, index + run, run);
      if (close >= 0) {
        flush();
        let code = source.slice(index + run, close).replace(/\n/g, " ");
        if (code.length > 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim() !== "") {
          code = code.slice(1, -1);
        }
        items.push({ type: "code", text: code });
        index = close + run;
        continue;
      }
      text += "`".repeat(run);
      index += run;
      continue;
    }

    if (character === "[" || (character === "!" && source[index + 1] === "[")) {
      const image = character === "!";
      const open = image ? index + 1 : index;
      const close = findLabelClose(source, open);
      if (close > 0 && source[close + 1] === "(") {
        const destination = parseDestination(source, close + 2);
        if (destination) {
          flush();
          const label = source.slice(open + 1, close);
          if (image) items.push({ type: "image", href: destination.href, alt: label });
          else {
            items.push({
              type: "link",
              href: destination.href,
              ...(destination.title ? { title: destination.title } : {}),
              children: parseInline(label),
            });
          }
          index = destination.end;
          continue;
        }
      }
      text += character;
      index += 1;
      continue;
    }

    if (character === "<") {
      AUTOLINK.lastIndex = index;
      const autolink = AUTOLINK.exec(source);
      if (autolink) {
        flush();
        items.push({ type: "link", href: autolink[1]!, children: [{ type: "text", text: autolink[1]! }] });
        index = AUTOLINK.lastIndex;
        continue;
      }
      EMAIL_AUTOLINK.lastIndex = index;
      const email = EMAIL_AUTOLINK.exec(source);
      if (email) {
        flush();
        items.push({ type: "link", href: `mailto:${email[1]!}`, children: [{ type: "text", text: email[1]! }] });
        index = EMAIL_AUTOLINK.lastIndex;
        continue;
      }
    }

    if ((character === "h" || character === "H" || character === "w" || character === "W") && urlMayStart(source, index)) {
      BARE_URL.lastIndex = index;
      const match = BARE_URL.exec(source);
      if (match) {
        const url = trimUrl(match[0]);
        if (url.length > 7) {
          flush();
          const href = /^www\./i.test(url) ? `https://${url}` : url;
          items.push({ type: "link", href, children: [{ type: "text", text: url }] });
          index += url.length;
          continue;
        }
      }
    }

    if (character === "*" || character === "_" || character === "~") {
      let run = 1;
      while (source[index + run] === character) run += 1;
      if (character === "~" && run !== 2) {
        text += character.repeat(run);
        index += run;
        continue;
      }
      const before = index === 0 ? " " : source[index - 1]!;
      const after = index + run >= source.length ? " " : source[index + run]!;
      const beforeSpace = WHITESPACE.test(before);
      const afterSpace = WHITESPACE.test(after);
      const beforePunct = PUNCTUATION.test(before);
      const afterPunct = PUNCTUATION.test(after);
      const leftFlanking = !afterSpace && (!afterPunct || beforeSpace || beforePunct);
      const rightFlanking = !beforeSpace && (!beforePunct || afterSpace || afterPunct);
      const underscore = character === "_";
      // A star between two digits is multiplication. CommonMark reads `2*3*4`
      // as a 3 in italics; in a model's answer it is arithmetic every time.
      const arithmetic = character === "*" && /\d/.test(before) && /\d/.test(after);
      flush();
      items.push({
        kind: "delim",
        character,
        count: run,
        canOpen: !arithmetic && (underscore ? leftFlanking && (!rightFlanking || beforePunct) : leftFlanking),
        canClose: !arithmetic && (underscore ? rightFlanking && (!leftFlanking || afterPunct) : rightFlanking),
      });
      index += run;
      continue;
    }

    if (character === "\n") {
      text = text.replace(/[ \t]+$/, "");
      flush();
      items.push({ type: "break" });
      index += 1;
      continue;
    }

    text += character;
    index += 1;
  }
  flush();
  return resolveEmphasis(items);
}

function findCodeClose(source: string, from: number, run: number): number {
  let cursor = from;
  for (;;) {
    const found = source.indexOf("`", cursor);
    if (found < 0) return -1;
    let length = 1;
    while (source[found + length] === "`") length += 1;
    if (length === run) return found;
    cursor = found + length;
  }
}

/** The `]` that closes a link label opened at `open`, skipping code and escapes. */
function findLabelClose(source: string, open: number): number {
  let depth = 0;
  const limit = Math.min(source.length, open + 2000);
  for (let index = open; index < limit; index += 1) {
    const character = source[index];
    if (character === "\\") {
      index += 1;
      continue;
    }
    if (character === "`") {
      let run = 1;
      while (source[index + run] === "`") run += 1;
      const close = findCodeClose(source, index + run, run);
      if (close >= 0) {
        index = close + run - 1;
        continue;
      }
    }
    if (character === "[") depth += 1;
    else if (character === "]") {
      depth -= 1;
      if (depth === 0) return index;
    } else if (character === "\n" && source[index + 1] === "\n") {
      return -1;
    }
  }
  return -1;
}

function parseDestination(
  source: string,
  from: number,
): { href: string; title?: string; end: number } | undefined {
  let index = from;
  while (source[index] === " ") index += 1;
  let href = "";
  if (source[index] === "<") {
    const close = source.indexOf(">", index);
    if (close < 0 || source.slice(index, close).includes("\n")) return undefined;
    href = source.slice(index + 1, close);
    index = close + 1;
  } else {
    let depth = 0;
    const start = index;
    while (index < source.length) {
      const character = source[index]!;
      if (character === "\\" && index + 1 < source.length) {
        index += 2;
        continue;
      }
      if (WHITESPACE.test(character)) break;
      if (character === "(") depth += 1;
      if (character === ")") {
        if (depth === 0) break;
        depth -= 1;
      }
      index += 1;
    }
    href = source.slice(start, index).replace(/\\(.)/g, "$1");
  }
  while (source[index] === " ") index += 1;
  let title: string | undefined;
  const quote = source[index];
  if (quote === '"' || quote === "'" || quote === "(") {
    const closeQuote = quote === "(" ? ")" : quote;
    const close = source.indexOf(closeQuote, index + 1);
    if (close < 0) return undefined;
    title = source.slice(index + 1, close);
    index = close + 1;
    while (source[index] === " ") index += 1;
  }
  if (source[index] !== ")") return undefined;
  return { href, ...(title ? { title } : {}), end: index + 1 };
}

function urlMayStart(source: string, index: number): boolean {
  if (index === 0) return true;
  const before = source[index - 1]!;
  return WHITESPACE.test(before) || "(*_~\"'«".includes(before);
}

/**
 * Trailing punctuation belongs to the sentence, not to the address, and a
 * closing parenthesis belongs to the address only when it closes one of its own.
 */
function trimUrl(url: string): string {
  let trimmed = url;
  for (;;) {
    const last = trimmed[trimmed.length - 1];
    if (last !== undefined && ".,;:!?'\"*_~»".includes(last)) {
      trimmed = trimmed.slice(0, -1);
      continue;
    }
    if (last === ")") {
      const opens = (trimmed.match(/\(/g) ?? []).length;
      const closes = (trimmed.match(/\)/g) ?? []).length;
      if (closes > opens) {
        trimmed = trimmed.slice(0, -1);
        continue;
      }
    }
    return trimmed;
  }
}

/**
 * Turn delimiter runs into emphasis, following CommonMark's "process emphasis".
 *
 * Closers are visited left to right; each one looks back for the nearest opener
 * of the same character, wraps what lies between, and spends one or two of its
 * characters doing so. Delimiters left between a matched pair, and any run that
 * found no partner, end up as the literal characters they were.
 */
function resolveEmphasis(items: Item[]): Inline[] {
  let index = 0;
  while (index < items.length) {
    const closer = items[index]!;
    if (!isDelimiter(closer) || !closer.canClose || closer.count === 0) {
      index += 1;
      continue;
    }
    let openerIndex = -1;
    for (let back = index - 1; back >= 0; back -= 1) {
      const candidate = items[back]!;
      if (
        isDelimiter(candidate) &&
        candidate.character === closer.character &&
        candidate.canOpen &&
        candidate.count > 0 &&
        (closer.character !== "~" || candidate.count === closer.count)
      ) {
        openerIndex = back;
        break;
      }
    }
    if (openerIndex < 0) {
      index += 1;
      continue;
    }
    const opener = items[openerIndex] as Delimiter;
    const used = closer.character === "~" ? 2 : opener.count >= 2 && closer.count >= 2 ? 2 : 1;
    const children = finalize(items.slice(openerIndex + 1, index));
    const node: Inline =
      closer.character === "~"
        ? { type: "del", children }
        : used === 2
          ? { type: "strong", children }
          : { type: "em", children };
    opener.count -= used;
    closer.count -= used;
    items.splice(openerIndex + 1, index - openerIndex - 1, node);
    index = openerIndex + 2;
    if (opener.count === 0) {
      items.splice(openerIndex, 1);
      index -= 1;
    }
    if (closer.count === 0) items.splice(index, 1);
  }
  return finalize(items);
}

/** Leftover delimiters become their characters, and adjacent text is merged. */
function finalize(items: Item[]): Inline[] {
  const result: Inline[] = [];
  for (const item of items) {
    const node: Inline = isDelimiter(item)
      ? { type: "text", text: item.character.repeat(item.count) }
      : item;
    if (isDelimiter(item) && item.count === 0) continue;
    const previous = result[result.length - 1];
    if (node.type === "text" && previous?.type === "text") {
      previous.text += node.text;
    } else {
      result.push(node.type === "text" ? { type: "text", text: node.text } : node);
    }
  }
  return result;
}

/** The text an inline sequence reads as, for labels, titles and copy. */
export function inlineText(nodes: readonly Inline[]): string {
  let text = "";
  for (const node of nodes) {
    switch (node.type) {
      case "text":
      case "code":
      case "math":
        text += node.text;
        break;
      case "break":
        text += "\n";
        break;
      case "image":
        text += node.alt;
        break;
      default:
        text += inlineText(node.children);
    }
  }
  return text;
}

/**
 * The address a link may actually open, or undefined when it may not.
 *
 * An allow-list of schemes, for the reason the page has no `innerHTML`: a model
 * can be talked into writing `javascript:` as easily as `https:`. `www.` gets
 * the scheme a browser would have guessed, and nothing relative survives — in a
 * chat a relative link would point at this host's own API.
 */
export function safeHref(href: string): string | undefined {
  const trimmed = href.trim();
  if (/^www\./i.test(trimmed)) return `https://${trimmed}`;
  if (/^(?:https?:|mailto:)/i.test(trimmed)) return trimmed;
  return undefined;
}
