/**
 * Markdown for model output, shared by every surface that draws an answer.
 *
 * The web and desktop page and the VS Code webview render the same answers,
 * and until this package each had its own reading of them: the page a full
 * dialect with tables, lists and coloured code, the webview fenced code and
 * bold only. One parser, one highlighter and one renderer now serve both, so an
 * answer looks the same wherever it is read.
 *
 * Three layers, each usable alone: `parse` turns text into plain data,
 * `highlight` turns code into tokens, `render` turns both into elements without
 * ever building markup from a string. Nothing here depends on anything: the
 * package is a leaf, and the surfaces bring their own labels and clipboard
 * through `MarkdownHooks`.
 */
export {
  type Align,
  type Block,
  type Inline,
  type ListItem,
  type TopLevelBlock,
  inlineText,
  parseInline,
  parseMarkdown,
  parseTopLevel,
  safeHref,
} from "./parse.js";
export { highlight, languageOf, MAX_HIGHLIGHT_CHARS, type Token, type TokenKind } from "./highlight.js";
export {
  icon,
  type MarkdownHooks,
  type MarkdownLabels,
  markdownPlainText,
  renderMarkdown,
  resetMarkdown,
} from "./render.js";
