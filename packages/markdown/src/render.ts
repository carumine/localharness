/**
 * Parsed Markdown to elements, one `createElement` at a time.
 *
 * The other half of `parse.ts`, and the only place its output meets the DOM.
 * Text arrives as text nodes, attributes are set from values this module
 * checked (a link's address passes `safeHref`, a table cell's alignment is a
 * class from a closed list), and there is no path from model output to markup:
 * the page keeps its "no innerHTML" rule while answers gain headings, lists,
 * tables and coloured code.
 *
 * Streaming is the design constraint. An answer is re-rendered on every frame
 * that brings text, so the renderer remembers the source of each top-level
 * block it drew and keeps the nodes of every block whose source did not change.
 * In practice only the last paragraph or code block is rebuilt per frame, the
 * reader's text selection survives in everything above it, and a code block
 * someone has scrolled sideways stays where they left it.
 */
import { highlight } from "./highlight.js";
import {
  type Block,
  type Inline,
  inlineText,
  parseTopLevel,
  safeHref,
} from "./parse.js";

export interface MarkdownLabels {
  copyCode: string;
  copied: string;
  code: string;
}

export interface MarkdownHooks {
  labels: MarkdownLabels;
  /** Copy text for a code block's button; resolves to whether it worked. */
  copy(text: string): Promise<boolean>;
}

interface RenderedDocument {
  raws: string[];
  nodes: Node[];
}

const rendered = new WeakMap<HTMLElement, RenderedDocument>();

/**
 * Render `source` into `container`, reusing the nodes of unchanged blocks.
 *
 * Only the tail that differs is removed and rebuilt; the stable prefix is left
 * in place rather than re-inserted, which is what keeps selection and scroll
 * positions intact while a long answer is still arriving.
 */
export function renderMarkdown(container: HTMLElement, source: string, hooks: MarkdownHooks): void {
  const blocks = parseTopLevel(source);
  const previous = rendered.get(container);
  const nodes: Node[] = [];
  let reusing = previous !== undefined;
  blocks.forEach((entry, index) => {
    const reusable = reusing && previous!.raws[index] === entry.raw ? previous!.nodes[index] : undefined;
    if (reusable && reusable.parentNode === container) {
      nodes.push(reusable);
      return;
    }
    reusing = false;
    nodes.push(renderBlock(entry.block, hooks));
  });

  const current = Array.from(container.childNodes);
  let firstDifferent = 0;
  while (firstDifferent < nodes.length && current[firstDifferent] === nodes[firstDifferent]) {
    firstDifferent += 1;
  }
  for (let index = current.length - 1; index >= firstDifferent; index -= 1) current[index]!.remove();
  for (let index = firstDifferent; index < nodes.length; index += 1) container.appendChild(nodes[index]!);
  rendered.set(container, { raws: blocks.map((entry) => entry.raw), nodes });
}

/** Forget what was drawn into `container`, so the next render starts clean. */
export function resetMarkdown(container: HTMLElement): void {
  rendered.delete(container);
}

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  return node;
}

function renderBlock(block: Block, hooks: MarkdownHooks): Node {
  switch (block.type) {
    case "paragraph": {
      const paragraph = element("p");
      appendInlines(paragraph, block.children, false);
      return paragraph;
    }
    case "heading": {
      const level = Math.min(Math.max(block.level, 1), 6);
      const heading = element(`h${level}` as "h1");
      appendInlines(heading, block.children, false);
      return heading;
    }
    case "code":
      return renderCode(block.lang, block.text, block.closed, hooks);
    case "math": {
      const math = element("div", "math-block");
      const code = element("code");
      code.textContent = block.text;
      math.appendChild(code);
      return math;
    }
    case "list": {
      const list = block.ordered ? element("ol") : element("ul");
      if (block.ordered && block.start !== 1) (list as HTMLOListElement).start = block.start;
      if (block.items.some((item) => item.checked !== undefined)) list.classList.add("task-list");
      for (const item of block.items) {
        const entry = element("li");
        if (item.checked !== undefined) {
          entry.classList.add("task");
          const box = element("span", `task-box${item.checked ? " checked" : ""}`);
          box.setAttribute("aria-hidden", "true");
          entry.appendChild(box);
          entry.setAttribute("aria-checked", String(item.checked));
        }
        for (const child of item.children) {
          // A tight list keeps its items' text inline: wrapping each one in a
          // paragraph would space a short list out like a document.
          if (block.tight && child.type === "paragraph") {
            const span = element("span", "li-text");
            appendInlines(span, child.children, false);
            entry.appendChild(span);
          } else {
            entry.appendChild(renderBlock(child, hooks));
          }
        }
        list.appendChild(entry);
      }
      return list;
    }
    case "blockquote": {
      const quote = element("blockquote");
      for (const child of block.children) quote.appendChild(renderBlock(child, hooks));
      return quote;
    }
    case "table": {
      const wrap = element("div", "table-wrap");
      const table = element("table");
      const head = element("thead");
      const headRow = element("tr");
      block.head.forEach((cell, column) => {
        const th = element("th", alignClass(block.align[column]));
        appendInlines(th, cell, false);
        headRow.appendChild(th);
      });
      head.appendChild(headRow);
      const body = element("tbody");
      for (const row of block.rows) {
        const tr = element("tr");
        row.forEach((cell, column) => {
          const td = element("td", alignClass(block.align[column]));
          appendInlines(td, cell, false);
          tr.appendChild(td);
        });
        body.appendChild(tr);
      }
      table.append(head, body);
      wrap.appendChild(table);
      return wrap;
    }
    case "hr":
      return element("hr");
  }
}

function alignClass(align: "left" | "center" | "right" | undefined): string | undefined {
  return align ? `align-${align}` : undefined;
}

function appendInlines(parent: HTMLElement, nodes: readonly Inline[], insideLink: boolean): void {
  for (const node of nodes) parent.appendChild(renderInline(node, insideLink));
}

function renderInline(node: Inline, insideLink: boolean): Node {
  switch (node.type) {
    case "text":
      return document.createTextNode(node.text);
    case "break":
      return element("br");
    case "code": {
      const code = element("code", "inline-code");
      code.textContent = node.text;
      return code;
    }
    case "math": {
      const math = element("code", "math-inline");
      math.textContent = node.text;
      return math;
    }
    case "strong":
    case "em":
    case "del": {
      const wrapper = element(node.type === "strong" ? "strong" : node.type === "em" ? "em" : "del");
      appendInlines(wrapper, node.children, insideLink);
      return wrapper;
    }
    case "link": {
      const href = insideLink ? undefined : safeHref(node.href);
      if (!href) {
        // An address the page will not open is shown as the words it wraps.
        const span = element("span");
        appendInlines(span, node.children, insideLink);
        return span;
      }
      const link = element("a");
      link.href = href;
      link.target = "_blank";
      link.rel = "noopener noreferrer nofollow";
      link.title = node.title ?? href;
      appendInlines(link, node.children, true);
      return link;
    }
    case "image": {
      // Remote images are never fetched: loading one would be a request the
      // reader did not make, to an address a model chose. It becomes a link.
      const href = insideLink ? undefined : safeHref(node.href);
      const label = `🖼 ${node.alt.trim() || href || node.href}`;
      if (!href) return document.createTextNode(label);
      const link = element("a", "image-link");
      link.href = href;
      link.target = "_blank";
      link.rel = "noopener noreferrer nofollow";
      link.textContent = label;
      return link;
    }
  }
}

const COPY_ICON =
  "M8 4.5h6.5A1.5 1.5 0 0 1 16 6v8.5a1.5 1.5 0 0 1-1.5 1.5H8A1.5 1.5 0 0 1 6.5 14.5V6A1.5 1.5 0 0 1 8 4.5Z M4 12.5V4a1.5 1.5 0 0 1 1.5-1.5H12";
const CHECK_ICON = "m4.5 10.5 3.5 3.5 7.5-8";

/** A small stroked icon, built node by node like everything else here. */
export function icon(path: string, className = "icon"): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 20 20");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", className);
  const shape = document.createElementNS("http://www.w3.org/2000/svg", "path");
  shape.setAttribute("d", path);
  svg.appendChild(shape);
  return svg;
}

function renderCode(lang: string, text: string, closed: boolean, hooks: MarkdownHooks): HTMLElement {
  const block = element("div", `code-block${closed ? "" : " streaming"}`);
  const head = element("div", "code-head");
  const label = element("span", "code-lang");
  label.textContent = lang || hooks.labels.code;
  const copy = element("button", "code-copy");
  copy.type = "button";
  const copyLabel = element("span");
  copyLabel.textContent = hooks.labels.copyCode;
  copy.append(icon(COPY_ICON), copyLabel);
  copy.title = hooks.labels.copyCode;
  copy.addEventListener("click", () => {
    void hooks.copy(text).then((ok) => {
      if (!ok) return;
      copy.classList.add("done");
      copy.replaceChildren(icon(CHECK_ICON), document.createTextNode(hooks.labels.copied));
      window.setTimeout(() => {
        copy.classList.remove("done");
        copy.replaceChildren(icon(COPY_ICON), copyLabel);
      }, 1600);
    });
  });
  head.append(label, copy);

  const pre = element("pre");
  const code = element("code");
  if (lang) code.className = `language-${lang.replace(/[^\w-]/g, "")}`;
  for (const token of highlight(text, lang)) {
    if (token.kind === "plain") {
      code.appendChild(document.createTextNode(token.text));
    } else {
      const span = element("span", `tok-${token.kind}`);
      span.textContent = token.text;
      code.appendChild(span);
    }
  }
  pre.appendChild(code);
  block.append(head, pre);
  return block;
}

/** The plain text of a document, for "copy answer" and for search. */
export function markdownPlainText(source: string): string {
  return parseTopLevel(source)
    .map((entry) => blockText(entry.block))
    .join("\n\n");
}

function blockText(block: Block): string {
  switch (block.type) {
    case "paragraph":
    case "heading":
      return inlineText(block.children);
    case "code":
    case "math":
      return block.text;
    case "list":
      return block.items
        .map((item, index) => `${block.ordered ? `${block.start + index}.` : "•"} ${item.children.map(blockText).join("\n")}`)
        .join("\n");
    case "blockquote":
      return block.children.map(blockText).join("\n");
    case "table":
      return [block.head, ...block.rows].map((row) => row.map(inlineText).join("\t")).join("\n");
    case "hr":
      return "";
  }
}
