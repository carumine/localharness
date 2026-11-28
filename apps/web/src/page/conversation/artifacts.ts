/**
 * The artifacts of the open chat, in the sidebar: latest version of each,
 * newest first, each one a link that opens in a new tab.
 *
 * Built from the transcript events the page already renders (bootstrap and
 * stream alike, see protocol/artifacts.ts) and emptied with the log. The link
 * is the host's artifacts server address, which the server serves under its
 * own strict policy; without one the row says why there is nothing to open.
 */

import { ArtifactCollector, artifactLabel, type PublishedArtifact } from "@localharness/protocol/artifacts";
import { byId } from "../core/dom.js";
import { t } from "../core/preferences.js";
import type { AnyRecord } from "../core/state.js";

const panel = byId<HTMLElement>("artifactsPanel");
const list = byId<HTMLElement>("artifactsList");
const collector = new ArtifactCollector();

function row(artifact: PublishedArtifact): HTMLElement {
  const item = document.createElement(artifact.url === undefined ? "div" : "a");
  item.className = "artifact-link";
  if (item instanceof HTMLAnchorElement && artifact.url !== undefined) {
    item.href = artifact.url;
    item.target = "_blank";
    item.rel = "noopener noreferrer";
    item.title = artifact.description ?? t("artifactOpen");
  } else {
    item.classList.add("unavailable");
    item.title = t("artifactNoAddress");
  }
  const title = document.createElement("span");
  title.className = "artifact-title";
  title.textContent = artifact.title;
  const meta = document.createElement("small");
  meta.textContent = artifactLabel(artifact);
  item.append(title, meta);
  return item;
}

function render(): void {
  const artifacts = collector.latest();
  panel.hidden = artifacts.length === 0;
  list.replaceChildren(...artifacts.map(row));
}

/** Feed one transcript event; redraws only when it published an artifact. */
export function trackArtifactEvent(event: AnyRecord): void {
  try {
    if (collector.observe(event as Parameters<ArtifactCollector["observe"]>[0]) !== undefined) render();
  } catch {
    // A malformed event costs its artifact, never the page.
  }
}

/** The log was emptied for another chat or a redraw: so is the list. */
export function resetArtifacts(): void {
  collector.clear();
  render();
}
