/**
 * An HTTP + Server-Sent Events client of a `localharness-web` host.
 *
 * It speaks the host's own browser protocol and nothing more, so the host needs
 * no second API and keeps every check it applies to a browser:
 *
 *   - `GET /` hands out the session cookie, exactly as it does to a tab;
 *   - `GET /api/events` is the stream, opening with a bootstrap snapshot;
 *   - every action is a `POST` with JSON and `Origin` set to the configured
 *     origin, which is what the host compares with `Host`.
 *
 * Every URL is built from the one configured origin and checked against it, and
 * redirects are refused: whatever the host answers, the client never talks to a
 * second machine. The cookie lives in this object only. It is never logged,
 * never posted to the webview and never part of an error message.
 *
 * A host started with `--auth-token-file` also wants its shared token: when one
 * is configured it rides on every request as `Authorization: Bearer`, the page
 * included, and like the cookie it is never logged or shown.
 *
 * The stream is a view of state, not its record. When it drops — a host that
 * restarted, a laptop that slept, a network that moved — the client reconnects
 * with backoff and the host's bootstrap replaces whatever was drawn. A stream
 * that stays silent past the host's 20-second heartbeat is treated as dead.
 *
 * Presence: like the web page, the client tells the host whether someone is
 * looking at it, so the host's phone notifications go out when nobody is. The
 * stream URL carries a random client id and the current state, and every change
 * is a `POST /api/presence`. A host that predates presence ignores both and
 * counts the stream as watched, as before.
 */

import { randomBytes } from "node:crypto";
import type { RemoteTarget } from "./remoteUrl.js";

/** The cookie the host mints when it serves its page. */
export const REMOTE_COOKIE_NAME = "localharness_web_session";

export type RemoteConnection =
  | { state: "connecting"; attempt: number }
  | { state: "connected" }
  | { state: "reconnecting"; attempt: number; reason: string; retryInMs: number }
  | { state: "closed" };

export interface RemoteReply {
  /** HTTP status, or 0 when no answer arrived at all. */
  status: number;
  /** The parsed JSON body, when there was one. */
  body?: Record<string, unknown>;
  /** Why no answer arrived, when `status` is 0. Never carries the cookie. */
  error?: string;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface RemoteClientOptions {
  target: RemoteTarget;
  /**
   * The host's shared token. A function is resolved again for every request
   * and connection, so a changed token file is used without reloading the view.
   */
  authToken?: string | (() => string | undefined | Promise<string | undefined>);
  onMessage: (message: unknown) => void;
  onConnection: (state: RemoteConnection) => void;
  fetch?: FetchLike;
  /** No byte for this long and the stream is presumed dead. */
  silenceTimeoutMs?: number;
  /** Budget for the page, a read or a small action. */
  requestTimeoutMs?: number;
  /** Budget for a message, which may carry pictures. */
  postTimeoutMs?: number;
  /** Delay before reconnect attempt `attempt` (1-based). */
  backoffMs?: (attempt: number) => number;
  /**
   * Whether someone is looking at this client when it connects (default
   * true); `setActive` reports the changes.
   */
  active?: boolean;
}

/** 1 s, 2 s, 4 s … capped at 15 s: a host being restarted is back within that. */
export function defaultBackoff(attempt: number): number {
  return Math.min(15_000, 1_000 * 2 ** Math.max(0, attempt - 1));
}

/**
 * Incremental parser for `text/event-stream`, after the WHATWG rules the host
 * relies on: `data:` lines join with newlines, a blank line dispatches, a line
 * starting with `:` is a comment (the heartbeat), and CR, LF or CRLF end lines.
 * Only `data` matters here; `id` and `retry` are read and ignored, because the
 * host replays state through the bootstrap rather than through event ids.
 */
export class SseParser {
  private buffer = "";
  private data: string[] = [];

  push(chunk: string): string[] {
    this.buffer += chunk;
    const dispatched: string[] = [];
    for (;;) {
      const match = /\r\n|\r|\n/u.exec(this.buffer);
      if (!match) break;
      // A lone CR at the very end may be the first half of a CRLF still in flight.
      if (match[0] === "\r" && match.index === this.buffer.length - 1) break;
      const line = this.buffer.slice(0, match.index);
      this.buffer = this.buffer.slice(match.index + match[0].length);
      if (line === "") {
        if (this.data.length > 0) dispatched.push(this.data.join("\n"));
        this.data = [];
        continue;
      }
      if (line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon < 0 ? line : line.slice(0, colon);
      let value = colon < 0 ? "" : line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "data") this.data.push(value);
    }
    return dispatched;
  }
}

/** A failure description fit for a status line: the transport's reason, no secrets. */
export function describeFailure(error: unknown): string {
  const cause = (error as { cause?: { code?: unknown; message?: unknown } } | undefined)?.cause;
  const code = typeof cause?.code === "string" ? cause.code : undefined;
  switch (code) {
    case "ECONNREFUSED":
      return "connection refused (is localharness-web running on that port?)";
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return "host name not found";
    case "EHOSTUNREACH":
    case "ENETUNREACH":
      return "host unreachable (is Tailscale up?)";
    case "ETIMEDOUT":
    case "UND_ERR_CONNECT_TIMEOUT":
      return "connection timed out";
    case "ECONNRESET":
    case "UND_ERR_SOCKET":
      return "connection reset";
    default:
      break;
  }
  const name = (error as { name?: unknown } | undefined)?.name;
  if (name === "TimeoutError") return "timed out";
  if (name === "AbortError") return "aborted";
  if (error instanceof RemoteHttpError) return error.message;
  return code ?? (error instanceof Error ? error.message : String(error));
}

/** A refusal by the host, with a message written for the person reading it. */
export class RemoteHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "RemoteHttpError";
  }
}

/** The one value of our cookie out of the `Set-Cookie` headers of a response. */
export function sessionCookieFrom(headers: Headers): string | undefined {
  const lines = typeof headers.getSetCookie === "function"
    ? headers.getSetCookie()
    : (headers.get("set-cookie") ?? "").split(/,(?=\s*[A-Za-z0-9_-]+=)/u);
  for (const line of lines) {
    const pair = line.split(";")[0] ?? "";
    const separator = pair.indexOf("=");
    if (separator < 0) continue;
    if (pair.slice(0, separator).trim() === REMOTE_COOKIE_NAME) {
      const value = pair.slice(separator + 1).trim();
      return value === "" ? undefined : value;
    }
  }
  return undefined;
}

export class RemoteHostClient {
  private readonly fetch: FetchLike;
  private readonly silenceTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly postTimeoutMs: number;
  private readonly backoff: (attempt: number) => number;
  private cookie: string | undefined;
  private cookieRequest: Promise<string> | undefined;
  private started = false;
  private stopped = false;
  private stream: AbortController | undefined;
  private wakeUp: (() => void) | undefined;
  /** Set by `reconnectNow()`: the next reconnect does not wait. */
  private skipWait = false;
  /** This client's id for its presence reports: random, nothing about the machine. */
  readonly clientId: string = randomBytes(12).toString("hex");
  private active: boolean;

  constructor(private readonly options: RemoteClientOptions) {
    this.fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.silenceTimeoutMs = options.silenceTimeoutMs ?? 45_000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
    this.postTimeoutMs = options.postTimeoutMs ?? 120_000;
    this.backoff = options.backoffMs ?? defaultBackoff;
    this.active = options.active ?? true;
  }

  /** Whether this client last said someone is looking at it. */
  get isActive(): boolean {
    return this.active;
  }

  /**
   * Tell the host whether someone is looking at this client. Only a change is
   * sent; a failure is silent, because the next stream restates it in its URL.
   */
  setActive(active: boolean): void {
    if (active === this.active) return;
    this.active = active;
    if (!this.started || this.stopped) return;
    void this.post("/api/presence", { client: this.clientId, visible: active }, this.requestTimeoutMs).then(
      () => undefined,
      () => undefined,
    );
  }

  get origin(): string {
    return this.options.target.origin;
  }

  /** Open the stream and keep it open until `dispose()`. Idempotent. */
  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    void this.run();
  }

  /**
   * Drop the current stream and open a new one now, skipping any backoff wait.
   * The new stream opens with a fresh bootstrap — what a reloaded view needs.
   */
  reconnectNow(): void {
    if (!this.started) {
      this.start();
      return;
    }
    this.skipWait = true;
    this.stream?.abort();
    this.wakeUp?.();
  }

  dispose(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.stream?.abort();
    this.wakeUp?.();
    this.cookie = undefined;
    this.options.onConnection({ state: "closed" });
  }

  /** A read-only route (`/api/chats`, `/api/state`). */
  get(path: string): Promise<RemoteReply> {
    return this.request("GET", path, undefined, this.requestTimeoutMs);
  }

  /** An action. A 401 is retried once with a fresh cookie: nothing was done. */
  post(path: string, body: Record<string, unknown>, timeoutMs?: number): Promise<RemoteReply> {
    return this.request("POST", path, body, timeoutMs ?? this.postTimeoutMs);
  }

  /** Resolve the current credential without ever putting it in an error. */
  private async currentAuthToken(): Promise<string | undefined> {
    const configured = this.options.authToken;
    return typeof configured === "function" ? await configured() : configured;
  }

  /** `Authorization` for a host that wants the shared token; nothing otherwise. */
  private authorization(authToken: string | undefined): Record<string, string> {
    return authToken ? { authorization: `Bearer ${authToken}` } : {};
  }

  /** Build a URL on the configured origin, and refuse any that would leave it. */
  private url(path: string): string {
    if (!path.startsWith("/")) throw new Error(`remote path must be absolute: ${path}`);
    const url = new URL(path, this.origin);
    if (url.origin !== this.origin) throw new Error("remote path leaves the configured origin");
    return url.toString();
  }

  private async request(
    method: "GET" | "POST",
    path: string,
    body: Record<string, unknown> | undefined,
    timeoutMs: number,
  ): Promise<RemoteReply> {
    for (let attempt = 0; attempt < 2; attempt++) {
      let cookie: string;
      let authToken: string | undefined;
      try {
        authToken = await this.currentAuthToken();
        cookie = await this.sessionCookie(attempt > 0, authToken);
      } catch (error) {
        return { status: error instanceof RemoteHttpError ? error.status : 0, error: describeFailure(error) };
      }
      let response: Response;
      try {
        response = await this.fetch(this.url(path), {
          method,
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
          headers: {
            ...this.authorization(authToken),
            cookie: `${REMOTE_COOKIE_NAME}=${cookie}`,
            accept: "application/json",
            ...(method === "POST"
              ? { origin: this.origin, "content-type": "application/json" }
              : {}),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
      } catch (error) {
        return { status: 0, error: describeFailure(error) };
      }
      if (response.status === 401 && attempt === 0) {
        // The host restarted and minted a new token: the old cookie is dead.
        await response.body?.cancel().catch(() => undefined);
        this.cookie = undefined;
        continue;
      }
      return { status: response.status, ...(await jsonBody(response)) };
    }
    return { status: 401, error: "the remote host refused the session cookie" };
  }

  /**
   * The session cookie, fetched from the page when there is none (or `fresh`).
   * Concurrent callers share one request, so a burst of actions after a host
   * restart costs one page load, not one each.
   */
  private sessionCookie(fresh: boolean, authToken: string | undefined): Promise<string> {
    if (fresh) this.cookie = undefined;
    if (this.cookie !== undefined) return Promise.resolve(this.cookie);
    this.cookieRequest ??= this.fetchCookie(authToken).finally(() => {
      this.cookieRequest = undefined;
    });
    return this.cookieRequest;
  }

  private async fetchCookie(authToken: string | undefined): Promise<string> {
    const response = await this.fetch(this.url("/"), {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(this.requestTimeoutMs),
      headers: { ...this.authorization(authToken), accept: "text/html" },
    });
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 401) {
      throw new RemoteHttpError(
        401,
        authToken
          ? "the host refused the token: set the right one with LocalHarness: Set Remote Host Token"
          : "the host requires a token: set it with LocalHarness: Set Remote Host Token",
      );
    }
    if (response.status === 421) {
      throw new RemoteHttpError(
        421,
        `the host does not answer to the name ${this.options.target.host}: start localharness-web with --allowed-host ${this.options.target.host}`,
      );
    }
    if (!response.ok) {
      throw new RemoteHttpError(response.status, `the host answered ${response.status} to the page request`);
    }
    const cookie = sessionCookieFrom(response.headers);
    if (cookie === undefined) {
      throw new RemoteHttpError(response.status, "the host did not hand out a session cookie: is this a localharness-web host?");
    }
    this.cookie = cookie;
    return cookie;
  }

  /** The reconnect loop: one stream at a time, until disposed. */
  private async run(): Promise<void> {
    let attempt = 0;
    let freshCookie = false;
    while (!this.stopped) {
      attempt += 1;
      if (attempt === 1) this.options.onConnection({ state: "connecting", attempt });
      let reason = "the event stream ended";
      let retryNow = false;
      try {
        const opened = await this.openStream(freshCookie);
        freshCookie = false;
        if (opened === "unauthorized") {
          // Cookie refused on a host that was reachable a moment ago: it was
          // restarted. Fetch the page again straight away, once.
          freshCookie = true;
          retryNow = attempt === 1;
          reason = "the host restarted (new session)";
        } else {
          attempt = 0;
        }
      } catch (error) {
        reason = describeFailure(error);
      }
      if (this.stopped) break;
      const delay = retryNow || this.skipWait ? 0 : this.backoff(Math.max(1, attempt));
      this.skipWait = false;
      this.options.onConnection({
        state: "reconnecting",
        attempt: Math.max(1, attempt),
        reason,
        retryInMs: delay,
      });
      await this.sleep(delay);
    }
  }

  /** Resolves when the stream ends; "unauthorized" when the cookie was refused. */
  private async openStream(freshCookie: boolean): Promise<"ended" | "unauthorized"> {
    const authToken = await this.currentAuthToken();
    const cookie = await this.sessionCookie(freshCookie, authToken);
    const controller = new AbortController();
    this.stream = controller;
    let silence: ReturnType<typeof setTimeout> | undefined;
    // Aborting the signal is not always enough once the body is being read: on Node 22 a pending read of a
    // fetch body can stay pending after the abort (measured: 9 runs in 15). Every abort — silence,
    // stop(), visibility — also cancels the reader, which ends the read for certain.
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    controller.signal.addEventListener("abort", () => reader?.cancel(controller.signal.reason).catch(() => undefined), {
      once: true,
    });
    const armSilence = () => {
      if (silence !== undefined) clearTimeout(silence);
      silence = setTimeout(() => controller.abort(new SilentStreamError()), this.silenceTimeoutMs);
    };
    try {
      armSilence();
      const response = await this.fetch(this.url(`/api/events?client=${this.clientId}&visible=${this.active ? "1" : "0"}`), {
        method: "GET",
        redirect: "error",
        signal: controller.signal,
        headers: {
          ...this.authorization(authToken),
          cookie: `${REMOTE_COOKIE_NAME}=${cookie}`,
          accept: "text/event-stream",
        },
      });
      if (response.status === 401) {
        await response.body?.cancel().catch(() => undefined);
        this.cookie = undefined;
        return "unauthorized";
      }
      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => undefined);
        throw new RemoteHttpError(response.status, `the host answered ${response.status} to the event stream`);
      }
      this.options.onConnection({ state: "connected" });
      const parser = new SseParser();
      const decoder = new TextDecoder();
      reader = (response.body as ReadableStream<Uint8Array>).getReader();
      if (controller.signal.aborted) reader.cancel(controller.signal.reason).catch(() => undefined);
      for (;;) {
        const { done, value: chunk } = await reader.read();
        if (done) break;
        armSilence();
        for (const data of parser.push(decoder.decode(chunk, { stream: true }))) {
          let message: unknown;
          try {
            message = JSON.parse(data);
          } catch {
            continue;
          }
          this.options.onMessage(message);
        }
      }
      if (controller.signal.reason instanceof SilentStreamError) throw controller.signal.reason;
      return "ended";
    } catch (error) {
      if (controller.signal.reason instanceof SilentStreamError) {
        throw controller.signal.reason;
      }
      throw error;
    } finally {
      if (silence !== undefined) clearTimeout(silence);
      if (this.stream === controller) this.stream = undefined;
      controller.abort();
    }
  }

  private sleep(ms: number): Promise<void> {
    if (ms <= 0 || this.stopped) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.wakeUp = undefined;
        resolve();
      }, ms);
      this.wakeUp = () => {
        clearTimeout(timer);
        this.wakeUp = undefined;
        resolve();
      };
    });
  }
}

class SilentStreamError extends Error {
  constructor() {
    super("no data from the host for too long");
    this.name = "SilentStreamError";
  }
}

async function jsonBody(response: Response): Promise<{ body?: Record<string, unknown> }> {
  try {
    const text = await response.text();
    if (text === "") return {};
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? { body: parsed as Record<string, unknown> }
      : {};
  } catch {
    return {};
  }
}
