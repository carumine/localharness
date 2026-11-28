# @localharness/markdown

Markdown for model output, shared by the web and desktop page and the VS Code
webview: a parser that produces plain data (`parse`), a small table-driven
highlighter that produces tokens (`highlight`), and a renderer that builds
elements one `createElement` at a time (`render`). No `innerHTML` anywhere, no
dependencies, and a stable prefix of a streaming answer is never rebuilt.

Each surface brings its own labels and clipboard through `MarkdownHooks`:

```ts
import { renderMarkdown } from "@localharness/markdown";

renderMarkdown(container, answerText, {
  labels: { copyCode: "Copy", copied: "Copied", code: "code" },
  copy: (text) => navigator.clipboard.writeText(text).then(() => true, () => false),
});
```

The renderer emits these classes, which each surface styles in its own theme:
`code-block` (`streaming` while the fence is open), `code-head`, `code-lang`,
`code-copy` (`done` after a copy), `tok-<kind>` for highlighted tokens,
`inline-code`, `math-inline`, `math-block`, `table-wrap`, `align-left|center|right`,
`task-list`, `task`, `task-box` (`checked`), `li-text` and `image-link`.

See [ARCHITECTURE.md](../../ARCHITECTURE.md).
