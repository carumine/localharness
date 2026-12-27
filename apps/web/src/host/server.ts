/**
 * The loopback HTTP adapter: the only part of the web host a browser touches.
 *
 * It owns no agent state. The session composed in `session.ts` decides what
 * happens; this module decides only WHO is allowed to ask, and translates the
 * answer into HTTP. Everything below is therefore admission, not behaviour.
 *
 * Four independent checks stand between a request and the session, and the
 * order they run in is itself the policy:
 *
 *   1. `Host` must name this server's own loopback address (every request);
 *   2. `/api/` requires the session cookie handed out with the page;
 *   3. anything that changes state must be a POST;
 *   4. a POST must carry a same-origin `Origin` and a JSON content type.
 *
 * A read can therefore pass with 1 + 2; a write cannot pass without all four.
 *
 * With `--auth-token-file` one more check runs right after the first, on every
 * request, the page included: the shared token as `Authorization: Bearer`, or
 * the session cookie, which is then handed out only to a caller that showed
 * the token (`GET /?token=…`, redirected at once so the token leaves the
 * address bar). Without the option nothing below changes.
 * The server also binds to 127.0.0.1 explicitly, so none of this is the first
 * line of defence — it is what remains if the first line is ever moved.
 *
 * Five static files answer after check 1 alone, token or not: the web app
 * manifest, the service worker and the three app icons. They are the same
 * bytes for everyone, carry nothing of the session, and are fetched by the
 * browser or the phone's Home Screen without the page's cookie (a manifest is
 * requested without credentials, an icon by the operating system).
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { basename, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { deleteChat, resolveChatPath } from "@localharness/tools-node";
import { WEB_HTML, WEB_STYLES } from "../page/assets.js";
import { SERVICE_WORKER_JS, TOKEN_PAGE_HTML, TOKEN_PAGE_STYLE_HASH, WEB_MANIFEST } from "../page/pwa.js";
import type { SubscriptionSummary } from "../notify/pushStore.js";
import { APP_ICON_SIZES, appIcon } from "./appIcons.js";
import { bearerToken, tokenMatches } from "./authToken.js";
import { underViewPrefix, type PublishedHub } from "./publishedRoutes.js";
import type { WebDecision } from "./decisions.js";
import type { MirrorHttp, MirrorRoutes } from "./mirrorRoutes.js";
import type { WebPermissionMode, WebSession } from "./session.js";
import type { WebSshMode } from "./session.js";
import { speakableLocale } from "../voice/speakable.js";
import { MAX_SPEECH_REQUEST_CHARS, speakableText, synthesize } from "../voice/speech.js";
import { transcribe, wavFromBase64 } from "../voice/transcription.js";

/** Ceiling for a request body, sized for an image attachment rather than a chat message. */
const MAX_REQUEST_BYTES = 20 * 1024 * 1024;
/** Ceiling for one browser download, independent of the mutation upload limit. */
const MAX_ARTIFACT_BYTES = 100 * 1024 * 1024;
/** Name of the per-process session cookie issued when the page is served. */
const COOKIE_NAME = "localharness_web_session";

interface HttpError extends Error {
  statusCode?: number;
}

export interface WebServerHandle {
  origin: string;
  close(): Promise<void>;
}

export interface WebServerBinding {
  host: string;
  allowedHosts: readonly string[];
  /** The shared token of `--auth-token-file`; absent, the surface authenticates no one. */
  authToken?: string;
  /** Phone notifications; absent (the desktop shell), the `/api/push` routes answer 404. */
  notifications?: WebNotificationRoutes;
  /**
   * Copies of chats running on other machines, shown here. Absent, this hub
   * mirrors nothing: no `/api/mirror` path is a route, so an owner's request
   * meets the ordinary authentication (401) and a page is offered no list.
   */
  mirror?: MirrorRoutes;
  /**
   * The artifact hub: another machine's published pages, deposited over HTTP
   * and read here. Absent (every host but the hub), `/api/published` and the
   * `/a/…` routes answer 404 and nothing is ever written by a stranger.
   */
  published?: PublishedHub;
}

/** What the `/api/push` routes need from the host: its push store and its notifier. */
export interface WebNotificationRoutes {
  /** The VAPID public key, created on first use. */
  publicKey(): Promise<string>;
  list(): Promise<SubscriptionSummary[]>;
  /** Store a subscription the page posted; throws an error with `statusCode` 400 when it is malformed. */
  subscribe(subscription: unknown, label: unknown): Promise<SubscriptionSummary>;
  /** Remove by id or endpoint. */
  unsubscribe(idOrEndpoint: string): Promise<boolean>;
  /** Send a test notification to every channel. */
  test(): Promise<{ delivered: number; failed: number }>;
}

/**
 * Small fan-out for one local browser session; the transcript remains truth.
 *
 * Server-Sent Events rather than a WebSocket: the traffic is one-way, and SSE
 * reconnects on its own. Every client gets the same payload, and a disconnected
 * response drops itself from the set on `close`, so a reloaded tab cannot leave
 * a dead writer behind. The stream carries a view of state, never the record of
 * it — a client that misses an event re-reads the snapshot instead of inferring.
 */
export class EventBroker {
  private readonly clients = new Map<ServerResponse, { heartbeat: NodeJS.Timeout; clientId?: string; visible: boolean }>();
  private readonly deliveredInitialMessages = new Set<string>();
  private nextId = 1;

  /** How many pages are listening right now; the idle probe runs only for them. */
  get clientCount(): number {
    return this.clients.size;
  }

  /**
   * How many listeners someone is looking at: an open stream whose page has
   * not said it is hidden. The VS Code remote client reports like a page (its
   * window's focus and the chat view's visibility); a client that never
   * reports (an older page or extension) counts as looking for as long as its
   * stream is open. This is the "is anyone there?" of the phone notifications.
   */
  get activeClientCount(): number {
    let count = 0;
    for (const client of this.clients.values()) if (client.visible) count += 1;
    return count;
  }

  publish(message: unknown): void {
    const payload = `id: ${this.nextId++}\ndata: ${JSON.stringify(message)}\n\n`;
    for (const client of this.clients.keys()) client.write(payload);
  }

  attach(
    response: ServerResponse,
    bootstrap: unknown,
    presence: { clientId?: string; visible?: boolean } = {},
    initialMessages: readonly unknown[] = [],
  ): void {
    response.write(`retry: 1000\ndata: ${JSON.stringify(bootstrap)}\n\n`);
    // The page id survives an EventSource reconnect. Without one, keep the
    // legacy single anonymous delivery slot rather than repeating on every
    // reconnect; current pages always supply their random id.
    const clientKey = presence.clientId ?? "";
    for (const message of initialMessages) {
      const deliveryKey = JSON.stringify([clientKey, message]);
      if (this.deliveredInitialMessages.has(deliveryKey)) continue;
      response.write(`id: ${this.nextId++}\ndata: ${JSON.stringify(message)}\n\n`);
      this.deliveredInitialMessages.add(deliveryKey);
    }
    // A comment line every 20s: it is ignored by EventSource and exists to
    // write something. A silent stream is indistinguishable from a healthy one
    // until the next event, and a connection that died quietly — a laptop that
    // slept, a network that moved — would keep a client waiting on a socket
    // nothing is coming down. The write fails instead, `close` fires, and the
    // browser reconnects and re-reads the snapshot. Unref'd because a heartbeat
    // must never be the reason the process stays alive.
    const heartbeat = setInterval(() => response.write(": ping\n\n"), 20_000);
    heartbeat.unref();
    this.clients.set(response, {
      heartbeat,
      ...(presence.clientId ? { clientId: presence.clientId } : {}),
      visible: presence.visible ?? true,
    });
    response.on("close", () => this.drop(response));
  }

  /**
   * What a page says about itself through the Page Visibility API: shown or
   * hidden. Applies to every open stream of that page id (a reconnect can
   * briefly hold two); false when no stream carries the id.
   */
  setPresence(clientId: string, visible: boolean): boolean {
    let known = false;
    for (const client of this.clients.values()) {
      if (client.clientId === clientId) {
        client.visible = visible;
        known = true;
      }
    }
    return known;
  }

  close(): void {
    for (const client of [...this.clients.keys()]) {
      this.drop(client);
      client.end();
    }
  }

  private drop(response: ServerResponse): void {
    const client = this.clients.get(response);
    if (client !== undefined) clearInterval(client.heartbeat);
    this.clients.delete(response);
  }
}

/** A page's own id for its presence reports: random, short, and nothing else. */
const CLIENT_ID = /^[A-Za-z0-9_-]{8,64}$/u;

/** A change id of the journal: a UUID, and nothing that could be a path. */
const CHANGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/**
 * Whether a client-supplied path can name a file inside the workspace at all:
 * relative, no `..` segment, no NUL, no drive or UNC prefix. The journal only
 * answers for paths a change recorded, so this is the second fence, not the
 * first — but it keeps a traversal attempt from reaching the session at all.
 */
export function relativeWorkspacePath(path: string): boolean {
  if (path === "" || path.length > 4096 || path.includes("\0")) return false;
  const normalized = path.replaceAll("\\", "/");
  if (normalized.startsWith("/") || /^[A-Za-z]:/u.test(normalized)) return false;
  return !normalized.split("/").some((segment) => segment === "..");
}

/**
 * Whether the `Host` header names this very server.
 *
 * The guard against DNS rebinding: a hostile page can make a browser resolve an
 * attacker-controlled name to 127.0.0.1 and send requests here, but it cannot
 * make the browser send a `Host` that is not the name it dialled. Only the two
 * names that legitimately reach a loopback listener are accepted, and both must
 * carry the port actually being served — a match on `localhost` alone would
 * also admit a rebound name pointed at a different local port.
 */
const LOOPBACK_BINDING: WebServerBinding = { host: "127.0.0.1", allowedHosts: [] };

function isLoopbackHostHeader(host: string, port: number): boolean {
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

export function validHostHeader(
  host: string | undefined,
  port: number,
  allowedHosts: readonly string[] = [],
): boolean {
  if (!host) return false;
  const normalized = host.toLowerCase();
  if (isLoopbackHostHeader(normalized, port)) return true;
  return allowedHosts.some((allowed) => allowed.toLowerCase() === normalized);
}

/**
 * Whether a state-changing request came from the page this server served.
 *
 * The guard against cross-site request forgery. `Origin` is set by the browser
 * on every POST and cannot be forged by page script, so requiring it to equal
 * this server's own origin refuses a form or `fetch` launched from any other
 * site. A missing `Origin` fails closed rather than being treated as same-site.
 */
export function validMutationOrigin(
  origin: string | undefined,
  host: string | undefined,
  port: number,
  allowedHosts: readonly string[] = [],
): boolean {
  if (!origin || !validHostHeader(host, port, allowedHosts)) return false;
  const normalizedHost = host!.toLowerCase();
  const normalizedOrigin = origin.toLowerCase();
  if (normalizedOrigin === `http://${normalizedHost}`) return true;
  return (
    !isLoopbackHostHeader(normalizedHost, port) &&
    normalizedOrigin === `https://${normalizedHost}`
  );
}

/** One cookie out of a `Cookie` header, without pulling in a parser. */
export function cookieValue(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) {
      return part.slice(separator + 1).trim();
    }
  }
  return undefined;
}

/**
 * Constant-time comparison of the presented cookie against the real token.
 *
 * `timingSafeEqual` throws on length mismatch, so the length is checked first
 * and short-circuits — that leaks only the length of a value the attacker
 * already chose, never a prefix of the secret.
 */
function sameToken(left: string | undefined, right: string): boolean {
  if (left === undefined) return false;
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The headers every response carries, whatever it is.
 *
 * The CSP starts from `default-src 'none'` and grants back only what the page
 * actually uses: its own script, its own stylesheet, its own fetch/SSE origin,
 * `data:` images for attachments and `blob:` images for decoding a picked file.
 * `blob:` was missing once, and it was not a detail: the page
 * decodes a photo by pointing an image at an object URL, the browser refused the
 * load, and every attachment failed with "EncodingError: Loading error". A
 * `blob:` URL can only be minted by this page's own script, so granting it adds
 * no origin the page does not already control. There is no `'unsafe-inline'`, so
 * the client lives in `client.js` rather than in the markup. `base-uri` and
 * `form-action 'none'` stop injected markup from retargeting relative URLs or
 * posting elsewhere; `frame-ancestors 'none'` and `X-Frame-Options` keep the
 * page out of a frame, which is what would otherwise make clickjacking a way to
 * approve a tool call. `no-store` keeps transcript content out of the disk cache.
 */
function securityHeaders(contentType: string): Record<string, string> {
  return {
    "content-type": contentType,
    "cache-control": "no-store",
    "content-security-policy": [
      "default-src 'none'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src data: blob:",
      "connect-src 'self'",
      "font-src 'self'",
      "manifest-src 'self'",
      "worker-src 'self'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join("; "),
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "cross-origin-resource-policy": "same-origin",
  };
}

function json(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, securityHeaders("application/json; charset=utf-8"));
  response.end(JSON.stringify(value));
}

function text(
  response: ServerResponse,
  status: number,
  body: string,
  contentType = "text/plain; charset=utf-8",
  extraHeaders: Record<string, string> = {},
): void {
  response.writeHead(status, { ...securityHeaders(contentType), ...extraHeaders });
  response.end(body);
}

/** A standards-compatible attachment header without permitting header injection. */
export function artifactContentDisposition(path: string): string {
  const name = basename(path).replace(/["\r\n]/g, "_") || "artifact";
  const ascii = name.replace(/[^\x20-\x7e]/g, "_");
  const encoded = encodeURIComponent(name).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/**
 * Read a JSON object body, bounded twice.
 *
 * `Content-Length` is a claim, so it is checked first as a cheap rejection and
 * then again against the bytes that actually arrive: a body that lies about its
 * size is caught by the second check. When the limit is crossed mid-stream the
 * loop keeps draining instead of returning early, because leaving an unread
 * request body on a keep-alive connection desynchronises the next request on it.
 *
 * Only a JSON object is accepted. An array or a bare literal would still parse,
 * and every caller below reads named fields, so a non-object is rejected here
 * rather than surfacing later as `undefined`.
 */
async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const declared = Number(request.headers["content-length"] ?? 0);
  if (Number.isFinite(declared) && declared > MAX_REQUEST_BYTES) {
    const error = new Error("request body is too large") as HttpError;
    error.statusCode = 413;
    throw error;
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  let oversized = false;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > MAX_REQUEST_BYTES) {
      oversized = true;
      continue;
    }
    chunks.push(buffer);
  }
  if (oversized) {
    const error = new Error("request body is too large") as HttpError;
    error.statusCode = 413;
    throw error;
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("JSON body must be an object");
    }
    return parsed as Record<string, unknown>;
  } catch (cause) {
    const error = new Error(`invalid JSON body: ${String(cause)}`) as HttpError;
    error.statusCode = 400;
    throw error;
  }
}

/**
 * The response helpers the mirror routes were given rather than left to import.
 *
 * `mirrorRoutes.ts` answers with the same headers, the same body limits and the
 * same JSON shape as every other route here; taking them as an argument keeps
 * that sharing without the two modules importing each other.
 */
export const mirrorHttpHelpers: MirrorHttp = { json, text, readJson };

/**
 * The bundled page script, `client.js`.
 *
 * esbuild writes it to the package's `dist/`. Under `tsc` this module lives one
 * level down, in `dist/host/`; in a bundle (the desktop app, a deployed host) the server
 * is flattened into a file that sits right next to it. Next to this module is
 * tried first, then one level up.
 */
async function readPageScript(): Promise<string> {
  const candidates = [join(__dirname, "client.js"), join(__dirname, "..", "client.js")];
  for (const candidate of candidates) {
    try {
      return await readFile(candidate, "utf8");
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
    }
  }
  throw new Error(`page script not found; looked in ${candidates.join(" and ")}`);
}

/**
 * Start the loopback-only HTTP adapter around an already composed session.
 *
 * The session token is minted here, per process: it is never persisted, so a
 * restarted server invalidates every tab that was open against the old one.
 * The client script is read once at startup rather than per request — it is a
 * build artifact next to this module, not workspace content.
 */
export async function startWebServer(
  session: WebSession,
  broker: EventBroker,
  port: number,
  binding: WebServerBinding = LOOPBACK_BINDING,
): Promise<WebServerHandle> {
  const allowedHosts = binding.allowedHosts.map((host) => host.toLowerCase());
  const clientScript = await readPageScript();
  const sessionToken = randomBytes(32).toString("base64url");
  // Behind an HTTPS proxy (tailscale serve) the cookie gets Secure, so the browser never sends it over plain http
  // to the same name on another port; without the header it is the cookie of before.
  const cookieFor = (request: IncomingMessage): string =>
    `${COOKIE_NAME}=${sessionToken}; HttpOnly; SameSite=Strict; Path=/` +
    (String(request.headers["x-forwarded-proto"] ?? "").split(",")[0]!.trim().toLowerCase() === "https" ? "; Secure" : "");
  const authToken = binding.authToken;
  const mirror = binding.mirror;
  const published = binding.published;
  // The command line already refuses this pairing; the exported API must too,
  // or a caller gets a hub whose pages anyone on the network can read.
  if (published !== undefined && authToken === undefined) {
    throw new Error("a published-artifacts hub needs an auth token: its pages are read with the chat's credential");
  }
  let listeningPort = port;

  const server = createServer(async (request, response) => {
    try {
      // Check 1, before routing: a request that does not name this server is
      // not answered at all, not even for a static asset. 421 says the host is
      // misdirected, which is exactly what a rebound name is.
      if (!validHostHeader(request.headers.host, listeningPort, allowedHosts)) {
        text(response, 421, "Unrecognized host");
        return;
      }
      const method = request.method ?? "GET";
      const url = new URL(request.url ?? "/", `http://${request.headers.host}`);
      // The installable-app files: public, identical for every caller, and
      // fetched without the session cookie (see the header of this module).
      if (method === "GET") {
        const iconSize = APP_ICON_SIZES[url.pathname];
        if (iconSize !== undefined) {
          const icon = appIcon(iconSize);
          response.writeHead(200, { ...securityHeaders("image/png"), "content-length": String(icon.length) });
          response.end(icon);
          return;
        }
        if (url.pathname === "/manifest.webmanifest") {
          text(response, 200, WEB_MANIFEST, "application/manifest+json; charset=utf-8");
          return;
        }
        if (url.pathname === "/sw.js") {
          text(response, 200, SERVICE_WORKER_JS, "text/javascript; charset=utf-8");
          return;
        }
      }
      // A machine mirroring one of its own chats onto this hub. It carries the
      // mirror token and nothing else — no cookie, and it is not a browser — so
      // it is dispatched here, before the shared token below would turn it away
      // and before the same-origin gate further down would refuse a POST that
      // no web page ever made. It writes copies and nothing else.
      if (mirror !== undefined && url.pathname.startsWith("/api/mirror")) {
        if (await mirror.handleOwner(request, response, method, url)) return;
      }
      // The hub's ingest route, BEFORE the shared-token gate: the publisher is
      // another host with a push token, not a browser with a session cookie, and
      // the chat token is not something to hand out just to deposit a file. The
      // push token writes one folder and nothing else; the route checks it
      // before reading the body, so a stranger cannot make this host buffer a
      // 20 MiB page. Any other method on that path falls through to the gate
      // below and is answered like every other unknown route.
      if (published !== undefined && method === "POST" && url.pathname === published.pushPath) {
        await published.handlePush(request, response);
        return;
      }
      const hasSessionCookie = sameToken(cookieValue(request.headers.cookie, COOKIE_NAME), sessionToken);
      let hasBearer = false;

      // The shared token, when the host was started with one. A 401 says
      // nothing about why: not which half was missing, not whether the token
      // was close, not that a cookie would also do.
      if (authToken !== undefined) {
        hasBearer = tokenMatches(bearerToken(request.headers.authorization), authToken);
        // A wrong token falls through to the 401 below, which gives a browser
        // the form again instead of a dead end on a Home Screen app.
        // A bookmark on a phone carries the token once: the cookie takes
        // over and the redirect takes the token out of the address bar, the
        // history entry and any later Referer. The same bootstrap serves a
        // published page's link, which is what gets sent to a phone.
        const bootstraps =
          method === "GET" &&
          url.searchParams.has("token") &&
          (url.pathname === "/" ||
            (published !== undefined && underViewPrefix(url.pathname, published.viewPrefix)));
        if (bootstraps && tokenMatches(url.searchParams.get("token") ?? undefined, authToken)) {
          response.writeHead(303, {
            ...securityHeaders("text/plain; charset=utf-8"),
            location: url.pathname,
            "set-cookie": cookieFor(request),
          });
          response.end();
          return;
        }
        if (!hasBearer && !hasSessionCookie) {
          // A browser navigating to the page gets a form to type the token
          // into: an app on a phone's Home Screen has no address bar for
          // `/?token=`, and its cookie dies with every restart of the host.
          // Still a 401, and still nothing about why.
          if (method === "GET" && url.pathname === "/" && /\btext\/html\b/u.test(request.headers.accept ?? "")) {
            response.writeHead(401, {
              ...securityHeaders("text/html; charset=utf-8"),
              "content-security-policy": [
                "default-src 'none'",
                `style-src '${TOKEN_PAGE_STYLE_HASH}'`,
                "form-action 'self'",
                "base-uri 'none'",
                "frame-ancestors 'none'",
              ].join("; "),
            });
            response.end(TOKEN_PAGE_HTML);
            return;
          }
          text(response, 401, "Unauthorized");
          return;
        }
      }

      // The page, the stylesheet and the client script are the only unauthenticated
      // routes. Serving the page is also what mints the browser's session: the
      // cookie rides along with the HTML, so the first API call already has it.
      if (method === "GET" && url.pathname === "/") {
        text(
          response,
          200,
          WEB_HTML,
          "text/html; charset=utf-8",
          { "set-cookie": cookieFor(request) },
        );
        return;
      }
      if (method === "GET" && url.pathname === "/styles.css") {
        text(response, 200, WEB_STYLES, "text/css; charset=utf-8");
        return;
      }
      if (method === "GET" && url.pathname === "/client.js") {
        text(response, 200, clientScript, "text/javascript; charset=utf-8");
        return;
      }

      // Published pages, read with the chat's own credential: the gate above has
      // already run, so a hub never serves a page anonymously. This host is
      // reachable from the LAN as well as the tailnet, and an open `/a/` would
      // publish every page to every device that can route here.
      if (published !== undefined && underViewPrefix(url.pathname, published.viewPrefix)) {
        await published.handleView(request, response, url);
        return;
      }

      // Anything that is not a known static route and not under /api/ is a 404
      // before authentication, so the cookie check below guards the API alone.
      if (!url.pathname.startsWith("/api/")) {
        text(response, 404, "Not found");
        return;
      }
      // Check 2: a browser must first have loaded the page from THIS process.
      // Together with SameSite and the Origin check below this blocks a foreign
      // web page from driving the session. It is deliberately not described as
      // authentication against local programs: software running as this OS user
      // can request the page, obtain its own cookie and forge HTTP headers.
      // A bearer token is not a browser: no other site can make a browser send
      // one, so it stands in for the cookie. It exists only with a token file.
      if (!hasSessionCookie && !hasBearer) {
        json(response, 401, { error: "invalid browser session" });
        return;
      }

      // The mirrored chats of other machines, read by a page of this hub. Only
      // the reads sit here, above the Origin gate: the page can look at them,
      // and the one thing it may leave — text for the owner to decide on — is
      // answered further down, below that gate, like every other mutation.
      if (mirror !== undefined && (await mirror.handleViewer(response, method, url))) return;

      // Read-only routes: the event stream, a state snapshot and the redacted
      // diagnostics. The stream opens with a bootstrap snapshot so a client that
      // connects mid-turn renders the current state instead of waiting for the
      // next event. `x-accel-buffering: no` keeps a reverse proxy, if one is ever
      // put in front, from buffering the stream into uselessness.
      if (method === "GET" && url.pathname === "/api/events") {
        response.writeHead(200, {
          ...securityHeaders("text/event-stream; charset=utf-8"),
          connection: "keep-alive",
          "x-accel-buffering": "no",
        });
        // `client` and `visible` are the page's presence: who it is, for the
        // reports that follow, and whether it is on screen right now.
        const clientId = url.searchParams.get("client") ?? "";
        const startupNotice = session.startupNotice;
        broker.attach(
          response,
          { type: "bootstrap", state: session.snapshot() },
          CLIENT_ID.test(clientId)
            ? { clientId, visible: url.searchParams.get("visible") !== "0" }
            : {},
          startupNotice === undefined
            ? []
            : [{ type: "notice", level: "warning", text: startupNotice }],
        );
        // A page arriving at a host nobody was watching may be looking at an
        // answer about the model from long ago; it hears the fresh one when the
        // probe publishes, and only if something changed.
        void session.refreshIfStale();
        return;
      }
      if (method === "GET" && url.pathname === "/api/state") {
        json(response, 200, { state: session.snapshot() });
        return;
      }

      // Chat history is read straight off the transcripts directory: a chat IS
      // its JSONL file, so the list can never disagree with the audit log. Both
      // routes are read-only, which is why they sit above the Origin gate.
      if (method === "GET" && url.pathname === "/api/chats") {
        json(response, 200, {
          chats: (await session.storage.list(session.chatRoot)).map((chat) => ({
            id: chat.id,
            title: chat.title,
            lastModified: chat.lastModified,
          })),
          currentId: session.chatId,
        });
        return;
      }
      const chatMatch = /^\/api\/chats\/([^/]+)$/.exec(url.pathname);
      if (method === "GET" && chatMatch) {
        // resolveChatPath refuses anything that is not a plain basename carrying
        // this surface's suffix, so an id from the page cannot name another
        // directory or another workspace's transcripts.
        let filePath: string;
        try {
          filePath = resolveChatPath(session.chatRoot, decodeURIComponent(chatMatch[1]!));
        } catch {
          json(response, 404, { error: "no such chat" });
          return;
        }
        json(response, 200, { events: await session.storage.readEvents(filePath) });
        return;
      }
      if (method === "GET" && url.pathname === "/api/push") {
        if (!binding.notifications) {
          json(response, 404, { error: "notifications are not available on this host" });
          return;
        }
        json(response, 200, { subscriptions: await binding.notifications.list() });
        return;
      }
      if (method === "GET" && url.pathname === "/api/push/key") {
        if (!binding.notifications) {
          json(response, 404, { error: "notifications are not available on this host" });
          return;
        }
        json(response, 200, { publicKey: await binding.notifications.publicKey() });
        return;
      }
      if (method === "GET" && url.pathname === "/api/diagnostics") {
        json(response, 200, await session.diagnostics());
        return;
      }

      // The agent's file changes in the current chat (the remote diff of the
      // editor). Read-only, so they sit above the Origin gate like the chats.
      // A file is served from the change journal's memory, never from the
      // disk, and only under a path the change itself recorded.
      if (method === "GET" && url.pathname === "/api/changes") {
        json(response, 200, session.changesView());
        return;
      }
      if (method === "GET" && url.pathname === "/api/changes/file") {
        const id = url.searchParams.get("id") ?? "";
        const path = url.searchParams.get("path") ?? "";
        const side = url.searchParams.get("side");
        if (!CHANGE_ID.test(id) || !relativeWorkspacePath(path) || (side !== "before" && side !== "after")) {
          json(response, 400, { error: "id, a relative path inside the workspace and side=before|after are required" });
          return;
        }
        const file = session.changeFile(id, path, side);
        if (file.status === "not_found") {
          json(response, 404, { error: "no such change or file in this chat" });
          return;
        }
        if (file.status === "too_large") {
          json(response, 413, { error: `the file is ${file.bytes} bytes; the limit is ${file.limit}`, bytes: file.bytes });
          return;
        }
        json(response, 200, { exists: file.exists, content: file.content, bytes: file.bytes });
        return;
      }

      const artifactMatch = /^\/api\/artifacts\/([^/]+)$/.exec(url.pathname);
      if (method === "GET" && artifactMatch) {
        let candidate: string;
        try {
          candidate = decodeURIComponent(artifactMatch[1]!);
        } catch {
          json(response, 404, { error: "no such artifact" });
          return;
        }
        const filePath = await session.downloadableArtifact(candidate);
        if (!filePath) {
          json(response, 404, { error: "no such artifact" });
          return;
        }
        const metadata = await stat(filePath);
        if (metadata.size > MAX_ARTIFACT_BYTES) {
          json(response, 413, { error: "artifact is too large to download" });
          return;
        }
        // Streamed rather than read whole: an artifact may be as large as the
        // ceiling above, and on a small host (a Raspberry Pi) a 100 MiB buffer per
        // download is memory the process does not have to spend.
        response.writeHead(200, {
          ...securityHeaders("application/octet-stream"),
          "content-disposition": artifactContentDisposition(candidate),
          "content-length": String(metadata.size),
        });
        await pipeline(createReadStream(filePath), response);
        return;
      }

      // Check 3: everything past this point changes session state, so the method
      // itself is part of the guard — a GET can never mutate, which is what makes
      // the Origin check below sufficient for the routes that can.
      if (method !== "POST") {
        json(response, 405, { error: "method not allowed" });
        return;
      }
      // Check 4: same-origin, then a JSON content type. Requiring
      // `application/json` is not decoration — it is outside the set a form can
      // send, so a cross-site form post cannot reach a handler even if the
      // Origin check were ever relaxed.
      if (
        !validMutationOrigin(
          request.headers.origin,
          request.headers.host,
          listeningPort,
          allowedHosts,
        )
      ) {
        json(response, 403, { error: "cross-origin request refused" });
        return;
      }
      if (!(request.headers["content-type"] ?? "").startsWith("application/json")) {
        json(response, 415, { error: "application/json required" });
        return;
      }
      const body = await readJson(request);

      // The one thing a page may do to a mirrored chat: leave text for the
      // machine that owns it. It sits here, below the Origin and content-type
      // checks, deliberately — it is the only mirror route a browser reaches
      // with a body, and those checks are what keep a foreign page from filling
      // someone's hub with messages. Nothing runs what it says: the owner reads
      // the text back and decides, in a chat it controls, whether it becomes a
      // message.
      if (mirror !== undefined && (await mirror.handleMutation(response, url, body))) return;

      // Each handler validates the shape it needs and answers with a status that
      // distinguishes "malformed" (400) from "refused by the session's own state"
      // (409): a busy session is not a client error to be retried differently.
      if (url.pathname === "/api/messages") {
        if (typeof body.text !== "string") {
          json(response, 400, { error: "text must be a string" });
          return;
        }
        // Photos are checked against a fresh look at the model, not the last
        // one: the model behind a local profile is whichever was last started
        // on the workstation. The refusal carries a code the page turns into
        // advice — start a vision model — rather than a generic 409.
        if (Array.isArray(body.images) && body.images.length > 0 && !session.acceptsImages) {
          await session.refreshCapabilities();
          if (!session.acceptsImages) {
            json(response, 409, { error: "the active model cannot see images", code: "vision_unavailable" });
            return;
          }
        }
        if (!session.submit(body.text, body.images, body.documents)) {
          json(response, 409, { error: "the session is busy or the message is empty" });
          return;
        }
        json(response, 202, { accepted: true });
        return;
      }
      // A request to the profile's image service. The same shape as a message
      // and a different addressee: nothing here is shown to the chat model, so
      // the vision check above has no counterpart, and a profile whose model is
      // text-only can still have a photograph edited.
      if (url.pathname === "/api/images") {
        if (typeof body.text !== "string") {
          json(response, 400, { error: "text must be a string" });
          return;
        }
        const admission = session.submitImage(body.text, body.images);
        if (admission.accepted) {
          json(response, 202, { accepted: true });
          return;
        }
        // 409 for what the session's own state refuses and will stop refusing
        // when that state changes; 400 for a request that is wrong as sent.
        switch (admission.reason) {
          case "no_service":
            json(response, 409, { error: "this profile has no image service", code: "images_unconfigured" });
            return;
          case "busy":
            json(response, 409, { error: "the session is busy" });
            return;
          case "empty":
            json(response, 400, { error: "say what to draw or what to change", code: "image_prompt_missing" });
            return;
          case "too_long":
            json(response, 400, { error: "the description is too long", code: "image_prompt_too_long" });
            return;
          case "unreadable_image":
            json(response, 400, { error: "an attached picture could not be read", code: "image_unreadable" });
            return;
        }
      }
      // Speech to text. It changes no session state, and sits here anyway: a
      // POST is what earns it the Origin and content-type checks above, and a
      // route that uploads a recording of someone speaking should not be
      // reachable by a cross-site GET.
      if (url.pathname === "/api/transcribe") {
        const service = session.transcription;
        // 409 rather than 404: the route exists on every host, and what refuses
        // it is the profile in force — the same kind of refusal as a busy
        // session, and it changes when the profile does.
        if (!service) {
          json(response, 409, { error: "this profile has no transcription service" });
          return;
        }
        const decoded = wavFromBase64(body.audio);
        if ("error" in decoded) {
          json(response, 400, { error: decoded.error });
          return;
        }
        try {
          json(response, 200, { text: await transcribe(service, decoded.audio) });
        } catch (cause) {
          // The upstream detail stays on the host's console: a message from
          // that service can carry a model filename or a local path, and this
          // one is going into a browser. The page is told which hop failed,
          // which is what lets someone go and look at the service.
          process.stderr.write(`Transcription failed: ${String(cause)}
`);
          json(response, 502, {
            error: "the transcription service did not answer",
            code: "transcription_unavailable",
          });
        }
        return;
      }
      // Text to speech: the same shape of route, running the other way. It
      // changes no session state either, and it sits inside this block for the
      // same reason — a POST is what earns it the Origin and content-type checks
      // above, and a route that will speak aloud any text it is handed is a
      // route a cross-site request must not reach.
      if (url.pathname === "/api/speak") {
        const service = session.speech;
        // 409 rather than 404, exactly as for transcription: the route exists on
        // every host, and what refuses it is the profile in force — a refusal
        // that changes when the profile does.
        if (!service) {
          json(response, 409, { error: "this profile has no speech service" });
          return;
        }
        if (typeof body.text !== "string" || body.text === "") {
          json(response, 400, { error: "text must be a non-empty string" });
          return;
        }
        // A ceiling on the raw text, before the rewriting that decides how much
        // of it is actually spoken. Without it this route is an open synthesis
        // service for arbitrary documents, which is a thing the host is not.
        if (body.text.length > MAX_SPEECH_REQUEST_CHARS) {
          json(response, 400, { error: "the text is too long to speak" });
          return;
        }
        // `lang` only picks the words for what cannot be read — "there is a
        // code block in the chat" — so the voice announces it in the language
        // it is speaking. Anything unrecognised falls back to English.
        const spoken = speakableText(body.text, service.maxChars, speakableLocale(body.lang));
        // 204 rather than an empty 200: an answer made only of a code block has
        // nothing to say, and that is a different fact from a service that
        // failed. The page shows no error and plays no silence.
        if (spoken === undefined) {
          response.writeHead(204, securityHeaders("audio/wav"));
          response.end();
          return;
        }
        try {
          const audio = await synthesize(service, spoken);
          // Binary rather than base64 in a JSON envelope: a third fewer bytes on
          // the wire and no decode step in the page, which is going to hand them
          // straight to `decodeAudioData` anyway.
          response.writeHead(200, {
            ...securityHeaders("audio/wav"),
            "content-length": String(audio.length),
          });
          response.end(audio);
        } catch (cause) {
          // The upstream detail stays on the host's console, for the reason the
          // transcription route gives: a message from that service can carry a
          // model filename or a local path, and this one is going into a
          // browser. The page is told which hop failed, which is what lets
          // someone go and look at the service.
          process.stderr.write(`Speech synthesis failed: ${String(cause)}\n`);
          json(response, 502, { error: "the speech service did not answer" });
        }
        return;
      }
      // Look at the model again, now. The page asks before it refuses a photo,
      // because the answer it holds may predate the model now loaded; the
      // session also refreshes on its own every half minute while idle.
      if (url.pathname === "/api/probe") {
        await session.refreshCapabilities();
        json(response, 200, { state: session.snapshot() });
        return;
      }
      // A page saying whether it is on screen. It changes no session state,
      // only whether a phone notification would go out, and sits behind the
      // mutation checks anyway: a foreign site must not be able to keep the
      // host believing that someone is watching.
      if (url.pathname === "/api/presence") {
        if (typeof body.client !== "string" || !CLIENT_ID.test(body.client) || typeof body.visible !== "boolean") {
          json(response, 400, { error: "client must be a page id and visible a boolean" });
          return;
        }
        json(response, 200, { known: broker.setPresence(body.client, body.visible) });
        return;
      }
      if (url.pathname.startsWith("/api/push/")) {
        const notifications = binding.notifications;
        if (!notifications) {
          json(response, 404, { error: "notifications are not available on this host" });
          return;
        }
        if (url.pathname === "/api/push/subscribe") {
          // A malformed subscription comes back as a 400 with its reason; a
          // store that cannot be written is the outer catch's 500, whose
          // message never reaches the page (it would name a local path).
          json(response, 200, { subscription: await notifications.subscribe(body.subscription, body.label) });
          return;
        }
        if (url.pathname === "/api/push/unsubscribe") {
          const target = typeof body.id === "string" ? body.id : typeof body.endpoint === "string" ? body.endpoint : undefined;
          if (target === undefined || target === "") {
            json(response, 400, { error: "id or endpoint must be a string" });
            return;
          }
          json(response, 200, { removed: await notifications.unsubscribe(target) });
          return;
        }
        if (url.pathname === "/api/push/test") {
          json(response, 200, await notifications.test());
          return;
        }
      }
      if (url.pathname === "/api/changes/undo") {
        // `id` (the change the client shows as next) or `all: true`. Refusals
        // the session's own state decides — a turn running, a profile that
        // denies writes, a stale list, the workspace policy — are 409 with a
        // code; an attempted undo is 200 with what each restore did.
        const undoRequest = body.all === true
          ? { all: true as const }
          : typeof body.id === "string" && CHANGE_ID.test(body.id)
            ? { id: body.id }
            : undefined;
        if (!undoRequest) {
          json(response, 400, { error: "id or all: true required" });
          return;
        }
        const undone = await session.undoChanges(undoRequest);
        if (!undone.ok) {
          json(response, 409, { error: undone.error, code: undone.code });
          return;
        }
        json(response, 200, { results: undone.results });
        return;
      }
      if (url.pathname === "/api/stop") {
        session.cancel();
        json(response, 202, { accepted: true });
        return;
      }
      if (url.pathname === "/api/chats/new") {
        // A refusal here is the session's state, not a malformed request: a turn
        // is running and its transcript must reach an outcome before it is
        // closed. The page re-renders from the bootstrap the session publishes.
        if (!(await session.newChat())) {
          json(response, 409, { error: "a new chat cannot start during a turn" });
          return;
        }
        json(response, 200, { state: session.snapshot() });
        return;
      }
      if (url.pathname === "/api/chats/resume") {
        if (typeof body.id !== "string") {
          json(response, 400, { error: "chat id must be a string" });
          return;
        }
        try {
          if (!(await session.resumeChat(body.id))) {
            json(response, 409, { error: "the chat is empty or the session is busy" });
            return;
          }
        } catch {
          json(response, 404, { error: "no such chat" });
          return;
        }
        json(response, 200, { state: session.snapshot() });
        return;
      }
      if (url.pathname === "/api/chats/delete") {
        if (typeof body.id !== "string") {
          json(response, 400, { error: "chat id must be a string" });
          return;
        }
        // Deleting the transcript the session is still appending to would leave
        // the writer emitting into a file nothing can list or reopen.
        if (body.id === session.chatId) {
          json(response, 409, { error: "the current chat cannot be deleted" });
          return;
        }
        try {
          await deleteChat(session.chatRoot, body.id);
        } catch {
          json(response, 404, { error: "no such chat" });
          return;
        }
        // Its changes' contents go too: nothing should outlive a deleted chat in memory.
        session.forgetChanges(body.id);
        json(response, 200, { deleted: true });
        return;
      }
      if (url.pathname === "/api/permissions") {
        const allowed = new Set<WebPermissionMode>(["profile", "ask", "allow", "deny"]);
        const mode = body.mode as WebPermissionMode;
        if (!allowed.has(mode)) {
          json(response, 400, { error: "invalid permission mode" });
          return;
        }
        if (!session.setPermissionMode(mode)) {
          json(response, 409, { error: "permissions cannot change during a turn" });
          return;
        }
        json(response, 200, { state: session.snapshot() });
        return;
      }
      if (url.pathname === "/api/ssh") {
        const allowed = new Set<WebSshMode>(["profile", "allow", "deny"]);
        const mode = body.mode as WebSshMode;
        if (!allowed.has(mode)) {
          json(response, 400, { error: "invalid ssh mode" });
          return;
        }
        if (!session.setSshPolicy(mode)) {
          json(response, 409, { error: "ssh policy cannot change during a turn" });
          return;
        }
        json(response, 200, { state: session.snapshot() });
        return;
      }
      if (url.pathname === "/api/profile") {
        if (typeof body.name !== "string") {
          json(response, 400, { error: "profile name must be a string" });
          return;
        }
        if (!(await session.switchProfile(body.name))) {
          json(response, 409, { error: "profile is unknown, unchanged, or the session is busy" });
          return;
        }
        json(response, 200, { state: session.snapshot() });
        return;
      }
      const decisionMatch = /^\/api\/decisions\/([^/]+)$/.exec(url.pathname);
      if (decisionMatch) {
        const allowed = new Set<WebDecision>(["deny", "allow_once", "allow_session"]);
        const decision = body.decision as WebDecision;
        if (!allowed.has(decision)) {
          json(response, 400, { error: "invalid decision" });
          return;
        }
        // A malformed escape names no pending call: 404, like any other stale id,
        // rather than the URIError surfacing as a 500.
        let callId: string;
        try {
          callId = decodeURIComponent(decisionMatch[1]!);
        } catch {
          json(response, 404, { error: "decision is no longer pending" });
          return;
        }
        if (!session.decide(callId, decision)) {
          json(response, 404, { error: "decision is no longer pending" });
          return;
        }
        json(response, 200, { resolved: true });
        return;
      }

      json(response, 404, { error: "API route not found" });
    } catch (cause) {
      // An error carrying a statusCode was raised deliberately above and its
      // message is safe to return. Anything else is unexpected, so the client is
      // told only that it failed: an internal message could carry a workspace
      // path or provider detail into the browser.
      const error = cause as HttpError;
      // A streamed download that fails midway has already sent its headers;
      // the only honest signal left is to cut the connection short.
      if (response.headersSent) {
        response.destroy();
        return;
      }
      json(response, error.statusCode ?? 500, {
        error: error.statusCode ? error.message : "internal server error",
      });
    }
  });
  // Bounded connection lifetimes. A local server still faces a browser that
  // crashed mid-upload or a half-open socket, and these keep such a connection
  // from holding a slot for the life of the process. Two minutes rather than
  // thirty seconds for a whole request: four photos from a phone on a weak
  // uplink are a few megabytes, and the reverse proxy in front forwards them as
  // slowly as they arrive.
  server.requestTimeout = 120_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    // Bound to the loopback interface explicitly: with port 0 the kernel picks
    // the port, so the real one is read back from the address and becomes the
    // value every Host and Origin check compares against.
    server.listen(port, binding.host, () => {
      server.off("error", reject);
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("HTTP server did not expose a TCP address"));
        return;
      }
      listeningPort = address.port;
      resolve();
    });
  });

  const reachableHost = allowedHosts[0] ?? `${binding.host}:${listeningPort}`;
  const origin =
    binding.host === "127.0.0.1" && allowedHosts.length === 0
      ? `http://127.0.0.1:${listeningPort}`
      : `http://${reachableHost}`;

  return {
    origin,
    close: async () => {
      broker.close();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    },
  };
}
