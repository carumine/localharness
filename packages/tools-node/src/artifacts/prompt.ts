/**
 * The system prompt block of a profile with artifacts enabled.
 *
 * Written for the local models first (Qwen, GLM): short rules, one per line,
 * each one a decision the model has to take — when to publish, how to update,
 * what never to put in. The tool description says what the tool does; this
 * block says when it is worth calling, which a schema cannot.
 *
 * Present only with `artifacts.enabled`, like the tool itself: a profile that
 * never publishes pays neither the schema nor these bytes.
 */

export const ARTIFACTS_PROMPT_BLOCK = [
  "[Artifacts. Host instructions for the artifact_publish tool.]",
  "An artifact is a self-contained file the user opens next to the chat, in a browser or on the phone: an HTML page (.html), a Markdown document (.md) or an SVG diagram (.svg).",
  "When: the user asks for a page, report, table, chart or diagram, or the result is easier to look at than to read in chat (measurements, comparisons, a long structured document). Not for short answers, and not for code that belongs in the project.",
  "How: write the file in the workspace with write_file (for example artifacts/<name>.html), then call artifact_publish with its path. HTML: one page, inline CSS and JS, readable in light and dark theme and on a phone.",
  "Update: edit the same file and call artifact_publish again with the same path; it becomes the next version of the same artifact. Do not invent a new file name for a correction.",
  "Never: external scripts, stylesheets, fonts or images (CDNs and remote URLs are blocked), forms that send data, personal data, secrets, tokens or real addresses.",
  "After publishing, tell the user the title and the address or path the tool returned, in one line; do not paste the file into the chat.",
  "[End of artifacts instructions]",
].join("\n");

/** The block for a profile's `artifacts` section; undefined when artifacts are off. */
export function artifactsPromptBlock(artifacts: object | undefined): string | undefined {
  return artifacts === undefined ? undefined : ARTIFACTS_PROMPT_BLOCK;
}
