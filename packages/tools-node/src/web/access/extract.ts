/**
 * HTML to readable, Markdown-flavoured text, in one linear scan.
 *
 * There is no DOM here and no JavaScript engine, and that is the feature
 * rather than a shortcut. A headless browser would render more pages, and
 * would also execute attacker-controlled script inside the agent's process
 * with the agent's filesystem access. LocalHarness reads what the server sent;
 * a page that only exists after client-side rendering comes back thin, and
 * says so, which is a better failure than a policy escape.
 *
 * What the scan keeps is what a reader needs and a model pays for by the
 * token: headings, lists, code blocks with their whitespace, and links with
 * the address they point at — a page whose links were stripped is a dead end,
 * and the model can only guess the next URL. What it leaves out by default is
 * the page AROUND the article (navigation, sidebars, the site footer), which
 * on a documentation site is often longer than the article and always comes
 * first. The caller is told how much was left out and can ask for all of it.
 *
 * Every character is visited a bounded number of times: the scanner never
 * rescans from an earlier position, so a hostile page cannot turn extraction
 * into a CPU denial of service — the lesson `search_text` already paid for
 * with its killable regex worker.
 */

/** Elements that never have a closing tag. */
const VOID_ELEMENTS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta",
  "source", "track", "wbr",
]);

/** Elements whose CONTENT is never prose. */
const DROPPED_ELEMENTS = new Set([
  "noscript", "template", "svg", "canvas", "iframe", "object", "select",
  "datalist",
]);

/** Elements that end a paragraph: a blank line on either side. */
const PARAGRAPH_ELEMENTS = new Set([
  "p", "blockquote", "table", "section", "article", "main", "header", "footer",
  "nav", "aside", "figure", "details", "address", "fieldset", "form", "dl",
]);

/** Elements that end a line. */
const LINE_ELEMENTS = new Set([
  "div", "tr", "dt", "dd", "caption", "figcaption", "summary", "thead",
  "tbody", "tfoot", "option",
]);

/**
 * Characters that take no space on screen and break a copied identifier: the
 * soft hyphen, the zero-width space, the word joiner and the byte-order mark.
 * Built from their code points so that none of them sits in this file unseen.
 */
const INVISIBLE = new RegExp(
  `[${String.fromCodePoint(0xad, 0x200b, 0x2060, 0xfeff)}]`,
  "g",
);

/** What a heading's link to itself is drawn as. */
const PERMALINK_MARKS = new Set(["#", "¶", "§", "🔗"]);

const MAX_TITLE_CHARS = 300;
const MAX_DESCRIPTION_CHARS = 500;
const MAX_LINK_CHARS = 300;

/** A `<main>` or `<article>` has to carry this much to be read as the page. */
const MIN_FOCUS_CHARS = 400;
const MIN_FOCUS_SHARE = 0.25;
/** Below this, what was kept is too little to justify leaving anything out. */
const MIN_KEPT_CHARS = 1_000;
const MIN_KEPT_SHARE = 0.3;

export interface ExtractedDocument {
  title: string | undefined;
  text: string;
  /** Set when the page carried almost no text outside script tags. */
  looksClientRendered: boolean;
  /** The page's own summary of itself, when it declares one. */
  description: string | undefined;
  /** Characters of navigation, sidebars and footers left out of `text`. */
  omittedChars: number;
}

export interface ExtractOptions {
  /** Where the document came from: relative links are resolved against it. */
  baseUrl?: string;
  /** Keep navigation, sidebars and footers instead of the main content only. */
  full?: boolean;
  /** Ceiling on the returned text. */
  maxChars?: number;
}

// ---------------------------------------------------------------------------
// Entities
// ---------------------------------------------------------------------------

/** The Latin-1 block, U+00A0 to U+00FF, in code point order. */
const LATIN1_ENTITIES =
  "nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy " +
  "reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm " +
  "raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring " +
  "AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde " +
  "Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml " +
  "Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil " +
  "egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute " +
  "ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml";

const NAMED_ENTITIES: Record<string, string> = {
  ...Object.fromEntries(
    LATIN1_ENTITIES.split(" ").map((name, index) => [
      name,
      String.fromCodePoint(0xa0 + index),
    ]),
  ),
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'",
  AMP: "&", LT: "<", GT: ">", QUOT: '"',
  // A non-breaking space is a space to a reader; the soft hyphen and the
  // joiners are layout hints that only corrupt a quoted identifier.
  nbsp: " ", ensp: " ", emsp: " ", thinsp: " ",
  shy: "", zwnj: "", zwj: "", lrm: "", rlm: "",
  hellip: "…", mdash: "—", ndash: "–", minus: "−",
  lsquo: "‘", rsquo: "’", sbquo: "‚", ldquo: "“", rdquo: "”", bdquo: "„",
  lsaquo: "‹", rsaquo: "›", bull: "•", prime: "′", Prime: "″",
  dagger: "†", Dagger: "‡", permil: "‰", euro: "€", trade: "™",
  larr: "←", uarr: "↑", rarr: "→", darr: "↓", harr: "↔",
  lArr: "⇐", rArr: "⇒", hArr: "⇔",
  le: "≤", ge: "≥", ne: "≠", asymp: "≈", equiv: "≡", infin: "∞",
  sum: "∑", prod: "∏", radic: "√", part: "∂", isin: "∈", cap: "∩", cup: "∪",
  OElig: "Œ", oelig: "œ", Scaron: "Š", scaron: "š", Yuml: "Ÿ",
  circ: "ˆ", tilde: "˜", check: "✓",
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", theta: "θ",
  lambda: "λ", mu: "μ", pi: "π", rho: "ρ", sigma: "σ", tau: "τ", phi: "φ",
  omega: "ω", Delta: "Δ", Sigma: "Σ", Omega: "Ω", Pi: "Π",
};

/**
 * What a numeric reference in 0x80-0x9F means on the web: those code points
 * are C1 controls in Unicode, but pages written on Windows use them for the
 * windows-1252 punctuation, and browsers decode them that way.
 */
const WINDOWS_1252 = [
  0x20ac, 0, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030,
  0x0160, 0x2039, 0x0152, 0, 0x017d, 0, 0, 0x2018, 0x2019, 0x201c, 0x201d,
  0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0, 0x017e,
  0x0178,
];

function fromCodePoint(codePoint: number): string {
  if (!Number.isInteger(codePoint)) return "";
  if (codePoint === 0x09 || codePoint === 0x0a || codePoint === 0x0d) {
    return String.fromCodePoint(codePoint);
  }
  if (codePoint >= 0x80 && codePoint <= 0x9f) {
    const mapped = WINDOWS_1252[codePoint - 0x80]!;
    return mapped === 0 ? "" : String.fromCodePoint(mapped);
  }
  // Controls, lone surrogates and anything outside Unicode are dropped
  // rather than letting String.fromCodePoint throw on hostile input.
  if (codePoint < 0x20 || codePoint > 0x10ffff) return "";
  if (codePoint >= 0xd800 && codePoint <= 0xdfff) return "";
  return String.fromCodePoint(codePoint);
}

/** Decode the entity forms that actually appear in prose, and no others. */
export function decodeEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(
    /&(#[xX][0-9a-fA-F]{1,8}|#[0-9]{1,8}|[a-zA-Z][a-zA-Z0-9]{1,15});/g,
    (match, body: string) => {
      if (body.startsWith("#")) {
        const hex = body[1] === "x" || body[1] === "X";
        return fromCodePoint(
          Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10),
        );
      }
      return NAMED_ENTITIES[body] ?? match;
    },
  );
}

function collapse(text: string): string {
  return text.replace(INVISIBLE, "").replace(/\s+/g, " ").trim();
}

// ---------------------------------------------------------------------------
// Scanner
// ---------------------------------------------------------------------------

/** What the scanner reports, in document order. */
export interface MarkupSink {
  text(value: string): void;
  open(name: string, attributes: string, selfClosing: boolean): void;
  close(name: string): void;
  /** The undecoded content of a script, style, textarea or title element. */
  raw(name: string, content: string): void;
}

const ATTRIBUTE =
  /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

/** One attribute's decoded value, or undefined when the tag does not carry it. */
export function readAttribute(attributes: string, wanted: string): string | undefined {
  ATTRIBUTE.lastIndex = 0;
  for (
    let match = ATTRIBUTE.exec(attributes);
    match !== null;
    match = ATTRIBUTE.exec(attributes)
  ) {
    if (match[1]!.toLowerCase() === wanted) {
      return decodeEntities(match[2] ?? match[3] ?? match[4] ?? "");
    }
  }
  return undefined;
}

/** The whitespace-separated tokens of a tag's `class` attribute. */
export function classTokens(attributes: string): string[] {
  if (!attributes.includes("class")) return [];
  return (readAttribute(attributes, "class") ?? "").split(/\s+/).filter(Boolean);
}

function isNameStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isNameChar(code: number): boolean {
  return (
    isNameStart(code) ||
    (code >= 48 && code <= 57) ||
    code === 45 || // -
    code === 58 || // :
    code === 95 // _
  );
}

/**
 * Index of the `>` that closes the tag starting before `from`, or -1.
 *
 * A quote only opens a value right after `=`, as in the HTML tokenizer: a
 * stray quote elsewhere in a tag is an ordinary character, and treating it as
 * the start of a string would swallow the document up to the next quote.
 */
function findTagEnd(html: string, from: number): number {
  let afterEquals = false;
  for (let index = from; index < html.length; index += 1) {
    const code = html.charCodeAt(index);
    if (code === 62) return index; // >
    if (code === 61) {
      afterEquals = true; // =
      continue;
    }
    if (afterEquals && (code === 34 || code === 39)) {
      const closing = html.indexOf(code === 34 ? '"' : "'", index + 1);
      if (closing === -1) return -1;
      index = closing;
      afterEquals = false;
      continue;
    }
    if (code !== 32 && code !== 9 && code !== 10 && code !== 13 && code !== 12) {
      afterEquals = false;
    }
  }
  return -1;
}

/**
 * Elements whose content is not markup: it ends at their own closing tag and
 * nowhere else, whatever looks like a tag in between.
 */
const RAW_TEXT_CLOSERS: Record<string, RegExp> = {
  script: /<\/script\b/gi,
  style: /<\/style\b/gi,
  textarea: /<\/textarea\b/gi,
  title: /<\/title\b/gi,
};

/**
 * Walk a document once and report its text and tags.
 *
 * Anything left unterminated — a comment, a tag, a script — ends the scan:
 * what follows is inside it as far as a browser is concerned, and raw script
 * source must never reach the model as if it were the page.
 *
 * In `xml` mode no element is special, and a CDATA section is scanned as the
 * markup it usually carries (the HTML body of a feed entry).
 */
export function scanMarkup(html: string, sink: MarkupSink, xml = false): void {
  const length = html.length;
  let position = 0;
  while (position < length) {
    const open = html.indexOf("<", position);
    if (open === -1) {
      sink.text(html.slice(position));
      return;
    }
    if (open > position) sink.text(html.slice(position, open));

    if (html.startsWith("<!--", open)) {
      const end = html.indexOf("-->", open + 4);
      if (end === -1) return;
      position = end + 3;
      continue;
    }
    if (html.startsWith("<![CDATA[", open)) {
      const end = html.indexOf("]]>", open + 9);
      if (end === -1) return;
      if (xml) scanMarkup(html.slice(open + 9, end), sink, true);
      position = end + 3;
      continue;
    }

    const next = html.charCodeAt(open + 1);
    const closing = next === 47; // /
    const nameStart = open + (closing ? 2 : 1);
    if (!isNameStart(html.charCodeAt(nameStart))) {
      if (next === 33 || next === 63 || closing) {
        // Doctype, processing instruction or a malformed closing tag.
        const end = html.indexOf(">", open + 1);
        if (end === -1) return;
        position = end + 1;
        continue;
      }
      // A bare "<" in prose, as in "a < b".
      sink.text("<");
      position = open + 1;
      continue;
    }

    let nameEnd = nameStart + 1;
    while (nameEnd < length && isNameChar(html.charCodeAt(nameEnd))) nameEnd += 1;
    const end = findTagEnd(html, nameEnd);
    if (end === -1) return;
    const name = html.slice(nameStart, nameEnd).toLowerCase();
    position = end + 1;

    if (closing) {
      sink.close(name);
      continue;
    }
    const selfClosing = html.charCodeAt(end - 1) === 47;
    const attributes = html.slice(nameEnd, selfClosing ? end - 1 : end);

    const closer = xml ? undefined : RAW_TEXT_CLOSERS[name];
    if (closer === undefined) {
      sink.open(name, attributes, selfClosing);
      continue;
    }
    closer.lastIndex = position;
    const match = closer.exec(html);
    sink.raw(name, html.slice(position, match === null ? length : match.index));
    if (match === null) return;
    const closed = html.indexOf(">", match.index);
    if (closed === -1) return;
    position = closed + 1;
  }
}

// ---------------------------------------------------------------------------
// Renderer
// ---------------------------------------------------------------------------

type RegionKind = "dropped" | "main" | "article" | "navigation" | "footer";

/** A stretch of the document that ends when `name` closes back to depth 0. */
interface Region {
  name: string;
  depth: number;
  kind: RegionKind;
}

/** Text produced under one combination of regions. */
interface Segment {
  parts: string[];
  main: boolean;
  article: boolean;
  boilerplate: boolean;
}

interface OpenLink {
  href: string;
  /** Index of the "[" in the segment, once the link has produced text. */
  bracket: number | undefined;
}

function languageOf(attributes: string): string | undefined {
  for (const token of classTokens(attributes)) {
    const match = /^(?:language|lang|highlight-source)-([a-zA-Z0-9+#-]{1,20})$/.exec(token);
    if (match) return match[1]!.toLowerCase();
  }
  return undefined;
}

class Renderer implements MarkupSink {
  title: string | undefined;
  description: string | undefined;
  /** Characters of script and style source, for the client-rendering guess. */
  scriptChars = 0;

  private readonly regions: Region[] = [];
  private dropped = 0;
  private readonly segments: Segment[] = [];
  private current: Segment = this.newSegment();

  /** Newlines owed before the next visible text: 0, 1 or 2. */
  private pendingBreak = 0;
  private pendingSpace = false;
  /** Written at the start of the next line: a bullet or a heading marker. */
  private prefix = "";

  private link: OpenLink | undefined;
  /** Inside a link to a place on this same page. */
  private anchor = false;
  private code: { emitted: boolean } | undefined;
  private pre:
    | { parts: string[]; language: string | undefined; buttons: number }
    | undefined;
  private readonly lists: { ordered: boolean; index: number }[] = [];
  private cells = 0;
  /** A table cell has opened and nothing has been written in it yet. */
  private cellStart = false;
  private titlePending = false;

  constructor(
    private baseUrl: URL | undefined,
    private readonly xml: boolean,
  ) {}

  // -- sink -----------------------------------------------------------------

  raw(name: string, content: string): void {
    if (name === "script" || name === "style") {
      this.scriptChars += content.length;
      return;
    }
    if (name === "title" && this.dropped === 0 && this.title === undefined) {
      const title = collapse(decodeEntities(content)).slice(0, MAX_TITLE_CHARS);
      if (title !== "") this.title = title;
    }
  }

  text(value: string): void {
    if (this.dropped > 0) return;
    const decoded = decodeEntities(value).replace(INVISIBLE, "");
    if (this.pre) {
      // A "copy" button drawn over a code block is not part of the code.
      if (this.pre.buttons === 0) this.pre.parts.push(decoded);
      return;
    }
    const collapsed = decoded.replace(/\s+/g, " ");
    if (collapsed === "") return;
    if (collapsed === " ") {
      this.pendingSpace = true;
      return;
    }
    const leading = collapsed.startsWith(" ");
    const trailing = collapsed.endsWith(" ");
    if (leading) this.pendingSpace = true;
    const body = collapsed.slice(leading ? 1 : 0, trailing ? -1 : undefined);
    // The "#" beside a heading links to the heading itself: decoration.
    if (this.anchor && PERMALINK_MARKS.has(body)) return;
    if (this.titlePending) {
      this.titlePending = false;
      this.title = body.slice(0, MAX_TITLE_CHARS);
    }
    const parts = this.flush();
    if (this.link && this.link.bracket === undefined) {
      this.link.bracket = parts.length;
      parts.push("[");
    }
    if (this.code && !this.code.emitted) {
      this.code.emitted = true;
      parts.push("`");
    }
    parts.push(body);
    this.pendingSpace = trailing;
  }

  open(name: string, attributes: string, selfClosing: boolean): void {
    if (this.xml) {
      if (name === "title" && this.title === undefined) this.titlePending = true;
      this.break(1);
      // Atom carries an entry's address in an attribute, not in text.
      const href = name === "link" ? readAttribute(attributes, "href") : undefined;
      if (href) this.text(href);
      return;
    }
    // `<svg/>` closes itself; `<div/>` does not. Inside dropped content the
    // distinction only matters for not waiting on a close that never comes.
    const childless =
      VOID_ELEMENTS.has(name) ||
      (selfClosing && (this.dropped > 0 || name === "svg" || name === "math"));
    if (!childless) {
      for (const region of this.regions) {
        if (region.name === name) region.depth += 1;
      }
    }
    if (this.dropped > 0) return;
    if (this.pre) {
      if (name === "br") this.pre.parts.push("\n");
      else if (name === "code") this.pre.language ??= languageOf(attributes);
      else if (name === "button") this.pre.buttons += 1;
      return;
    }
    if (!childless) this.enterRegion(name, attributes);
    if (this.dropped > 0) return;
    if (name === "tr" || name === "table") this.cellStart = false;

    if (/^h[1-6]$/.test(name)) {
      this.break(2);
      this.prefix = `${"#".repeat(Number(name[1]))} `;
      return;
    }
    if (PARAGRAPH_ELEMENTS.has(name)) {
      this.break(2);
      return;
    }
    if (LINE_ELEMENTS.has(name)) {
      this.break(1);
      if (name === "tr") this.cells = 0;
      return;
    }
    switch (name) {
      case "br":
        this.break(1);
        return;
      case "hr":
        this.block("---");
        return;
      case "ul":
      case "ol":
        this.lists.push({ ordered: name === "ol", index: 0 });
        this.break(this.lists.length === 1 ? 2 : 1);
        return;
      case "li": {
        const list = this.lists.at(-1);
        if (list) list.index += 1;
        this.break(1);
        this.prefix =
          "  ".repeat(Math.max(0, this.lists.length - 1)) +
          (list?.ordered ? `${list.index}. ` : "- ");
        return;
      }
      case "td":
      case "th":
        if (this.cells > 0) {
          // A column separator, so an empty cell still holds its place.
          this.pendingSpace = true;
          this.flush().push("|");
          this.pendingSpace = true;
        }
        this.cells += 1;
        // A cell that wraps its content in a block is still one cell: the
        // line breaks around that block would put every cell on its own line.
        this.cellStart = true;
        return;
      case "a": {
        const raw = readAttribute(attributes, "href");
        this.anchor = raw?.trim().startsWith("#") ?? false;
        if (!this.link) {
          const href = this.resolveLink(raw);
          if (href !== undefined) this.link = { href, bracket: undefined };
        }
        return;
      }
      case "code":
        this.code ??= { emitted: false };
        return;
      case "pre":
        this.break(2);
        this.pre = { parts: [], language: languageOf(attributes), buttons: 0 };
        return;
      case "meta":
        this.readMeta(attributes);
        return;
      case "base": {
        const href = readAttribute(attributes, "href");
        if (href === undefined) return;
        try {
          this.baseUrl = new URL(href, this.baseUrl);
        } catch {
          // A base that does not parse changes nothing.
        }
        return;
      }
      default:
    }
  }

  close(name: string): void {
    if (this.xml) {
      this.titlePending = false;
      this.break(name === "item" || name === "entry" ? 2 : 1);
      return;
    }
    if (this.leaveRegion(name)) return;
    if (this.dropped > 0) return;
    if (this.pre) {
      if (name === "pre") this.endPre();
      else if (name === "button" && this.pre.buttons > 0) this.pre.buttons -= 1;
      return;
    }
    if (name === "td" || name === "th") {
      this.cellStart = false;
      this.pendingBreak = 0;
      return;
    }
    if (name === "tr" || name === "table") this.cellStart = false;
    if (/^h[1-6]$/.test(name)) {
      this.prefix = "";
      this.break(2);
      return;
    }
    if (PARAGRAPH_ELEMENTS.has(name)) {
      this.break(2);
      return;
    }
    if (LINE_ELEMENTS.has(name)) {
      this.break(1);
      return;
    }
    switch (name) {
      case "ul":
      case "ol":
        this.lists.pop();
        this.break(this.lists.length === 0 ? 2 : 1);
        return;
      case "li":
        this.prefix = "";
        this.break(1);
        return;
      case "a":
        this.anchor = false;
        this.closeLink();
        return;
      case "code":
        if (this.code?.emitted) this.current.parts.push("`");
        this.code = undefined;
        return;
      default:
    }
  }

  // -- regions --------------------------------------------------------------

  private newSegment(): Segment {
    const has = (kind: RegionKind) =>
      this.regions.some((region) => region.kind === kind);
    return {
      parts: [],
      main: has("main"),
      article: has("article"),
      boilerplate: has("navigation") || has("footer"),
    };
  }

  /** Start collecting under the regions that are open NOW. */
  private startSegment(): void {
    this.closeLink();
    if (this.current.parts.length > 0) this.segments.push(this.current);
    this.current = this.newSegment();
    this.pendingBreak = 0;
    this.pendingSpace = false;
    this.prefix = "";
  }

  private enterRegion(name: string, attributes: string): void {
    const kind = this.regionKind(name, attributes);
    if (kind === undefined) return;
    this.regions.push({ name, depth: 1, kind });
    if (kind === "dropped") this.dropped += 1;
    else this.startSegment();
  }

  private regionKind(name: string, attributes: string): RegionKind | undefined {
    if (DROPPED_ELEMENTS.has(name)) return "dropped";
    const marked = attributes.includes("hidden") || attributes.includes("role");
    if (marked) {
      // `hidden` content is not on the page a reader sees — which is also
      // where text written for an agent rather than a person tends to sit.
      const hidden = readAttribute(attributes, "hidden");
      if (hidden !== undefined && hidden.toLowerCase() !== "until-found") {
        return "dropped";
      }
    }
    const role = marked ? readAttribute(attributes, "role")?.toLowerCase() : undefined;
    const inside = (kind: RegionKind) =>
      this.regions.some((region) => region.kind === kind);
    if (name === "main" || role === "main") {
      return inside("main") ? undefined : "main";
    }
    if (name === "article") return "article";
    if (name === "nav" || name === "aside" || role === "navigation" || role === "complementary") {
      return "navigation";
    }
    // A footer inside the article is the article's own (author, date); only
    // the page's footer is the wall of links and legal text.
    if ((name === "footer" || role === "contentinfo") && !inside("main") && !inside("article")) {
      return "footer";
    }
    return undefined;
  }

  /** True when the closing tag ended dropped content and renders nothing. */
  private leaveRegion(name: string): boolean {
    // Every region counts the same-named elements opened since it began, so
    // one closing tag is owed to all of them and ends at most the innermost.
    let first = -1;
    for (let index = this.regions.length - 1; index >= 0; index -= 1) {
      const region = this.regions[index]!;
      if (region.name !== name) continue;
      region.depth -= 1;
      if (region.depth <= 0) first = index;
    }
    if (first === -1) return false;
    // Whatever was opened inside it ends with it, closed or not.
    const ended = this.regions.splice(first);
    const wasDropped = this.dropped > 0;
    this.dropped -= ended.filter((entry) => entry.kind === "dropped").length;
    if (ended.some((entry) => entry.kind !== "dropped") && this.dropped === 0) {
      this.endPre();
      this.startSegment();
    }
    return wasDropped;
  }

  // -- output ---------------------------------------------------------------

  private break(lines: number): void {
    if (this.cellStart) return;
    if (lines > this.pendingBreak) this.pendingBreak = lines;
  }

  /** Write what is owed before visible text and return where it goes. */
  private flush(): string[] {
    const parts = this.current.parts;
    this.cellStart = false;
    if (this.pendingBreak > 0 && parts.length > 0) {
      // A link does not span lines: it ends where its first line does.
      this.closeLink();
      parts.push(this.pendingBreak > 1 ? "\n\n" : "\n");
    } else if (this.pendingSpace && parts.length > 0) {
      parts.push(" ");
    }
    this.pendingBreak = 0;
    this.pendingSpace = false;
    if (this.prefix !== "") {
      parts.push(this.prefix);
      this.prefix = "";
    }
    return parts;
  }

  /** A standalone block: a rule or a fenced code block. */
  private block(text: string): void {
    this.break(2);
    this.prefix = "";
    this.flush().push(text);
    this.break(2);
  }

  private endPre(): void {
    const pre = this.pre;
    this.pre = undefined;
    if (!pre) return;
    const content = pre.parts
      .join("")
      .replace(/\r\n?/g, "\n")
      .replace(/^\n+/, "")
      .trimEnd();
    if (content === "") return;
    const fence = content.includes("```") ? "````" : "```";
    this.block(`${fence}${pre.language ?? ""}\n${content}\n${fence}`);
  }

  private closeLink(): void {
    const link = this.link;
    this.link = undefined;
    if (link?.bracket === undefined) return;
    const parts = this.current.parts;
    const label = parts.slice(link.bracket + 1).join("");
    if (label === link.href) {
      // The address is already the text; saying it twice helps nobody.
      parts[link.bracket] = "";
      return;
    }
    parts.push(`](${link.href})`);
  }

  private resolveLink(href: string | undefined): string | undefined {
    const raw = href?.trim();
    if (!raw || raw.startsWith("#")) return undefined;
    let url: URL;
    try {
      url = new URL(raw, this.baseUrl);
    } catch {
      return undefined;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    const base = this.baseUrl;
    if (
      base &&
      url.hash !== "" &&
      url.origin === base.origin &&
      url.pathname === base.pathname &&
      url.search === base.search
    ) {
      // A jump inside this same page is not somewhere else to go.
      return undefined;
    }
    const text = url.toString();
    if (text.length > MAX_LINK_CHARS) return undefined;
    return text.replace(/\(/g, "%28").replace(/\)/g, "%29");
  }

  private readMeta(attributes: string): void {
    const key = (
      readAttribute(attributes, "name") ??
      readAttribute(attributes, "property") ??
      ""
    ).toLowerCase();
    if (key !== "description" && key !== "og:description" && key !== "og:title") return;
    const content = collapse(readAttribute(attributes, "content") ?? "");
    if (content === "") return;
    if (key === "og:title") this.title ??= content.slice(0, MAX_TITLE_CHARS);
    else this.description ??= content.slice(0, MAX_DESCRIPTION_CHARS);
  }

  // -- result ---------------------------------------------------------------

  finish(full: boolean): { text: string; allChars: number; omittedChars: number } {
    // A body cut by the byte cap can end inside a code block: keep what came.
    this.endPre();
    this.startSegment();
    const texts = this.segments
      .map((segment) => ({ ...segment, text: segment.parts.join("").trim() }))
      .filter((segment) => segment.text !== "");
    type Rendered = (typeof texts)[number];
    const size = (list: Rendered[]) =>
      list.reduce((total, segment) => total + segment.text.length, 0);
    const allChars = size(texts);

    let kept = texts;
    if (!full) {
      const content = texts.filter((segment) => !segment.boilerplate);
      const contentChars = size(content);
      const focused = [
        content.filter((segment) => segment.main),
        content.filter((segment) => segment.article),
      ].find(
        (list) =>
          size(list) >= MIN_FOCUS_CHARS &&
          size(list) >= contentChars * MIN_FOCUS_SHARE,
      );
      kept = focused ?? content;
      // Markup that files the real content under "navigation" must not make
      // the page disappear: too little kept means nothing is left out.
      if (size(kept) < MIN_KEPT_CHARS && size(kept) < allChars * MIN_KEPT_SHARE) {
        kept = texts;
      }
    }
    return {
      text: kept.map((segment) => segment.text).join("\n\n"),
      allChars,
      omittedChars: allChars - size(kept),
    };
  }
}

function parseBase(baseUrl: string | undefined): URL | undefined {
  if (baseUrl === undefined) return undefined;
  try {
    return new URL(baseUrl);
  } catch {
    return undefined;
  }
}

function render(
  markup: string,
  options: ExtractOptions,
  xml: boolean,
): ExtractedDocument {
  const renderer = new Renderer(parseBase(options.baseUrl), xml);
  scanMarkup(markup, renderer, xml);
  const { text: complete, allChars, omittedChars } = renderer.finish(
    xml || options.full === true,
  );
  const maxChars = options.maxChars ?? 200_000;
  const text =
    complete.length > maxChars
      ? `${complete.slice(0, maxChars)}\n…[extraction truncated]`
      : complete;
  return {
    title: renderer.title,
    text,
    // A page that was mostly script and left us almost nothing is very likely
    // client-rendered. Saying so is more useful than returning three words and
    // letting the model conclude the topic does not exist.
    looksClientRendered:
      !xml && allChars < 200 && renderer.scriptChars > markup.length * 0.3,
    description: renderer.description,
    omittedChars,
  };
}

/** Turn an HTML document into bounded, readable text. */
export function htmlToText(html: string, options: ExtractOptions = {}): ExtractedDocument {
  return render(html, options, false);
}

/**
 * JSON and plain text arrive already readable; only markup needs surgery.
 * Keeping the decision here means the tool has one entry point.
 */
export function documentToText(
  contentType: string,
  body: string,
  options: ExtractOptions = {},
): ExtractedDocument {
  if (contentType.includes("html")) return render(body, options, false);
  // A feed or any other XML document: every element is a line, none is special.
  if (contentType.includes("xml")) return render(body, options, true);
  const limit = options.maxChars ?? 200_000;
  const text = body.length > limit ? `${body.slice(0, limit)}\n…[truncated]` : body;
  return {
    title: undefined,
    text,
    looksClientRendered: false,
    description: undefined,
    omittedChars: 0,
  };
}
