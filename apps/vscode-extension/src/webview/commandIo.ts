/**
 * The collapsible detail block for tool calls whose input is worth reading
 * verbatim.
 *
 * A chip says what the assistant is about to do; for most tools that is
 * enough, because the argument is a path already named in the label. A command
 * or file reading is different: the exact command/path and its output are
 * useful when auditing a run, but should not expand every transcript row.
 * Keep both behind a native disclosure
 * control so the transcript stays compact until the reader asks for details.
 *
 * Long output is clipped rather than paged away: the head is what tells you
 * whether the command did what it said, and the rest is one click behind a
 * button that reports how much it is hiding.
 */

import { followTail } from "./dom.js";

/** Beyond this many characters the output is folded behind a button. */
const CLIPPED_CHARS = 1400;

export interface CommandIo {
  /** The disclosure title, also used by the renderer for the final outcome. */
  summary: HTMLElement;
  /** Fill in the answer once the call finishes. */
  setOutput(text: string): void;
}

/**
 * Tools whose raw input belongs on screen, mapped to the argument to show.
 * `run_tests` is absent on purpose: it takes a path, not a command line, and
 * its label already says everything the argument would.
 */
const VERBATIM_INPUT: Record<string, string> = {
  run_command: "command",
  start_process: "command",
  read_file: "path",
  search_text: "query",
  find_files: "pattern",
  web_fetch: "url",
  web_search: "query",
  git_diff: "path",
  git_log: "path",
  git_blame: "path",
  get_dependencies: "file",
  get_definition: "file",
  get_references: "file",
  get_diagnostics: "file",
  rename_symbol: "file",
};

/** The command string to display, or undefined when no detail disclosure is needed. */
export function verbatimInput(request: {
  name: string;
  arguments: Record<string, unknown>;
}): string | undefined {
  const key = VERBATIM_INPUT[request.name];
  if (key === undefined) return undefined;
  const value = request.arguments[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Draw a closed disclosure and leave the output waiting for the outcome. */
export function renderCommandIo(
  parent: HTMLElement,
  input: string,
  existingLabel?: HTMLElement,
): CommandIo {
  const details = document.createElement("details");
  details.className = "command-details";
  details.open = false;
  const summary = document.createElement("summary");
  summary.className = existingLabel?.className || "chip-label";
  summary.textContent = existingLabel?.textContent || "▶ Running command";
  if (typeof summary.setAttribute === "function") {
    summary.setAttribute("aria-expanded", "false");
  }
  details.addEventListener("toggle", () => {
    if (typeof summary.setAttribute === "function") {
      summary.setAttribute("aria-expanded", details.open ? "true" : "false");
    }
  });
  if (existingLabel) existingLabel.remove();
  parent.appendChild(details);
  details.appendChild(summary);

  const grid = document.createElement("div");
  grid.className = "io";
  appendText(grid, input, "in");

  const outputText = appendText(grid, "", "out");
  outputText.classList.add("empty");
  outputText.textContent = "…";
  details.appendChild(grid);
  followTail();

  return {
    summary,
    setOutput(text: string): void {
      outputText.classList.remove("empty");
      if (text.length === 0) {
        outputText.classList.add("empty");
        // Silence is an answer, and saying so beats an empty box the reader
        // cannot tell from a rendering bug.
        outputText.textContent = "(no output)";
        return;
      }
      if (text.length <= CLIPPED_CHARS) {
        outputText.textContent = text;
        followTail();
        return;
      }
      outputText.textContent = text.slice(0, CLIPPED_CHARS);
      const more = document.createElement("button");
      more.className = "io-more";
      more.textContent = `show all (+${text.length - CLIPPED_CHARS} characters)`;
      more.addEventListener("click", () => {
        outputText.textContent = text;
        more.remove();
        followTail();
      });
      grid.appendChild(more);
      followTail();
    },
  };
}

function appendText(
  grid: HTMLElement,
  text: string,
  kind: string,
): HTMLElement {
  const textNode = document.createElement("pre");
  textNode.className = `io-text ${kind}`;
  textNode.textContent = text;
  grid.appendChild(textNode);
  return textNode;
}
