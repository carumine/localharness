import { describe, expect, it } from "vitest";
import {
  type Block,
  type Inline,
  inlineText,
  parseInline,
  parseMarkdown,
  parseTopLevel,
  safeHref,
} from "../src/parse.js";

/**
 * The Markdown the page renders answers with. Every case here is something a
 * model actually writes, and the property that matters most is the last one in
 * this file: whatever the input, the parse is total and never becomes markup.
 */

function only<T extends Block["type"]>(source: string, type: T): Extract<Block, { type: T }> {
  const blocks = parseMarkdown(source);
  expect(blocks).toHaveLength(1);
  expect(blocks[0]!.type).toBe(type);
  return blocks[0] as Extract<Block, { type: T }>;
}

describe("blocks", () => {
  it("reads ATX headings and strips their closing hashes", () => {
    const heading = only("## Stack and heap ##", "heading");
    expect(heading.level).toBe(2);
    expect(inlineText(heading.children)).toBe("Stack and heap");
    // A hashtag is not a heading.
    expect(parseMarkdown("#hashtag")[0]!.type).toBe("paragraph");
  });

  it("keeps a single newline inside a paragraph as a line break", () => {
    const paragraph = only("first line\nsecond line", "paragraph");
    expect(paragraph.children.map((node) => node.type)).toEqual(["text", "break", "text"]);
  });

  it("parses fenced code with its language, and keeps an unclosed fence open", () => {
    const closed = only("```python\nprint('hello')\n```", "code");
    expect(closed).toEqual({ type: "code", lang: "python", text: "print('hello')", closed: true });
    const streaming = only("```ts\nconst a = 1;\nconst b", "code");
    expect(streaming.closed).toBe(false);
    expect(streaming.text).toBe("const a = 1;\nconst b");
  });

  it("does not let a fence's content be read as Markdown", () => {
    const code = only("```md\n# not a heading\n| a | b |\n```", "code");
    expect(code.text).toBe("# not a heading\n| a | b |");
  });

  it("reads rules, and tells a rule from a list of dashes", () => {
    expect(only("---", "hr").type).toBe("hr");
    expect(only("- - -", "hr").type).toBe("hr");
    expect(parseMarkdown("text\n---")[1]!.type).toBe("hr");
  });

  it("nests a list indented under an ordered item even short of its content column", () => {
    const list = only("1. First\n  - detail\n  - other\n2. Second", "list");
    expect(list.ordered).toBe(true);
    expect(list.items).toHaveLength(2);
    const nested = list.items[0]!.children[1];
    expect(nested?.type).toBe("list");
    expect(nested?.type === "list" && nested.items).toHaveLength(2);
  });

  it("keeps an ordered list's start and tells tight from loose", () => {
    const tight = only("3. a\n4. b", "list");
    expect(tight.start).toBe(3);
    expect(tight.tight).toBe(true);
    expect(only("- a\n\n- b", "list").tight).toBe(false);
  });

  it("reads task list items", () => {
    const list = only("- [x] done\n- [ ] to do", "list");
    expect(list.items.map((item) => item.checked)).toEqual([true, false]);
    expect(inlineText((list.items[1]!.children[0] as Extract<Block, { type: "paragraph" }>).children)).toBe("to do");
  });

  it("does not turn a year at the start of a sentence into a list", () => {
    const blocks = parseMarkdown("In the text:\n2020. Then everything changed.");
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.type).toBe("paragraph");
  });

  it("reads GitHub tables with alignment, escaped pipes and pipes in code", () => {
    const table = only("| a | b | c |\n|:--|:-:|--:|\n| `x|y` | 1\\|2 | z |", "table");
    expect(table.align).toEqual(["left", "center", "right"]);
    expect(table.head.map(inlineText)).toEqual(["a", "b", "c"]);
    expect(table.rows[0]!.map(inlineText)).toEqual(["x|y", "1|2", "z"]);
  });

  it("lets a table interrupt the paragraph that introduces it", () => {
    const blocks = parseMarkdown("Here is the table:\n| a | b |\n|---|---|\n| 1 | 2 |");
    expect(blocks.map((block) => block.type)).toEqual(["paragraph", "table"]);
  });

  it("refuses a table whose delimiter does not match its header", () => {
    expect(parseMarkdown("| a | b |\n|---|")[0]!.type).toBe("paragraph");
  });

  it("parses blockquotes recursively, with lazy continuation", () => {
    const quote = only("> - one\n> - two\n\n", "blockquote");
    expect(quote.children[0]!.type).toBe("list");
    const lazy = only("> first\nsecond", "blockquote");
    expect(inlineText((lazy.children[0] as Extract<Block, { type: "paragraph" }>).children)).toBe("first\nsecond");
  });

  it("shows display math as its source", () => {
    expect(only("$$\nE = mc^2\n$$", "math").text).toBe("E = mc^2");
    expect(only("\\[\n\\int_0^1 x\\,dx\n\\]", "math").text).toBe("\\int_0^1 x\\,dx");
    expect(only("$$a+b$$", "math").text).toBe("a+b");
  });
});

describe("inlines", () => {
  const types = (nodes: Inline[]): string[] => nodes.map((node) => node.type);

  it("reads strong, emphasis and strikethrough", () => {
    expect(types(parseInline("**strong** *emphasis* ~~struck~~"))).toEqual([
      "strong", "text", "em", "text", "del",
    ]);
    const nested = parseInline("***both***");
    expect(nested[0]!.type).toBe("em");
  });

  it("leaves snake_case and arithmetic alone", () => {
    expect(parseInline("use snake_case_name here")).toEqual([{ type: "text", text: "use snake_case_name here" }]);
    expect(parseInline("2*3*4 = 24")).toEqual([{ type: "text", text: "2*3*4 = 24" }]);
  });

  it("reads code spans of any fence length and keeps their content literal", () => {
    expect(parseInline("use `a*b*c`")).toEqual([
      { type: "text", text: "use " },
      { type: "code", text: "a*b*c" },
    ]);
    expect(parseInline("``with ` inside``")).toEqual([{ type: "code", text: "with ` inside" }]);
    expect(parseInline("`open without closing")).toEqual([{ type: "text", text: "`open without closing" }]);
  });

  it("honours backslash escapes", () => {
    expect(parseInline("\\*not emphasis\\*")).toEqual([{ type: "text", text: "*not emphasis*" }]);
  });

  it("reads links with nested emphasis and titles", () => {
    const [link] = parseInline('[the **guide**](https://example.org/a_(b) "title")');
    expect(link).toMatchObject({ type: "link", href: "https://example.org/a_(b)", title: "title" });
    expect(link?.type === "link" && types(link.children)).toEqual(["text", "strong"]);
  });

  it("links bare URLs and leaves the sentence's punctuation outside", () => {
    const nodes = parseInline("See https://example.org/page. And then (https://x.org/a_(b)).");
    const links = nodes.filter((node) => node.type === "link");
    expect(links.map((node) => node.type === "link" && node.href)).toEqual([
      "https://example.org/page",
      "https://x.org/a_(b)",
    ]);
    expect(inlineText(nodes)).toBe("See https://example.org/page. And then (https://x.org/a_(b)).");
  });

  it("links www. addresses and angle-bracket autolinks", () => {
    expect(parseInline("www.example.org")[0]).toMatchObject({ type: "link", href: "https://www.example.org" });
    expect(parseInline("<mailto:a@b.it>")[0]).toMatchObject({ type: "link", href: "mailto:a@b.it" });
    expect(parseInline("<a@b.it>")[0]).toMatchObject({ type: "link", href: "mailto:a@b.it" });
  });

  it("keeps images as data, never as a request", () => {
    expect(parseInline("![a cat](https://example.org/cat.png)")).toEqual([
      { type: "image", href: "https://example.org/cat.png", alt: "a cat" },
    ]);
  });

  it("reads inline math", () => {
    expect(parseInline("holds \\( a^2 \\) always")[1]).toEqual({ type: "math", text: "a^2" });
  });
});

describe("addresses a link may open", () => {
  it("allows http, https and mailto, and gives www. a scheme", () => {
    expect(safeHref("https://example.org")).toBe("https://example.org");
    expect(safeHref("mailto:a@b.it")).toBe("mailto:a@b.it");
    expect(safeHref("www.example.org")).toBe("https://www.example.org");
  });

  it("refuses script, data, files and anything relative", () => {
    for (const href of ["javascript:alert(1)", "JAVASCRIPT:x", "data:text/html,x", "file:///etc/passwd", "/api/stop", "vbscript:x", " javascript:x"]) {
      expect(safeHref(href)).toBeUndefined();
    }
  });
});

describe("streaming", () => {
  it("keeps the source of every settled block identical as text is appended", () => {
    const full = "# Title\n\nA paragraph.\n\n```js\nconst a = 1;\n```\n\n- one\n- two\n\nEnd of the text.";
    const final = parseTopLevel(full).map((entry) => entry.raw);
    expect(parseTopLevel(full).map((entry) => entry.block.type)).toEqual([
      "heading", "paragraph", "code", "list", "paragraph",
    ]);
    for (let end = 1; end <= full.length; end += 1) {
      const raws = parseTopLevel(full.slice(0, end)).map((entry) => entry.raw);
      // Every block before the one still being written already has its final
      // source: that is what lets the renderer keep the nodes it built for them.
      for (let index = 0; index < raws.length - 1; index += 1) {
        expect(raws[index]).toBe(final[index]);
      }
    }
  });
});

describe("totality", () => {
  it("parses arbitrary input without throwing, and keeps raw HTML as text", () => {
    const html = parseMarkdown('<img src=x onerror="alert(1)"> <script>alert(1)</script>');
    expect(html[0]!.type).toBe("paragraph");
    expect(inlineText((html[0] as Extract<Block, { type: "paragraph" }>).children)).toContain("<script>");
    const alphabet = "#*_~`[]()!<>|-+:\\\n $x1.";
    let seed = 7;
    const next = (): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed;
    };
    for (let round = 0; round < 400; round += 1) {
      let text = "";
      const length = next() % 80;
      for (let index = 0; index < length; index += 1) text += alphabet[next() % alphabet.length];
      expect(() => parseMarkdown(text)).not.toThrow();
    }
  });
});
