import { afterEach, describe, expect, it, vi } from "vitest";
import { markdownPlainText, type MarkdownHooks, renderMarkdown, resetMarkdown } from "../src/index.js";

/**
 * The renderer in a real DOM. The parser has its own tests; these hold the
 * other half to what the surfaces rely on: elements built one by one with no
 * path from model text to markup, and a streaming answer that keeps the nodes
 * of every block that did not change.
 */

function hooks(copy: (text: string) => Promise<boolean> = async () => true): MarkdownHooks {
  return { labels: { copyCode: "Copy", copied: "Copied", code: "code" }, copy };
}

function render(source: string, options: MarkdownHooks = hooks()): HTMLElement {
  const container = document.createElement("div");
  renderMarkdown(container, source, options);
  return container;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("renderMarkdown", () => {
  it("builds headings, lists, quotes, rules and aligned tables as elements", () => {
    const container = render(
      [
        "## Title",
        "",
        "- one",
        "- two",
        "",
        "> quoted",
        "",
        "---",
        "",
        "| a | b |",
        "|:--|--:|",
        "| 1 | 2 |",
      ].join("\n"),
    );
    expect(container.querySelector("h2")?.textContent).toBe("Title");
    expect([...container.querySelectorAll("ul > li")].map((item) => item.textContent)).toEqual(["one", "two"]);
    expect(container.querySelector("blockquote")?.textContent).toBe("quoted");
    expect(container.querySelector("hr")).not.toBeNull();
    const cells = container.querySelectorAll(".table-wrap table td");
    expect([...cells].map((cell) => cell.className)).toEqual(["align-left", "align-right"]);
    expect(container.querySelector("th")?.textContent).toBe("a");
  });

  it("marks task items without drawing a real checkbox", () => {
    const container = render("- [x] done\n- [ ] todo");
    const tasks = container.querySelectorAll("li.task");
    expect(container.querySelector("ul")?.classList.contains("task-list")).toBe(true);
    expect([...tasks].map((task) => task.getAttribute("aria-checked"))).toEqual(["true", "false"]);
    expect(container.querySelector("input")).toBeNull();
  });

  it("never turns text into markup, whatever the text says", () => {
    const container = render('Look: <img src=x onerror="alert(1)"> and <b>bold</b>');
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("b")).toBeNull();
    expect(container.textContent).toContain('<img src=x onerror="alert(1)">');
  });

  it("opens only safe links, in a new tab, and fetches no remote image", () => {
    const container = render("[site](https://example.org) [bad](javascript:alert(1)) ![logo](https://example.org/x.png)");
    const links = [...container.querySelectorAll("a")];
    const site = links.find((link) => link.textContent === "site");
    expect(site?.getAttribute("href")).toBe("https://example.org");
    expect(site?.getAttribute("target")).toBe("_blank");
    expect(site?.getAttribute("rel")).toBe("noopener noreferrer nofollow");
    expect(links.some((link) => link.getAttribute("href")?.startsWith("javascript:"))).toBe(false);
    expect(container.textContent).toContain("bad");
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("a.image-link")?.textContent).toBe("🖼 logo");
  });

  it("draws a code block with its language, coloured tokens and a copy button", async () => {
    vi.useFakeTimers();
    const copy = vi.fn(async () => true);
    const container = render("```ts\nconst x = 1; // one\n```", hooks(copy));
    const block = container.querySelector(".code-block")!;
    expect(block.classList.contains("streaming")).toBe(false);
    expect(block.querySelector(".code-lang")?.textContent).toBe("ts");
    expect(block.querySelector("code")?.textContent).toBe("const x = 1; // one");
    expect(block.querySelector(".tok-keyword")?.textContent).toBe("const");
    expect(block.querySelector(".tok-comment")?.textContent).toBe("// one");

    const button = block.querySelector<HTMLButtonElement>(".code-copy")!;
    button.click();
    expect(copy).toHaveBeenCalledWith("const x = 1; // one");
    await vi.waitFor(() => expect(button.classList.contains("done")).toBe(true));
    expect(button.textContent).toBe("Copied");
    vi.advanceTimersByTime(2000);
    expect(button.classList.contains("done")).toBe(false);
    expect(button.textContent).toBe("Copy");
  });

  it("shows an unclosed fence as code that is still streaming", () => {
    const container = render("Here:\n```python\nprint(1)");
    const block = container.querySelector(".code-block")!;
    expect(block.classList.contains("streaming")).toBe(true);
    expect(block.querySelector("code")?.textContent).toBe("print(1)");
  });

  it("keeps the nodes of unchanged blocks while an answer streams", () => {
    const container = document.createElement("div");
    renderMarkdown(container, "First paragraph.\n\nSecond", hooks());
    const first = container.firstElementChild;
    const second = container.children[1];
    renderMarkdown(container, "First paragraph.\n\nSecond, longer now.", hooks());
    expect(container.firstElementChild).toBe(first);
    expect(container.children[1]).not.toBe(second);
    expect(container.children[1]?.textContent).toBe("Second, longer now.");
    expect(container.children).toHaveLength(2);
  });

  it("starts over after a reset, and on a container someone else emptied", () => {
    const container = document.createElement("div");
    renderMarkdown(container, "Same text.", hooks());
    const before = container.firstElementChild;
    resetMarkdown(container);
    renderMarkdown(container, "Same text.", hooks());
    expect(container.firstElementChild).not.toBe(before);

    container.replaceChildren();
    renderMarkdown(container, "Same text.", hooks());
    expect(container.children).toHaveLength(1);
    expect(container.textContent).toBe("Same text.");
  });
});

describe("markdownPlainText", () => {
  it("is the words of a document without its markers", () => {
    expect(markdownPlainText("## Hi\n\n**bold** and `code`\n\n- a\n- b")).toBe("Hi\n\nbold and code\n\n• a\n• b");
  });
});
