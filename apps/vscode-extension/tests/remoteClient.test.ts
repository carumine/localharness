import { createServer } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  RemoteHostClient,
  SseParser,
  sessionCookieFrom,
  type RemoteConnection,
} from "../src/remote/remoteClient.js";
import { parseRemoteUrl, type RemoteTarget } from "../src/remote/remoteUrl.js";
import { FakeWebHost, until } from "./remoteFakeHost.js";

const hosts: FakeWebHost[] = [];
const clients: RemoteHostClient[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) client.dispose();
  await Promise.all(hosts.splice(0).map((host) => host.close()));
});

function targetFor(origin: string): RemoteTarget {
  const parsed = parseRemoteUrl(origin);
  if (!parsed?.ok) throw new Error(`bad origin ${origin}`);
  return parsed.target;
}

async function startHost(): Promise<FakeWebHost> {
  const host = new FakeWebHost();
  await host.start();
  hosts.push(host);
  return host;
}

function connect(origin: string, options: { silenceTimeoutMs?: number } = {}) {
  const messages: Array<Record<string, unknown>> = [];
  const states: RemoteConnection[] = [];
  const client = new RemoteHostClient({
    target: targetFor(origin),
    onMessage: (message) => messages.push(message as Record<string, unknown>),
    onConnection: (state) => states.push(state),
    backoffMs: () => 50,
    requestTimeoutMs: 1_000,
    ...options,
  });
  clients.push(client);
  return { client, messages, states };
}

describe("SSE parser", () => {
  it("joins data lines, skips comments and survives chunks split anywhere", () => {
    const parser = new SseParser();
    const stream = 'retry: 1000\r\ndata: {"a":\r\ndata: 1}\r\n\r\n: ping\n\nid: 2\ndata: {"b":2}\n\n';
    const seen: string[] = [];
    for (const character of stream) seen.push(...parser.push(character));
    expect(seen).toEqual(['{"a":\n1}', '{"b":2}']);
  });
});

describe("session cookie", () => {
  it("reads only the host's cookie out of Set-Cookie", () => {
    const headers = new Headers();
    headers.append("set-cookie", "other=1; Path=/");
    headers.append("set-cookie", "localharness_web_session=abc_DEF-1; HttpOnly; SameSite=Strict; Path=/");
    expect(sessionCookieFrom(headers)).toBe("abc_DEF-1");
    expect(sessionCookieFrom(new Headers())).toBeUndefined();
  });
});

describe("remote host client", () => {
  it("fetches the cookie from the page, opens the stream and receives the bootstrap", async () => {
    const host = await startHost();
    const { client, messages, states } = connect(host.origin);
    client.start();
    await until(() => messages.length > 0, 3_000, "bootstrap");
    expect(messages[0]).toMatchObject({ type: "bootstrap", state: { profile: "local" } });
    expect(states.map((state) => state.state)).toEqual(["connecting", "connected"]);
    const [page, events] = host.requests;
    expect(page).toMatchObject({ method: "GET", path: "/" });
    expect(events).toMatchObject({ method: "GET", path: "/api/events" });
    expect(events!.headers.cookie).toBe(`localharness_web_session=${host.token}`);
    host.publish({ type: "delta", text: "Hi" });
    await until(() => messages.length === 2, 3_000, "delta");
    expect(messages[1]).toEqual({ type: "delta", text: "Hi" });
  });

  it("posts JSON with the configured Origin and reports the host's answer", async () => {
    const host = await startHost();
    host.handlers.set("/api/messages", () => ({ status: 409, body: { error: "the session is busy or the message is empty" } }));
    const { client } = connect(host.origin);
    const reply = await client.post("/api/messages", { text: "hello" });
    expect(reply).toEqual({ status: 409, body: { error: "the session is busy or the message is empty" } });
    const [post] = host.posts("/api/messages");
    expect(post!.headers.origin).toBe(host.origin);
    expect(post!.headers["content-type"]).toBe("application/json");
    expect(post!.body).toEqual({ text: "hello" });
  });

  it("reconnects when the stream ends and reads a fresh bootstrap", async () => {
    const host = await startHost();
    const { client, messages, states } = connect(host.origin);
    client.start();
    await until(() => messages.length === 1, 3_000, "first bootstrap");
    host.state = { ...host.state, chatId: "chat-2.jsonl" };
    host.endStreams();
    await until(() => messages.length === 2, 3_000, "second bootstrap");
    expect(messages[1]).toMatchObject({ type: "bootstrap", state: { chatId: "chat-2.jsonl" } });
    expect(states.some((state) => state.state === "reconnecting")).toBe(true);
  });

  it("asks for a new cookie when the host restarted, on the stream and on a post", async () => {
    const host = await startHost();
    host.handlers.set("/api/stop", () => ({ status: 202, body: { accepted: true } }));
    const { client, messages } = connect(host.origin);
    client.start();
    await until(() => messages.length === 1, 3_000, "first bootstrap");
    host.restart();
    await until(() => messages.length === 2, 3_000, "bootstrap after restart");
    expect(host.requests.filter((request) => request.path === "/").length).toBe(2);
    host.restart();
    const reply = await client.post("/api/stop", {});
    expect(reply.status).toBe(202);
    const stops = host.posts("/api/stop");
    expect(stops.at(-1)!.headers.cookie).toBe(`localharness_web_session=${host.token}`);
  });

  it("treats a silent stream as dead and reconnects", async () => {
    const host = await startHost();
    host.silent = true;
    const { client, states } = connect(host.origin, { silenceTimeoutMs: 150 });
    client.start();
    await until(
      () => states.some((state) => state.state === "reconnecting" && /no data/u.test(state.reason)),
      3_000,
      "silence detected",
    );
    await until(() => host.requests.filter((request) => request.path === "/api/events").length >= 2, 3_000, "second stream");
  });

  it("explains an unreachable host without blocking, and keeps retrying", async () => {
    const host = await startHost();
    const origin = host.origin;
    await host.close();
    const { client, states } = connect(origin);
    client.start();
    await until(() => states.filter((state) => state.state === "reconnecting").length >= 2, 3_000, "retries");
    const reconnecting = states.find((state) => state.state === "reconnecting");
    expect(reconnecting).toMatchObject({ reason: expect.stringMatching(/connection refused/u) });
    const reply = await client.post("/api/messages", { text: "hello" });
    expect(reply.status).toBe(0);
    expect(reply.error).toMatch(/connection refused/u);
  });

  it("says which --allowed-host is missing when the host answers 421", async () => {
    const host = await startHost();
    // The fake host only answers 127.0.0.1:<port>; dialling localhost is a name it refuses.
    const { client } = connect(`http://localhost:${host.port}`);
    const reply = await client.get("/api/chats");
    expect(reply.status).toBe(421);
    expect(reply.error).toContain(`--allowed-host localhost:${host.port}`);
  });

  it("follows no redirect, so a host cannot send it to another machine", async () => {
    const elsewhere = await startHost();
    const redirecting = createServer((_request, response) => {
      response.writeHead(302, { location: `${elsewhere.origin}/` });
      response.end();
    });
    await new Promise<void>((resolve) => redirecting.listen(0, "127.0.0.1", resolve));
    const address = redirecting.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      const { client } = connect(`http://127.0.0.1:${port}`);
      const reply = await client.post("/api/messages", { text: "secret prompt" });
      expect(reply.status).toBe(0);
      expect(elsewhere.requests).toEqual([]);
    } finally {
      redirecting.closeAllConnections();
      await new Promise<void>((resolve) => redirecting.close(() => resolve()));
    }
  });

  it("never puts the cookie in an error or a connection state", async () => {
    const host = await startHost();
    host.token = "very-secret-token-value";
    const { client, states } = connect(host.origin);
    client.start();
    await until(() => states.some((state) => state.state === "connected"), 3_000, "connected");
    host.handlers.set("/api/stop", () => ({ status: 500, body: { error: "internal server error" } }));
    const reply = await client.post("/api/stop", {});
    await host.close();
    await until(() => states.some((state) => state.state === "reconnecting"), 3_000, "reconnecting");
    expect(JSON.stringify({ reply, states })).not.toContain("very-secret-token-value");
  });

  it("refuses a path that would leave the configured origin", async () => {
    const host = await startHost();
    const { client } = connect(host.origin);
    const reply = await client.post("//elsewhere.example/api/messages", {});
    expect(reply).toMatchObject({ status: 0, error: expect.stringMatching(/leaves the configured origin/u) });
    expect(host.posts("/api/messages")).toEqual([]);
  });
});
