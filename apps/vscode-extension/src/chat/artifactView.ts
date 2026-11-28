/**
 * What the chat's "Artifacts" section opens, decided without VS Code.
 *
 * The webview lists the artifacts of the active chat from the transcript
 * events it already receives (protocol/artifacts.ts) and asks the extension
 * for one of three actions: preview, open in the browser, save as. This
 * module holds everything about those actions that can be tested without an
 * editor: re-validating what the webview sent, finding the bytes (the local
 * copy, or the host's artifacts server in remote mode) and building the
 * preview document.
 *
 * The preview is where the risk is, and the rules are fixed here:
 * - HTML runs inside an iframe with `sandbox="allow-scripts"` and no
 *   `allow-same-origin`: its scripts get an opaque origin, never the
 *   webview's, and the document policy allows nothing remote;
 * - SVG is an `<img>` of a data: URL, which never runs a script;
 * - Markdown, local or remote, is escaped text in a `<pre>`: nothing it
 *   names is fetched when it is opened.
 */

import { readFile } from "node:fs/promises";
import {
  ARTIFACT_EXTENSIONS,
  ARTIFACT_OBSERVATION_PREFIX,
  parseArtifactObservation,
  type PublishedArtifact,
} from "@localharness/protocol";
import type { LocalHarnessConfig } from "@localharness/core";
import { localArtifactPath } from "@localharness/host";
import { artifactsDirectory, resolveWithinArtifacts } from "@localharness/tools-node";

export type ArtifactAction = "preview" | "browser" | "save";

export interface ArtifactActionMessage {
  action: ArtifactAction;
  artifact: PublishedArtifact;
}

/** Where the bytes of an artifact come from: this machine, or a remote host. */
export type ArtifactSource =
  | { mode: "local"; config: Pick<LocalHarnessConfig, "artifacts"> }
  | { mode: "remote"; label: string };

export type ArtifactContent =
  | { ok: true; content: Buffer; localPath?: string }
  | { ok: false; message: string };

const ACTIONS: ReadonlySet<string> = new Set<ArtifactAction>(["preview", "browser", "save"]);

/** Longest artifact the preview loads; the store's ceiling is 20 MiB. */
const MAX_PREVIEW_BYTES = 20 * 1_024 * 1_024;
const FETCH_TIMEOUT_MS = 5_000;

/**
 * Re-validate an action the webview posted: the artifact goes through the
 * same strict parser as the transcript line, so a forged path or URL never
 * reaches the filesystem or the browser.
 */
export function parseArtifactAction(message: unknown): ArtifactActionMessage | undefined {
  if (typeof message !== "object" || message === null) return undefined;
  const record = message as Record<string, unknown>;
  if (record.type !== "artifact_action" || typeof record.action !== "string" || !ACTIONS.has(record.action)) {
    return undefined;
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(record.artifact);
  } catch {
    return undefined;
  }
  if (typeof serialized !== "string") return undefined;
  const artifact = parseArtifactObservation(`${ARTIFACT_OBSERVATION_PREFIX}${serialized}`);
  return artifact === undefined ? undefined : { action: record.action as ArtifactAction, artifact };
}

/** A URL on the loopback interface: on another machine it points at the wrong host. */
export function isLoopbackUrl(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  return host === "localhost" || host === "[::1]" || host === "::1" || /^127\./.test(host);
}

/**
 * Why a remote artifact cannot be opened from here, or undefined when its
 * URL is worth trying.
 */
export function remoteArtifactProblem(artifact: PublishedArtifact, label: string): string | undefined {
  if (artifact.url === undefined) {
    return `The host ${label} published "${artifact.title}" without an address: its artifacts server did not start. The copy stays on the host.`;
  }
  if (isLoopbackUrl(artifact.url)) {
    return `The host ${label} serves artifacts on its loopback address (${artifact.url}), which this machine cannot reach. Set artifacts.serverHost in the host's profile to its Tailscale address.`;
  }
  return undefined;
}

async function fetchArtifact(
  url: string,
  label: string,
  fetchImpl: typeof fetch,
): Promise<ArtifactContent> {
  try {
    const response = await fetchImpl(url, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      redirect: "error",
    });
    if (!response.ok) {
      return { ok: false, message: `The artifacts server of ${label} answered ${response.status} for ${url}.` };
    }
    const content = Buffer.from(await response.arrayBuffer());
    if (content.byteLength > MAX_PREVIEW_BYTES) {
      return { ok: false, message: `The artifact at ${url} is larger than ${MAX_PREVIEW_BYTES} bytes.` };
    }
    return { ok: true, content };
  } catch (error) {
    return {
      ok: false,
      message: `The artifacts server of ${label} is not reachable at ${url} (${error instanceof Error ? error.message : String(error)}). Is this machine on the same tailnet, and does artifacts.serverHost name an address it can reach?`,
    };
  }
}

/**
 * The bytes of an artifact. Local: the copy in the profile's artifacts
 * folder, confined to it physically (resolveWithinArtifacts), else the
 * server URL. Remote: the host's artifacts server, when its URL can work
 * from here. Markdown from a remote server is the wrapper page, so the
 * text is read back out of its `<pre>`.
 */
export async function loadArtifactContent(
  artifact: PublishedArtifact,
  source: ArtifactSource,
  fetchImpl: typeof fetch = fetch,
): Promise<ArtifactContent> {
  if (source.mode === "local") {
    const path = localArtifactPath(source.config, artifact);
    if (path !== undefined && source.config.artifacts) {
      try {
        const confined = await resolveWithinArtifacts(
          artifactsDirectory(source.config.artifacts),
          `/${artifact.file}`,
        );
        return { ok: true, content: await readFile(confined), localPath: confined };
      } catch {
        // Not in this profile's folder (another profile published it): try the server.
      }
    }
    if (artifact.url !== undefined) return fetchArtifact(artifact.url, "this machine", fetchImpl);
    return {
      ok: false,
      message: `The copy of "${artifact.title}" is not in the artifacts folder of the active profile, and it has no server address.`,
    };
  }
  const problem = remoteArtifactProblem(artifact, source.label);
  if (problem !== undefined) return { ok: false, message: problem };
  const fetched = await fetchArtifact(artifact.url!, source.label, fetchImpl);
  if (!fetched.ok || artifact.kind !== "markdown") return fetched;
  return { ok: true, content: Buffer.from(markdownFromWrapper(fetched.content.toString("utf8")), "utf8") };
}

/** The text of the server's Markdown wrapper page, unescaped. */
export function markdownFromWrapper(page: string): string {
  const match = /<pre>([\s\S]*)<\/pre>/.exec(page);
  if (!match) return page;
  return match[1]!.replace(/&#(\d+);/g, (_all, code: string) => String.fromCharCode(Number(code)));
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * The policy of the HTML preview document. A srcdoc frame inherits it, so it
 * is the artifact's policy too: inline CSS and JS, data: and blob: media,
 * nothing fetched remotely, no form submission.
 */
export const HTML_PREVIEW_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; " +
  "img-src data: blob:; font-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'";

/** SVG and Markdown previews: no script source at all. */
export const STATIC_PREVIEW_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'";

/** The preview document of one artifact. */
export function artifactPreviewHtml(artifact: PublishedArtifact, content: Buffer): string {
  const title = escapeHtml(`${artifact.title} · v${artifact.version}`);
  if (artifact.kind === "html") {
    return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${HTML_PREVIEW_CSP}">
<title>${title}</title>
<style>html, body { margin: 0; height: 100%; overflow: hidden; } iframe { display: block; border: 0; width: 100%; height: 100%; background: #fff; }</style>
</head><body><iframe sandbox="allow-scripts" referrerpolicy="no-referrer" title="${title}" srcdoc="${escapeHtml(content.toString("utf8"))}"></iframe></body></html>`;
  }
  const body =
    artifact.kind === "svg"
      ? `<img alt="${title}" src="data:image/svg+xml;base64,${content.toString("base64")}">`
      : `<pre>${escapeHtml(content.toString("utf8"))}</pre>`;
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${STATIC_PREVIEW_CSP}">
<title>${title}</title>
<style>body { margin: 0; padding: 12px 16px; color: var(--vscode-foreground); font-family: var(--vscode-font-family); }
img { max-width: 100%; height: auto; background: #fff; } pre { white-space: pre-wrap; overflow-wrap: anywhere; font-family: var(--vscode-editor-font-family, monospace); }</style>
</head><body>${body}</body></html>`;
}

/** A message posted to the preview when the bytes cannot be had. */
export function artifactProblemHtml(message: string): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${STATIC_PREVIEW_CSP}">
<style>body { padding: 16px; color: var(--vscode-foreground); font-family: var(--vscode-font-family); }</style>
</head><body><p>${escapeHtml(message)}</p></body></html>`;
}

/** `bench-v2.html`: the suggested name of a saved copy. */
export function artifactSaveName(artifact: PublishedArtifact): string {
  return `${artifact.name}-v${artifact.version}${ARTIFACT_EXTENSIONS[artifact.kind]}`;
}
