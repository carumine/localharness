/**
 * The collapsible detail block shared by every tool call.
 *
 * The summary carries the action title and, when the outcome needs words as
 * well as a colour, a short status. The request, live progress, output and
 * host audit live in the body, so they cannot make a closed transcript row
 * grow. Native `<details>` supplies both pointer and keyboard disclosure;
 * the keydown handler also makes that behaviour explicit in DOM test
 * environments which do not implement summary's default keyboard action.
 *
 * Long output is clipped rather than paged away: the head is what tells you
 * whether the command did what it said, and the rest is one click behind a
 * button that reports how much it is hiding.
 */

import { followTail } from "./dom.js";

/** Beyond this many characters the output is folded behind a button. */
const CLIPPED_CHARS = 1400;

export interface CommandIo {
  readonly details: HTMLDetailsElement;
  /** The disclosure title, also used by the renderer for the final outcome. */
  readonly summary: HTMLElement;
  /** The stable action title, without the optional status word. */
  readonly label: HTMLElement;
  /** The body shared with the host verification audit. */
  readonly body: HTMLElement;
  /** Fill in the answer once the call finishes. */
  setOutput(text: string): void;
  /** Set the optional visible status and its screen-reader equivalent. */
  setStatus(text: string, accessibleState?: string): void;
  /** Show transient progress inside the disclosure, never in its summary. */
  setProgress(text: string): void;
  clearProgress(): void;
  /** Add a real detail row, such as an unasked warning or an LSP result. */
  addDetail(text: string, kind?: string): HTMLElement;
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
  git_diff: "path",
  git_log: "path",
  git_blame: "path",
  web_fetch: "url",
  web_search: "query",
  get_diagnostics: "file",
};

/** The command string to display, or undefined when the JSON request is clearer. */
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
  summary.className = "command-summary";
  const label = document.createElement("span");
  label.className = "chip-label";
  label.textContent = existingLabel?.textContent || "▶ Running command";
  const status = document.createElement("span");
  status.className = "chip-status";
  summary.append(label, status);
  summary.setAttribute("aria-expanded", "false");
  summary.setAttribute("aria-label", `${label.textContent} · running`);
  details.addEventListener("toggle", () => {
    summary.setAttribute("aria-expanded", details.open ? "true" : "false");
  });
  summary.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " " && event.key !== "Spacebar") return;
    event.preventDefault();
    details.open = !details.open;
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

  const setStatus = (text: string, accessibleState = text): void => {
    status.textContent = text ? ` · ${text}` : "";
    status.className = text ? `chip-status status-${text}` : "chip-status";
    summary.setAttribute(
      "aria-label",
      `${label.textContent} · ${accessibleState || "running"}`,
    );
  };
  let progress: HTMLElement | undefined;
  let moreButton: HTMLButtonElement | undefined;

  return {
    details,
    summary,
    label,
    body: grid,
    setStatus,
    setProgress(text: string): void {
      if (!progress) {
        progress = document.createElement("div");
        progress.className = "io-progress";
        if (typeof grid.insertBefore === "function") {
          grid.insertBefore(progress, outputText);
        } else {
          // The lightweight DOM used by the extension's build check implements
          // appendChild but not insertBefore.
          grid.appendChild(progress);
        }
      }
      progress.textContent = text;
      followTail();
    },
    clearProgress(): void {
      progress?.remove();
      progress = undefined;
    },
    addDetail(text: string, kind = "note"): HTMLElement {
      const row = appendText(grid, text, kind);
      followTail();
      return row;
    },
    setOutput(text: string): void {
      moreButton?.remove();
      moreButton = undefined;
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
      moreButton = more;
      more.className = "io-more";
      more.textContent = `show all (+${text.length - CLIPPED_CHARS} characters)`;
      more.addEventListener("click", () => {
        outputText.textContent = text;
        more.remove();
        moreButton = undefined;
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
