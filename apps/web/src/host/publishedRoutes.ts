/**
 * The artifact hub's two routes on this host.
 *
 *   POST /api/published   a machine with the PUSH token deposits one copy.
 *   GET  /a/…             a person with the CHAT token (cookie or bearer) reads it.
 *
 * Two credentials for two different things, which is why the push route is
 * dispatched BEFORE the shared-token gate in `server.ts`: the publisher is a
 * host, not a browser. It has no session cookie, cannot do the `?token=`
 * handshake, and must not be given the chat token just to hand over a file.
 * The push token writes and nothing else — it cannot read the listing, cannot
 * open a page, cannot touch the chat.
 *
 * Reading is never anonymous. A hub is typically reachable from a whole private
 * network (a LAN, a tailnet, whatever a reverse proxy admits), so an open `/a/`
 * would publish every page to every device that can route to it. The
 * local artifacts server can afford to be open because it binds one address;
 * a hub lives on the chat's own origin and inherits whoever the chat lets in.
 *
 * Pages go out with the same policies the local artifacts server uses: HTML in
 * a `sandbox` (opaque origin: no cookie, no storage, no reading the chat it is
 * served next to), SVG with no script source at all, Markdown escaped into a
 * fixed page. Serving a page on the chat's origin is only safe while that holds.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import {
  ARTIFACT_PAGE_CSP,
  ARTIFACT_STATIC_CSP,
  markdownWrapperPage,
} from "@localharness/tools-node";
import {
  ARTIFACT_PUSH_MAX_BASE64_CHARS,
  artifactUrlUnder,
  parseArtifactPush,
  type ArtifactPushRejectionCode,
} from "@localharness/protocol";
import { bearerToken, tokenMatches } from "./authToken.js";
import {
  PUBLISHED_INDEX_FILENAME,
  publishedKindOf,
  type PublishedEntry,
  type PublishedIngestResult,
  type PublishedStore,
} from "./publishedStore.js";

/** Where a host pushes one copy. */
export const PUBLISHED_PUSH_PATH = "/api/published";

/** Where a person reads them. */
export const PUBLISHED_VIEW_PREFIX = "/a";

/** Whether a request path is one of the hub's read routes. */
export function underViewPrefix(pathname: string, viewPrefix: string): boolean {
  return pathname === viewPrefix || pathname.startsWith(`${viewPrefix}/`);
}

/**
 * Whether an operator-named `--published-base-url` points at the routes this
 * host actually serves.
 *
 * The prefix carries its own slash, so the test is `endsWith` on it and not
 * `=== /<prefix>`: behind a proxy the path may be `/chat/a`, and a check that
 * added a second slash would refuse every correct value — the failure mode is
 * a hub that cannot start at all, which is why this is a function of its own
 * and not an expression inside the startup path.
 */
export function isHubBaseUrl(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).pathname.endsWith(PUBLISHED_VIEW_PREFIX);
  } catch {
    return false;
  }
}

/**
 * Ceiling of one push body: the base64 of the largest legal page plus room for
 * the JSON around it. Deliberately NOT the web app's own body limit — a 20 MiB
 * page is 27 MiB of base64, so the shared limit would refuse the largest
 * artifact the protocol allows.
 */
export const MAX_PUSH_BODY_BYTES = ARTIFACT_PUSH_MAX_BASE64_CHARS + 64 * 1024;

export interface PublishedHubOptions {
  store: PublishedStore;
  /** The push token, already read and checked from its file. */
  pushToken: string;
  /**
   * Base of the address handed out, e.g. `https://chat.example.org/a`. The
   * publisher puts this in the transcript, so it is the address the user
   * opens: behind a proxy this is the public name, not this socket's.
   */
  publicBaseUrl: string;
}

export interface PublishedHub {
  pushPath: string;
  viewPrefix: string;
  /** The address handed out for a page, as the operator named it. */
  publicBaseUrl: string;
  /** Answer one push. Called before the shared-token gate. */
  handlePush(request: IncomingMessage, response: ServerResponse): Promise<void>;
  /** Answer one read under `viewPrefix`. Called after the gate. */
  handleView(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void>;
}

function send(
  response: ServerResponse,
  status: number,
  contentType: string,
  body: string | Buffer,
  head: boolean,
  extra: Record<string, string> = {},
): void {
  response.writeHead(status, {
    "content-type": contentType,
    "content-length": String(Buffer.byteLength(body)),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "x-robots-tag": "noindex, nofollow",
    ...extra,
  });
  response.end(head ? undefined : body);
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  send(response, status, "application/json; charset=utf-8", `${JSON.stringify(value)}\n`, false);
}

function sendError(
  response: ServerResponse,
  status: number,
  code: string,
  message: string,
): void {
  sendJson(response, status, { ok: false, error: code, code, message });
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

const LISTING_STYLE = `:root { color-scheme: light dark; --fg: #1f2328; --bg: #ffffff; --muted: #59636e; --link: #0969da; }
@media (prefers-color-scheme: dark) { :root { --fg: #e6edf3; --bg: #0d1117; --muted: #9198a1; --link: #4493f8; } }
body { margin: 0 auto; max-width: 52rem; padding: 16px; font: 16px/1.5 system-ui, sans-serif; color: var(--fg); background: var(--bg); }
ul { list-style: none; padding: 0; } li { padding: 8px 0; border-bottom: 1px solid color-mix(in srgb, var(--fg) 12%, transparent); }
a { color: var(--link); } small { display: block; color: var(--muted); }`;

/** One row of the listing: a link under this hub's own prefix. */
function listingRow(entry: PublishedEntry, viewPrefix: string): string {
  const href = `${viewPrefix}/${entry.file.split("/").map(encodeURIComponent).join("/")}`;
  const meta = [
    `v${entry.version}`,
    entry.kind,
    entry.publishedAt.slice(0, 16).replace("T", " "),
    ...(entry.origin === undefined ? [] : [entry.origin]),
  ].join(" · ");
  return (
    `<li><a href="${href}">${escapeHtml(entry.title)}</a>` +
    `<small>${escapeHtml(meta)}` +
    `${entry.description === undefined ? "" : ` — ${escapeHtml(entry.description)}`}</small></li>`
  );
}

function listingPage(entries: readonly PublishedEntry[], viewPrefix: string): string {
  const rows = entries.map((entry) => listingRow(entry, viewPrefix)).join("\n");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Published artifacts</title>
<style>
${LISTING_STYLE}
</style></head><body><h1>Published artifacts</h1>
${rows === "" ? "<p>Nothing published yet.</p>" : `<ul>\n${rows}\n</ul>`}
</body></html>`;
}

/** What a store refusal means on the wire. */
function ingestStatus(result: Extract<PublishedIngestResult, { ok: false }>): number {
  switch (result.code) {
    case "CONFLICT":
      return 409;
    case "QUOTA":
      return 507;
    case "WRITE_FAILED":
      // A disk that refused once may accept the retry: the client retries 5xx.
      return 500;
    default:
      return 400;
  }
}

/** The protocol's own rejection codes, all of them "this body is wrong". */
function pushRejectionStatus(code: ArtifactPushRejectionCode): number {
  return code === "PUSH_TOO_LARGE" ? 413 : 400;
}

/**
 * Read a push body, bounded.
 *
 * `Content-Length` is a claim, so it is checked as a cheap rejection and again
 * against the bytes that arrive. A body that goes over the limit is refused
 * and the connection is closed by the caller: an unread remainder on a
 * keep-alive connection would otherwise be read as the next request.
 */
async function readPushBody(request: IncomingMessage): Promise<string> {
  const declared = Number(request.headers["content-length"] ?? 0);
  if (Number.isFinite(declared) && declared > MAX_PUSH_BODY_BYTES) {
    throw new PushBodyError(413, "PUSH_TOO_LARGE", `a push body may not exceed ${MAX_PUSH_BODY_BYTES} bytes`);
  }
  const chunks: Buffer[] = [];
  let received = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    received += buffer.length;
    if (received > MAX_PUSH_BODY_BYTES) {
      throw new PushBodyError(413, "PUSH_TOO_LARGE", `a push body may not exceed ${MAX_PUSH_BODY_BYTES} bytes`);
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

class PushBodyError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "PushBodyError";
  }
}

export function createPublishedHub(options: PublishedHubOptions): PublishedHub {
  const { store, pushToken, publicBaseUrl } = options;
  const viewPrefix = PUBLISHED_VIEW_PREFIX;

  async function handlePush(request: IncomingMessage, response: ServerResponse): Promise<void> {
    // The push token first, before a single byte of body is read: an
    // unauthenticated stranger must not be able to make this host buffer 28 MB.
    // A refusal that has not read the body closes the connection instead of
    // putting it back in the pool: an unread request body left on a keep-alive
    // socket is read as the next request on it, and a body this route refuses
    // is exactly the body it does not want to drain.
    const refuse = (status: number, code: string, message: string): void => {
      response.setHeader("connection", "close");
      sendError(response, status, code, message);
    };
    if (!tokenMatches(bearerToken(request.headers.authorization), pushToken)) {
      refuse(401, "UNAUTHORIZED", "the push token is not valid for this hub");
      return;
    }
    const contentType = String(request.headers["content-type"] ?? "");
    if (contentType !== "" && !contentType.toLowerCase().startsWith("application/json")) {
      refuse(415, "PUSH_CONTENT_TYPE", "a push must be application/json");
      return;
    }

    let body: string;
    try {
      body = await readPushBody(request);
    } catch (error) {
      if (error instanceof PushBodyError) {
        refuse(error.status, error.code, error.message);
        return;
      }
      sendError(response, 400, "PUSH_BODY", "the push body could not be read");
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      sendError(response, 400, "PUSH_JSON", "the push body is not valid JSON");
      return;
    }

    const push = parseArtifactPush(parsed);
    if (!push.ok) {
      sendError(response, pushRejectionStatus(push.code), push.code, push.message);
      return;
    }

    const result = await store.accept(push.push);
    if (!result.ok) {
      sendError(response, ingestStatus(result), result.code, result.message);
      return;
    }
    const url = artifactUrlUnder(publicBaseUrl, result.entry.file);
    sendJson(response, 200, { ok: true, duplicate: result.duplicate, id: result.entry.id, url });
  }

  async function handleView(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
  ): Promise<void> {
    const method = request.method ?? "GET";
    const head = method === "HEAD";
    if (method !== "GET" && !head) {
      send(response, 405, "text/plain; charset=utf-8", "read-only\n", false, { Allow: "GET, HEAD" });
      return;
    }

    // `/a` and `/a/` are the listing; everything else is one page or the index.
    const rest = decodeSafely(url.pathname.slice(viewPrefix.length)) ?? "";
    const relative = rest.startsWith("/") ? rest.slice(1) : rest;

    if (relative === "" || relative === "index.html") {
      const entries = await store.list();
      send(
        response,
        200,
        "text/html; charset=utf-8",
        listingPage(entries, viewPrefix),
        head,
        { "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'" },
      );
      return;
    }

    if (relative === PUBLISHED_INDEX_FILENAME) {
      const entries = await store.list();
      send(
        response,
        200,
        "application/json; charset=utf-8",
        `${JSON.stringify({ schemaVersion: 1, artifacts: entries }, null, 2)}\n`,
        head,
      );
      return;
    }

    // A stable bookmark: `/a/latest/<name>` follows the newest version of a
    // name, so a link written down once keeps working across republishes.
    if (relative.startsWith("latest/")) {
      const name = relative.slice("latest/".length);
      const newest = isName(name) ? await store.newestByName(name) : undefined;
      if (newest === undefined) {
        send(response, 404, "text/plain; charset=utf-8", "not found\n", head);
        return;
      }
      response.writeHead(303, {
        location: `${viewPrefix}/${newest.file.split("/").map(encodeURIComponent).join("/")}`,
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-robots-tag": "noindex, nofollow",
      });
      response.end();
      return;
    }

    const kind = publishedKindOf(relative);
    if (kind === undefined) {
      send(response, 404, "text/plain; charset=utf-8", "not found\n", head);
      return;
    }

    let absolute: string;
    try {
      absolute = await store.resolveForServing(`/${relative}`);
    } catch {
      send(response, 404, "text/plain; charset=utf-8", "not found\n", head);
      return;
    }
    let content: Buffer;
    try {
      content = await readFile(absolute);
    } catch {
      send(response, 404, "text/plain; charset=utf-8", "not found\n", head);
      return;
    }

    if (kind === "svg") {
      send(response, 200, "image/svg+xml; charset=utf-8", content, head, {
        "content-security-policy": ARTIFACT_STATIC_CSP,
      });
      return;
    }
    if (kind === "markdown") {
      send(
        response,
        200,
        "text/html; charset=utf-8",
        markdownWrapperPage(basename(absolute), content.toString("utf8")),
        head,
        { "content-security-policy": ARTIFACT_STATIC_CSP },
      );
      return;
    }
    send(response, 200, "text/html; charset=utf-8", content, head, {
      "content-security-policy": ARTIFACT_PAGE_CSP,
    });
  }

  return { pushPath: PUBLISHED_PUSH_PATH, viewPrefix, publicBaseUrl, handlePush, handleView };
}

/** `/a/latest/<name>` only takes the slug shape the store writes. */
function isName(candidate: string): boolean {
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(candidate) && candidate.length <= 120;
}

/** Decode a path, or undefined when the client sent something undecodable. */
function decodeSafely(value: string): string | undefined {
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
}
