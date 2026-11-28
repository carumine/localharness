/**
 * The "Artifacts" section of the chat: the artifacts the active chat
 * published, latest version of each, newest first.
 *
 * Built from the transcript events the webview already receives, local and
 * remote alike (protocol/artifacts.ts), and emptied with the chat. A row
 * asks the extension for an action — preview, open in the browser, save as —
 * and carries the artifact as the transcript stated it; the extension
 * validates it again before touching a file or a URL.
 */

import { ArtifactCollector, artifactLabel, type PublishedArtifact } from "@localharness/protocol/artifacts";
import { vscode } from "./dom.js";

const section = document.getElementById("artifacts") as HTMLDetailsElement;
const summary = document.getElementById("artifactsSummary")!;
const list = document.getElementById("artifactList")!;
const collector = new ArtifactCollector();

type ArtifactAction = "preview" | "browser" | "save";

function post(action: ArtifactAction, artifact: PublishedArtifact): void {
  vscode.postMessage({ type: "artifact_action", action, artifact });
}

function actionButton(label: string, title: string, action: ArtifactAction, artifact: PublishedArtifact): HTMLButtonElement {
  const button = document.createElement("button");
  button.className = "artifact-action";
  button.type = "button";
  button.textContent = label;
  button.title = title;
  button.addEventListener("click", () => post(action, artifact));
  return button;
}

function row(artifact: PublishedArtifact): HTMLElement {
  const item = document.createElement("div");
  item.className = "artifact-row";
  const open = document.createElement("button");
  open.className = "artifact-open";
  open.type = "button";
  open.title = artifact.description ?? `Preview ${artifact.title}`;
  const name = document.createElement("span");
  name.className = "artifact-title";
  name.textContent = artifact.title;
  const meta = document.createElement("span");
  meta.className = "artifact-meta";
  meta.textContent = artifactLabel(artifact);
  open.append(name, meta);
  open.addEventListener("click", () => post("preview", artifact));
  item.append(
    open,
    actionButton("↗", "Open in the browser", "browser", artifact),
    actionButton("⤓", "Save as…", "save", artifact),
  );
  return item;
}

function render(): void {
  const artifacts = collector.latest();
  section.hidden = artifacts.length === 0;
  summary.textContent = `Artifacts · ${artifacts.length}`;
  list.replaceChildren(...artifacts.map(row));
}

/** Feed one transcript event; redraws only when it published an artifact. */
export function observeArtifactEvent(event: unknown): void {
  if (typeof event !== "object" || event === null) return;
  // The collector reads only tool_call_proposed and tool_call_finished; a
  // malformed event costs its artifact, never the renderer.
  try {
    if (collector.observe(event as Parameters<ArtifactCollector["observe"]>[0]) !== undefined) render();
  } catch {
    // Not an event the collector can read.
  }
}

/** A new or switched chat starts with its own artifacts, none yet. */
export function resetArtifacts(): void {
  collector.clear();
  render();
}
