/**
 * A stand-in for `localharness-web`, for the remote-mode client tests.
 *
 * It applies the same admission rules as apps/web/src/host/server.ts — the
 * cookie minted by `GET /`, required on `/api/`; `Origin` equal to the served
 * origin and a JSON body on every POST — and speaks the same SSE framing, so a
 * client that passes here passes there. What it does with an admitted request
 * is up to each test.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export interface RecordedRequest {
  method: string;
  path: string;
  /** The query string, without the `?`. */
  query: string;
  headers: IncomingMessage["headers"];
  body?: Record<string, unknown>;
}

export type Handler = (
  body: Record<string, unknown>,
  request: RecordedRequest,
) => { status: number; body?: unknown } | Promise<{ status: number; body?: unknown }>;

export function snapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    mode: "chat",
    profile: "local",
    profiles: [{ name: "local", model: "test-model", location: "local" }, { name: "other", location: "remote" }],
    model: "test-model",
    endpoint: "http://127.0.0.1:1/v1",
    location: "local",
    connected: true,
    contextSize: 32768,
    supportsImages: false,
    busy: false,
    permissionMode: "profile",
    sshMode: "profile",
    policies: { files: "ask", terminal: "ask", mcp: "deny", ssh: "blocked" },
    services: [],
    events: [],
    pendingDecisions: [],
    chatId: "chat-1.jsonl",
    ...overrides,
  };
}

export class FakeWebHost {
  token = "token-1";
  readonly requests: RecordedRequest[] = [];
  readonly handlers = new Map<string, Handler>();
  state: Record<string, unknown> = snapshot();
  /** When set, `/api/events` answers headers and then stays silent. */
  silent = false;
  private readonly streams = new Set<ServerResponse>();
  private server: Server | undefined;
  port = 0;

  get origin(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  get streamCount(): number {
    return this.streams.size;
  }

  async start(port = 0): Promise<number> {
    this.server = createServer((request, response) => void this.handle(request, response));
    await new Promise<void>((resolve) => this.server!.listen(port, "127.0.0.1", resolve));
    const address = this.server.address();
    this.port = typeof address === "object" && address ? address.port : 0;
    return this.port;
  }

  publish(message: unknown): void {
    for (const stream of this.streams) stream.write(`id: 1\ndata: ${JSON.stringify(message)}\n\n`);
  }

  /** Close every open stream, as a host does when it shuts down. */
  endStreams(): void {
    for (const stream of [...this.streams]) stream.end();
    this.streams.clear();
  }

  /** A restarted host: new token, old streams gone. */
  restart(): void {
    this.token = `${this.token}-restarted`;
    this.endStreams();
  }

  posts(path: string): RecordedRequest[] {
    return this.requests.filter((request) => request.method === "POST" && request.path === path);
  }

  async close(): Promise<void> {
    this.endStreams();
    const server = this.server;
    this.server = undefined;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const method = request.method ?? "GET";
    const parsedUrl = new URL(request.url ?? "/", "http://placeholder");
    const path = parsedUrl.pathname;
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    let body: Record<string, unknown> | undefined;
    try {
      body = raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
    } catch {
      body = undefined;
    }
    const recorded: RecordedRequest = {
      method,
      path,
      query: parsedUrl.search.replace(/^\?/u, ""),
      headers: request.headers,
      ...(body ? { body } : {}),
    };
    this.requests.push(recorded);

    if (request.headers.host !== `127.0.0.1:${this.port}`) return this.json(response, 421, { error: "Unrecognized host" });
    if (method === "GET" && path === "/") {
      response.writeHead(200, {
        "content-type": "text/html",
        "set-cookie": `localharness_web_session=${this.token}; HttpOnly; SameSite=Strict; Path=/`,
      });
      response.end("<!doctype html>");
      return;
    }
    if (!path.startsWith("/api/")) return this.json(response, 404, { error: "Not found" });
    if (request.headers.cookie !== `localharness_web_session=${this.token}`) {
      return this.json(response, 401, { error: "invalid browser session" });
    }
    if (method === "GET" && path === "/api/events") {
      response.writeHead(200, { "content-type": "text/event-stream" });
      this.streams.add(response);
      response.on("close", () => this.streams.delete(response));
      if (!this.silent) response.write(`retry: 1000\ndata: ${JSON.stringify({ type: "bootstrap", state: this.state })}\n\n`);
      else response.write(": hello\n\n");
      return;
    }
    const handler = this.handlers.get(`${method} ${path}`) ?? this.handlers.get(path);
    if (method === "GET") {
      if (handler) {
        const result = await handler({}, recorded);
        return this.json(response, result.status, result.body);
      }
      // What localharness-web answers to a GET it has no route for: its
      // "everything past here is a POST" branch.
      return this.json(response, 405, { error: "method not allowed" });
    }
    if (method !== "POST") return this.json(response, 405, { error: "method not allowed" });
    if (request.headers.origin !== this.origin) return this.json(response, 403, { error: "cross-origin request refused" });
    if (!(request.headers["content-type"] ?? "").startsWith("application/json")) {
      return this.json(response, 415, { error: "application/json required" });
    }
    if (!handler) return this.json(response, 404, { error: "API route not found" });
    const result = await handler(body ?? {}, recorded);
    this.json(response, result.status, result.body);
  }

  private json(response: ServerResponse, status: number, value: unknown): void {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(value === undefined ? "" : JSON.stringify(value));
  }
}

/** Resolve once `predicate` holds, polling; fail after `timeoutMs`. */
export async function until(predicate: () => boolean, timeoutMs = 3_000, what = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
