/**
 * Bounded outbound HTTP, built on node:http/node:https rather than fetch.
 *
 * The reason is `lookup`. A vetted address is only binding if the socket
 * connects to THAT address, and the Node request API is the layer that lets
 * a caller supply the resolver (see guard.ts/pinnedLookup). Global fetch
 * resolves internally, which would reduce the SSRF check to a suggestion.
 *
 * Redirects are followed here, one hop at a time, because each hop is a NEW
 * destination that has to survive the same check as the first: a public URL
 * that 302s to 169.254.169.254 is the classic way to launder an SSRF through
 * an allow-list that only ever looked at the URL the model supplied.
 *
 * Every limit is enforced on the stream, never on a header. `Content-Length`
 * is a claim by the remote end; the byte counter is the host's own. The cap
 * counts DECODED bytes: a compressed body is inflated as it arrives and both
 * streams are cut the moment the output reaches the budget, so a few
 * kilobytes of gzip cannot expand into gigabytes of memory.
 */

import { request as httpRequest } from "node:http";
import type { ClientRequest, IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Readable } from "node:stream";
import { createBrotliDecompress, createGunzip } from "node:zlib";
import { pinnedLookup, vetUrl, type GuardOptions } from "./guard.js";

/**
 * What the request asks for, in order of preference. Markdown comes first
 * because a server able to negotiate it sends the article without the page
 * around it; the trailing wildcard keeps strict servers from answering 406.
 */
const ACCEPT =
  "text/markdown, text/html, application/xhtml+xml, text/plain;q=0.9, " +
  "application/json;q=0.9, application/xml;q=0.8, */*;q=0.1";

/** Application types that are text in everything but name. */
const TEXTUAL_APPLICATION_TYPES = new Set([
  "application/json",
  "application/xml",
  "application/javascript",
  "application/x-javascript",
  "application/x-ndjson",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
]);

/** Content types the extractor knows how to turn into text. */
export function isTextualType(contentType: string): boolean {
  return (
    contentType.startsWith("text/") ||
    contentType.endsWith("+json") ||
    contentType.endsWith("+xml") ||
    TEXTUAL_APPLICATION_TYPES.has(contentType)
  );
}

export class WebFetchError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status?: number,
    /** Seconds the server asked us to wait, when it said so. */
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "WebFetchError";
  }
}

export interface FetchLimits {
  maxBytes: number;
  timeoutMs: number;
  maxRedirects: number;
}

export interface FetchedDocument {
  /** The URL the caller asked for. */
  requestedUrl: string;
  /** Where the redirect chain actually ended. Never assumed equal. */
  finalUrl: string;
  status: number;
  contentType: string;
  body: string;
  /** True when the byte cap cut the body short. */
  truncated: boolean;
  /** Decoded bytes read into memory: what the cap counted. */
  bytesRead: number;
  /** Every hop, in order, for the transcript. */
  redirectChain: string[];
}

export interface FetchOptions extends GuardOptions {
  limits: FetchLimits;
  /** Cancellation from the host (Stop button, turn cancelled). */
  signal?: AbortSignal;
  /** Identifies the client honestly; no browser impersonation. */
  userAgent?: string;
  /**
   * Extra request headers. Dropped on redirect: a header meant for the
   * endpoint the caller named must not follow a hop the origin server chose,
   * or a redirect becomes a way to harvest whatever it carries.
   */
  headers?: Record<string, string>;
}

const DEFAULT_USER_AGENT = "LocalHarness/0.x (+https://github.com/carumine/localharness)";

/**
 * Perform one guarded request, following redirects under the same guard.
 * Resolves only when a final response body has been read within budget.
 */
export async function fetchDocument(
  rawUrl: string,
  options: FetchOptions,
): Promise<FetchedDocument> {
  const deadline = Date.now() + options.limits.timeoutMs;
  const redirectChain: string[] = [];
  let current = rawUrl;

  for (let hop = 0; hop <= options.limits.maxRedirects; hop += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new WebFetchError(
        `timed out after ${options.limits.timeoutMs} ms`,
        "WEB_TIMEOUT",
      );
    }
    // Re-vetted at EVERY hop: the guard's promise is about destinations, and
    // a redirect is a new destination.
    const target = await vetUrl(current, options);
    const response = await sendWithRetry(
      target.url,
      target.addresses,
      {
        ...options,
        // Extra headers are for the endpoint the caller named. After a
        // redirect the destination was chosen by the server, so they stay
        // behind.
        ...(hop === 0 ? {} : { headers: undefined }),
      },
      deadline,
    );

    const location = response.headers.location;
    const isRedirect =
      response.statusCode !== undefined &&
      response.statusCode >= 300 &&
      response.statusCode < 400 &&
      typeof location === "string";

    if (isRedirect) {
      response.resume(); // discard the body; we only wanted the header
      if (hop === options.limits.maxRedirects) {
        throw new WebFetchError(
          `more than ${options.limits.maxRedirects} redirects`,
          "WEB_TOO_MANY_REDIRECTS",
        );
      }
      const next = new URL(location, target.url).toString();
      redirectChain.push(next);
      current = next;
      continue;
    }

    const status = response.statusCode ?? 0;
    if (status === 429 || status === 503) {
      response.resume();
      const retryAfter = Number.parseInt(
        String(response.headers["retry-after"] ?? ""),
        10,
      );
      throw new WebFetchError(
        `server is rate limiting (HTTP ${status})`,
        "WEB_RATE_LIMITED",
        status,
        Number.isFinite(retryAfter) ? retryAfter : undefined,
      );
    }
    if (status < 200 || status >= 300) {
      response.resume();
      throw new WebFetchError(
        `HTTP ${status} for ${target.url.toString()}`,
        "WEB_HTTP_ERROR",
        status,
      );
    }

    const contentTypeHeader = String(response.headers["content-type"] ?? "");
    const contentType = contentTypeHeader.split(";")[0]!.trim().toLowerCase();
    if (contentType !== "" && !isTextualType(contentType)) {
      response.resume();
      throw new WebFetchError(
        `content type "${contentType}" is not textual; web_fetch reads documents, not binaries`,
        "WEB_UNSUPPORTED_TYPE",
        status,
      );
    }

    const { buffer, truncated } = await readCapped(
      response,
      options.limits.maxBytes,
      deadline,
    );
    return {
      requestedUrl: rawUrl,
      finalUrl: target.url.toString(),
      status,
      contentType: contentType || "text/plain",
      body: decodeBody(buffer, contentTypeHeader, contentType),
      truncated,
      bytesRead: buffer.length,
      redirectChain,
    };
  }
  throw new WebFetchError(
    `more than ${options.limits.maxRedirects} redirects`,
    "WEB_TOO_MANY_REDIRECTS",
  );
}

/** A request that failed at the socket, with the system's own reason for it. */
class ConnectionError extends WebFetchError {
  constructor(
    message: string,
    readonly reason: string | undefined,
  ) {
    super(message, "WEB_REQUEST_FAILED");
  }
}

/** Failures of the path, not of the destination: the same request may pass. */
const TRANSIENT_REASONS = new Set(["ECONNRESET", "EPIPE", "EAI_AGAIN"]);

/**
 * One more try for a connection that died before it answered — a reset says
 * nothing about the page, and a GET is safe to repeat. Once, within the same
 * budget: a destination that keeps resetting is one that does not want the
 * request, and insisting is not the host's call.
 */
async function sendWithRetry(
  url: URL,
  addresses: readonly string[],
  options: FetchOptions,
  deadline: number,
): Promise<IncomingMessage> {
  const attempt = () =>
    sendOnce(url, addresses, {
      ...options,
      timeoutMs: Math.max(1, deadline - Date.now()),
    });
  try {
    return await attempt();
  } catch (error) {
    const transient =
      error instanceof ConnectionError &&
      error.reason !== undefined &&
      TRANSIENT_REASONS.has(error.reason);
    if (!transient || options.signal?.aborted || deadline - Date.now() <= 0) {
      throw error;
    }
    return attempt();
  }
}

/** One request/response head, with the vetted addresses pinned. */
function sendOnce(
  url: URL,
  addresses: readonly string[],
  options: FetchOptions & { timeoutMs: number },
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    let outbound: ClientRequest;
    try {
      outbound = send(
        {
          protocol: url.protocol,
          hostname: url.hostname.replace(/^\[|\]$/g, ""),
          port: url.port === "" ? undefined : Number(url.port),
          path: `${url.pathname}${url.search}`,
          method: "GET",
          // A connection of its own, never the process-wide pool: that pool
          // gives up on a socket after five seconds whatever budget the
          // caller set, and hands back sockets the far end may have closed.
          agent: false,
          // The vetted addresses, not the system resolver: this is the line
          // that makes DNS rebinding impossible for this request.
          lookup: pinnedLookup(addresses),
          headers: {
            // TLS still uses the hostname for SNI and certificate checks,
            // so pinning the address costs no authentication strength.
            host: url.host,
            "user-agent": options.userAgent ?? DEFAULT_USER_AGENT,
            accept: ACCEPT,
            // Only what readCapped can inflate under the byte cap.
            "accept-encoding": "gzip, br",
            ...(options.headers ?? {}),
          },
          // Never follow along with the caller's ambient credentials.
          setHost: false,
        },
        (response) => finish(() => resolve(response)),
      );
    } catch (error) {
      finish(() => reject(error));
      return;
    }

    // A wall clock, not a socket idle timer: the idle timer is only armed
    // once the socket is connected, so a host that never answers the
    // handshake would otherwise wait on the operating system's patience.
    timer = setTimeout(() => {
      outbound.destroy();
      finish(() =>
        reject(
          new WebFetchError(
            `timed out after ${options.limits.timeoutMs} ms`,
            "WEB_TIMEOUT",
          ),
        ),
      );
    }, options.timeoutMs);
    outbound.on("error", (error: NodeJS.ErrnoException) =>
      finish(() =>
        reject(new ConnectionError(`request failed: ${error.message}`, error.code)),
      ),
    );
    if (options.signal) {
      if (options.signal.aborted) {
        outbound.destroy();
        finish(() => reject(new WebFetchError("cancelled", "WEB_CANCELLED")));
        return;
      }
      options.signal.addEventListener(
        "abort",
        () => {
          outbound.destroy();
          finish(() => reject(new WebFetchError("cancelled", "WEB_CANCELLED")));
        },
        { once: true },
      );
    }
    outbound.end();
  });
}

/**
 * The stream the body is read from: the response itself, or an inflater fed
 * by it. Only the encodings the request advertised are accepted — a server
 * that answers with another one is not answering the question it was asked.
 */
function decodedStream(response: IncomingMessage): Readable {
  const encoding = String(response.headers["content-encoding"] ?? "")
    .trim()
    .toLowerCase();
  if (encoding === "" || encoding === "identity") return response;
  if (encoding === "gzip" || encoding === "x-gzip") {
    return response.pipe(createGunzip());
  }
  if (encoding === "br") return response.pipe(createBrotliDecompress());
  throw new WebFetchError(
    `content encoding "${encoding}" was not requested and cannot be decoded`,
    "WEB_UNSUPPORTED_TYPE",
    response.statusCode,
  );
}

/**
 * Read at most `maxBytes` of decoded body, then stop and say so. Both ends
 * are destroyed on the cap so a server streaming forever cannot hold the
 * socket (or the turn) hostage, and an inflater cannot keep expanding.
 */
function readCapped(
  response: IncomingMessage,
  maxBytes: number,
  deadline: number,
): Promise<{ buffer: Buffer; truncated: boolean }> {
  return new Promise((resolve, reject) => {
    let source: Readable;
    try {
      source = decodedStream(response);
    } catch (error) {
      response.destroy();
      reject(error);
      return;
    }
    const chunks: Buffer[] = [];
    let bytesRead = 0;
    let truncated = false;
    let settled = false;

    const release = () => {
      if (source !== response) source.destroy();
      response.destroy();
    };
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ buffer: Buffer.concat(chunks), truncated });
    };
    const fail = (error: WebFetchError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      release();
      reject(error);
    };

    const timer = setTimeout(
      () => fail(new WebFetchError("timed out while reading the body", "WEB_TIMEOUT")),
      Math.max(1, deadline - Date.now()),
    );

    source.on("data", (chunk: Buffer) => {
      if (settled) return;
      const room = maxBytes - bytesRead;
      if (chunk.length >= room) {
        chunks.push(chunk.subarray(0, room));
        bytesRead += room;
        truncated = true;
        done();
        release();
        return;
      }
      chunks.push(chunk);
      bytesRead += chunk.length;
    });
    source.on("end", done);
    source.on("error", (error) =>
      fail(
        new WebFetchError(
          source === response
            ? `response stream failed: ${error.message}`
            : `response could not be decompressed: ${error.message}`,
          "WEB_REQUEST_FAILED",
        ),
      ),
    );
    if (source !== response) {
      // pipe() forwards data, not failures: a socket that dies mid-body has
      // to end the read here, or the inflater waits for input forever.
      response.on("error", (error) =>
        fail(
          new WebFetchError(
            `response stream failed: ${error.message}`,
            "WEB_REQUEST_FAILED",
          ),
        ),
      );
    }
  });
}

/** How far into a document a charset declaration is looked for. */
const CHARSET_SNIFF_BYTES = 2_048;

/**
 * Turn the bytes into text with the charset the document declares, not the
 * one that is convenient. Reading a windows-1252 page as UTF-8 does not fail:
 * it silently turns every accented letter into U+FFFD, and the model then
 * quotes a page that never said that.
 *
 * Precedence follows what browsers do: a byte-order mark, then the HTTP
 * header, then the declaration inside the document, then UTF-8.
 */
export function decodeBody(
  buffer: Buffer,
  contentTypeHeader: string,
  contentType: string,
): string {
  const label =
    bomCharset(buffer) ??
    /charset\s*=\s*"?([^\s;"]+)/i.exec(contentTypeHeader)?.[1] ??
    (contentType.includes("html") || contentType.includes("xml")
      ? declaredCharset(buffer)
      : undefined);
  if (label !== undefined) {
    try {
      return new TextDecoder(label).decode(buffer);
    } catch {
      // An unknown or unsupported label: fall through to UTF-8 rather than
      // refuse a page over a typo in somebody else's header.
    }
  }
  return new TextDecoder("utf-8").decode(buffer);
}

function bomCharset(buffer: Buffer): string | undefined {
  if (buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) return "utf-8";
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return "utf-16le";
  if (buffer[0] === 0xfe && buffer[1] === 0xff) return "utf-16be";
  return undefined;
}

/** `<meta charset>`, its http-equiv spelling, or an XML prolog. */
function declaredCharset(buffer: Buffer): string | undefined {
  const head = buffer.subarray(0, CHARSET_SNIFF_BYTES).toString("latin1");
  return (
    /<meta[^>]{0,200}?charset\s*=\s*["']?\s*([a-zA-Z0-9_-]+)/i.exec(head)?.[1] ??
    /<\?xml[^>]{0,100}?encoding\s*=\s*["']([a-zA-Z0-9_-]+)/i.exec(head)?.[1]
  );
}
