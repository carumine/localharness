/**
 * The read-only artifacts server: one HTTP listener on ONE address (the
 * profile's `artifacts.serverHost`, typically the machine's Tailscale
 * address, else loopback) that serves the published artifacts and their
 * index, nothing else.
 *
 * What it refuses is the point of the module:
 * - only GET and HEAD;
 * - only `.html`, `.md` and `.svg` files inside the artifacts directory
 *   (resolveWithinArtifacts: lexical and physical checks), plus `/` (a
 *   generated list) and `/index.json`; `server.json` and every other file
 *   stay private;
 * - every HTML page goes out with a Content-Security-Policy that allows
 *   inline CSS and JS and nothing remote — the tool asks for self-sufficient
 *   pages, and the server makes a page that phones home fail instead of leak;
 * - SVG and Markdown never run a script: SVG is served with a policy that
 *   has no script source, Markdown as escaped text inside a fixed page.
 *
 * The server lives in the process that started it. `server.json` records
 * that process so a second host on the same machine reuses a live server
 * instead of fighting for the port; a record left by a dead process is
 * ignored and overwritten.
 */

import { createServer, type Server, type ServerResponse } from "node:http";
import { readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import {
  ARTIFACTS_INDEX_FILENAME,
  ARTIFACTS_SERVER_FILENAME,
  readArtifactIndex,
  resolveWithinArtifacts,
  type ArtifactEntry,
  type ArtifactIndex,
  type ArtifactServerRecord,
} from "./store.js";

export interface ArtifactServerHandle {
  /** Base URL, e.g. `http://100.64.0.7:8087`. */
  url: string;
  host: string;
  port: number;
  close(): Promise<void>;
}

export interface ArtifactServerStatus {
  running: boolean;
  /** True when the live server is this process's own. */
  own: boolean;
  record?: ArtifactServerRecord;
  url?: string;
}

/** Inline CSS/JS, data: and blob: images and fonts; nothing fetched remotely. */
export const ARTIFACT_PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; " +
  "img-src data: blob:; font-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'; " +
  // An opaque origin per page: no cookie, no storage, no reading another artifact, no popup.
  "sandbox allow-scripts";

/** SVG diagrams and the Markdown wrapper: inline styles, data: images, no script. */
export const ARTIFACT_STATIC_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";

/** Servers this process owns, by artifacts directory. */
const ownServers = new Map<string, ArtifactServerHandle>();

function serverRecordPath(directory: string): string {
  return join(directory, ARTIFACTS_SERVER_FILENAME);
}

function baseUrl(host: string, port: number): string {
  return `http://${host.includes(":") ? `[${host}]` : host}:${port}`;
}

/** The record of the last server started on this directory, if readable. */
export async function readArtifactServerRecord(
  directory: string,
): Promise<ArtifactServerRecord | undefined> {
  try {
    const parsed = JSON.parse(
      await readFile(serverRecordPath(directory), "utf8"),
    ) as Partial<ArtifactServerRecord>;
    if (
      typeof parsed.pid !== "number" ||
      typeof parsed.host !== "string" ||
      typeof parsed.port !== "number" ||
      typeof parsed.startedAt !== "string"
    ) {
      return undefined;
    }
    return parsed as ArtifactServerRecord;
  } catch {
    return undefined;
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Whether a server is live for this directory, and where. */
export async function artifactServerStatus(directory: string): Promise<ArtifactServerStatus> {
  const own = ownServers.get(directory);
  if (own !== undefined) {
    return { running: true, own: true, url: own.url, record: await readArtifactServerRecord(directory) };
  }
  const record = await readArtifactServerRecord(directory);
  if (record === undefined || record.pid === process.pid || !processAlive(record.pid)) {
    return { running: false, own: false, ...(record === undefined ? {} : { record }) };
  }
  return { running: true, own: false, record, url: baseUrl(record.host, record.port) };
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

const PAGE_STYLE = `:root { color-scheme: light dark; --fg: #1f2328; --bg: #ffffff; --muted: #59636e; --link: #0969da; }
@media (prefers-color-scheme: dark) { :root { --fg: #e6edf3; --bg: #0d1117; --muted: #9198a1; --link: #4493f8; } }
body { margin: 0 auto; max-width: 52rem; padding: 16px; font: 16px/1.5 system-ui, sans-serif; color: var(--fg); background: var(--bg); }`;

/**
 * A Markdown document, readable on a phone without rendering anything the
 * model wrote as markup: the text is escaped into one wrapped `<pre>`.
 */
export function markdownWrapperPage(title: string, markdown: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
${PAGE_STYLE}
pre { white-space: pre-wrap; overflow-wrap: anywhere; font: 15px/1.55 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
</style></head><body><pre>${escapeHtml(markdown)}</pre></body></html>`;
}

async function listingPage(directory: string): Promise<string> {
  const index = await readArtifactIndex(directory);
  const rows = [...index.artifacts]
    .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt))
    .map(
      (entry) =>
        `<li><a href="/${entry.file.split("/").map(encodeURIComponent).join("/")}">${escapeHtml(entry.title)}</a>` +
        `<small>v${entry.version ?? 1} · ${escapeHtml(entry.kind ?? "html")} · ` +
        `${escapeHtml(entry.publishedAt.slice(0, 16).replace("T", " "))}` +
        `${entry.description === undefined ? "" : ` — ${escapeHtml(entry.description)}`}</small></li>`,
    )
    .join("\n");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Artifacts</title>
<style>
${PAGE_STYLE}
ul { list-style: none; padding: 0; } li { padding: 8px 0; border-bottom: 1px solid color-mix(in srgb, var(--fg) 12%, transparent); }
a { color: var(--link); } small { display: block; color: var(--muted); }
</style></head><body><h1>Artifacts</h1>
${rows === "" ? "<p>Nothing published yet.</p>" : `<ul>\n${rows}\n</ul>`}
</body></html>`;
}

function send(
  response: ServerResponse,
  status: number,
  type: string,
  body: string | Buffer,
  head: boolean,
  extra: Record<string, string> = {},
): void {
  response.writeHead(status, {
    "Content-Type": type,
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    ...extra,
  });
  response.end(head ? undefined : body);
}

/** The index as the network sees it: no absolute path of this machine, no chat id. */
function publicIndex(index: ArtifactIndex): { schemaVersion: 1; artifacts: Partial<ArtifactEntry>[] } {
  return {
    schemaVersion: 1,
    artifacts: index.artifacts.map((entry) => {
      const copy: Partial<ArtifactEntry> = { ...entry };
      delete copy.workspace;
      delete copy.sessionId;
      return copy;
    }),
  };
}

function createArtifactsHttpServer(directory: string, allowedHosts: ReadonlySet<string>): Server {
  return createServer((request, response) => {
    void (async () => {
      const head = request.method === "HEAD";
      // DNS rebinding: another site can point its own name at this address, but
      // its browser still sends that name as Host. Only the authority the tool
      // hands out is answered.
      if (!allowedHosts.has((request.headers.host ?? "").toLowerCase())) {
        send(response, 421, "text/plain; charset=utf-8", "unrecognized host\n", head);
        return;
      }
      if (request.method !== "GET" && !head) {
        send(response, 405, "text/plain; charset=utf-8", "read-only server\n", false, { Allow: "GET, HEAD" });
        return;
      }
      let path: string;
      try {
        path = decodeURIComponent(new URL(request.url ?? "/", "http://artifacts.invalid").pathname);
      } catch {
        send(response, 400, "text/plain; charset=utf-8", "bad request\n", head);
        return;
      }
      if (path === "/" || path === "") {
        send(response, 200, "text/html; charset=utf-8", await listingPage(directory), head, {
          "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
        });
        return;
      }
      if (path === `/${ARTIFACTS_INDEX_FILENAME}`) {
        send(
          response,
          200,
          "application/json; charset=utf-8",
          `${JSON.stringify(publicIndex(await readArtifactIndex(directory)), null, 2)}\n`,
          head,
        );
        return;
      }
      const extension = extname(path).toLowerCase();
      if (extension !== ".html" && extension !== ".svg" && extension !== ".md") {
        send(response, 404, "text/plain; charset=utf-8", "not found\n", head);
        return;
      }
      try {
        const file = await resolveWithinArtifacts(directory, path);
        const body = await readFile(file);
        if (extension === ".svg") {
          send(response, 200, "image/svg+xml; charset=utf-8", body, head, {
            "Content-Security-Policy": ARTIFACT_STATIC_CSP,
          });
        } else if (extension === ".md") {
          send(
            response,
            200,
            "text/html; charset=utf-8",
            markdownWrapperPage(basename(file), body.toString("utf8")),
            head,
            { "Content-Security-Policy": ARTIFACT_STATIC_CSP },
          );
        } else {
          send(response, 200, "text/html; charset=utf-8", body, head, {
            "Content-Security-Policy": ARTIFACT_PAGE_CSP,
          });
        }
      } catch {
        send(response, 404, "text/plain; charset=utf-8", "not found\n", head);
      }
    })().catch(() => {
      if (!response.headersSent) send(response, 500, "text/plain; charset=utf-8", "error\n", false);
      else response.end();
    });
  });
}

/**
 * Start the server of one artifacts directory in this process. `port` 0
 * picks a free port (tests). Fails like `listen` fails — EADDRINUSE,
 * EADDRNOTAVAIL for an address this machine does not have.
 */
export async function startArtifactServer(options: {
  directory: string;
  host: string;
  port: number;
}): Promise<ArtifactServerHandle> {
  const { directory, host } = options;
  const existing = ownServers.get(directory);
  if (existing !== undefined) return existing;
  const allowedHosts = new Set<string>();
  const server = createArtifactsHttpServer(directory, allowedHosts);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : options.port;
  allowedHosts.add(baseUrl(host, port).slice("http://".length).toLowerCase());
  if (host === "127.0.0.1") allowedHosts.add(`localhost:${port}`);
  const record: ArtifactServerRecord = {
    pid: process.pid,
    host,
    port,
    startedAt: new Date().toISOString(),
  };
  await mkdir(directory, { recursive: true });
  await writeFile(serverRecordPath(directory), `${JSON.stringify(record, null, 2)}\n`, "utf8");
  // A server must never keep a CLI process alive on its own.
  server.unref();
  const handle: ArtifactServerHandle = {
    url: baseUrl(host, port),
    host,
    port,
    async close() {
      ownServers.delete(directory);
      await new Promise<void>((resolve) => server.close(() => resolve()));
      const current = await readArtifactServerRecord(directory);
      if (current?.pid === process.pid && current.port === port) {
        await rm(serverRecordPath(directory), { force: true });
      }
    },
  };
  ownServers.set(directory, handle);
  return handle;
}

/** Close this process's server of a directory. False when it has none. */
export async function stopArtifactServer(directory: string): Promise<boolean> {
  const own = ownServers.get(directory);
  if (own === undefined) return false;
  await own.close();
  return true;
}

/**
 * The URL a publish can return: a live server of this directory (own or
 * another host's on the same machine), else one started now. Undefined when
 * it cannot start; the publish itself never depends on the server.
 */
export async function ensureArtifactServer(options: {
  directory: string;
  host: string;
  port: number;
}): Promise<string | undefined> {
  const status = await artifactServerStatus(options.directory);
  if (status.running && status.url !== undefined) return status.url;
  try {
    return (await startArtifactServer(options)).url;
  } catch {
    return undefined;
  }
}
