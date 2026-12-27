import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// The server reads its bundled page script from next to itself at startup; in a
// source test run that bundle does not exist, so only that one read is faked.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readFile: ((path: unknown, ...rest: unknown[]) =>
      String(path).endsWith("client.js")
        ? Promise.resolve("/* client */")
        : (actual.readFile as (...args: unknown[]) => Promise<unknown>)(path, ...rest)) as typeof actual.readFile,
  };
});

const { EventBroker, startWebServer } = await import("../src/host/server.js");
type Handle = Awaited<ReturnType<typeof startWebServer>>;

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

function call(
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const outgoing = request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: options.method ?? "GET",
        headers: { host: `127.0.0.1:${port}`, ...options.headers },
      },
      (incoming) => {
        const chunks: Buffer[] = [];
        incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
        incoming.on("end", () =>
          resolve({ status: incoming.statusCode ?? 0, headers: incoming.headers, body: Buffer.concat(chunks) }),
        );
      },
    );
    outgoing.on("error", reject);
    if (options.body !== undefined) outgoing.write(options.body);
    outgoing.end();
  });
}

describe("web HTTP server, end to end", () => {
  let root: string;
  let artifact: string;
  let handle: Handle;
  let port: number;
  let cookie: string;
  const decided: string[] = [];

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "lh-web-http-"));
    artifact = join(root, "report.txt");
    await writeFile(artifact, "x".repeat(200_000));
    const session = {
      chatRoot: root,
      chatId: "current",
      acceptsImages: false,
      snapshot: () => ({ ok: true }),
      diagnostics: async () => ({}),
      downloadableArtifact: async (name: string) => (name === "report.txt" ? artifact : undefined),
      decide: (id: string) => {
        decided.push(id);
        return id === "call-1";
      },
      refreshCapabilities: async () => {},
    };
    handle = await startWebServer(session as never, new EventBroker(), 0);
    port = Number(new URL(handle.origin).port);
    const page = await call(port, "/");
    cookie = String(page.headers["set-cookie"]).split(";")[0]!;
  });

  afterAll(async () => {
    await handle.close();
    await rm(root, { recursive: true, force: true });
  });

  const post = (path: string, body: unknown, extra: Record<string, string> = {}) =>
    call(port, path, {
      method: "POST",
      headers: {
        cookie,
        origin: `http://127.0.0.1:${port}`,
        "content-type": "application/json",
        ...extra,
      },
      body: JSON.stringify(body),
    });

  it("answers nothing to a host it does not recognise", async () => {
    expect((await call(port, "/", { headers: { host: `evil.example:${port}` } })).status).toBe(421);
  });

  it("serves the page with an HttpOnly, SameSite=Strict session cookie", async () => {
    const page = await call(port, "/");
    expect(page.status).toBe(200);
    expect(String(page.headers["set-cookie"])).toMatch(/HttpOnly; SameSite=Strict/);
  });

  it("refuses the API without the session cookie", async () => {
    expect((await call(port, "/api/state")).status).toBe(401);
    expect((await call(port, "/api/state", { headers: { cookie } })).status).toBe(200);
  });

  it("answers retired mirror routes exactly like an unknown API route", async () => {
    const unknownGet = await call(port, "/api/not-a-route", { headers: { cookie } });
    for (const path of ["/api/mirror", "/api/mirror/chat/events", "/api/mirror/chat/input"]) {
      const reply = await call(port, path, { headers: { cookie } });
      expect(reply.status).toBe(unknownGet.status);
      expect(reply.body.equals(unknownGet.body)).toBe(true);
    }

    const unknownPost = await post("/api/not-a-route", {});
    for (const path of ["/api/mirror/chat/events", "/api/mirror/chat/input"]) {
      const reply = await post(path, {});
      expect(reply.status).toBe(unknownPost.status);
      expect(reply.body.equals(unknownPost.body)).toBe(true);
    }
  });

  it("refuses a mutation from another origin or without JSON", async () => {
    expect((await post("/api/stop", {}, { origin: "http://evil.example" })).status).toBe(403);
    expect((await post("/api/stop", {}, { "content-type": "text/plain" })).status).toBe(415);
  });

  it("treats a malformed decision id as a stale one, not a server error", async () => {
    const reply = await post("/api/decisions/%E0%A4%A", { decision: "deny" });
    expect(reply.status).toBe(404);
    expect(decided).toEqual([]);
    expect((await post("/api/decisions/call-1", { decision: "allow_once" })).status).toBe(200);
  });

  it("streams an artifact whole, with its real length", async () => {
    const reply = await call(port, "/api/artifacts/report.txt", { headers: { cookie } });
    expect(reply.status).toBe(200);
    expect(reply.headers["content-length"]).toBe("200000");
    expect(reply.body.length).toBe(200_000);
    expect(String(reply.headers["content-disposition"])).toContain('filename="report.txt"');
    expect((await call(port, "/api/artifacts/other.txt", { headers: { cookie } })).status).toBe(404);
  });
});

describe("web HTTP server: presence and phone notifications", () => {
  let handle: Handle;
  let bare: Handle;
  let port: number;
  let barePort: number;
  let cookie: string;
  let bareCookie: string;
  const broker = new EventBroker();
  const subscribed: unknown[] = [];
  const session = {
    chatRoot: tmpdir(),
    chatId: "current",
    acceptsImages: false,
    snapshot: () => ({ ok: true }),
    refreshIfStale: async () => {},
  };

  beforeAll(async () => {
    handle = await startWebServer(session as never, broker, 0, {
      host: "127.0.0.1",
      allowedHosts: [],
      notifications: {
        publicKey: async () => "BPublicKey",
        list: async () => [{ id: "abc", label: "iPhone · Safari app", createdAt: "2026-01-01T00:00:00.000Z", service: "web.push.apple.com" }],
        subscribe: async (subscription: unknown) => {
          if ((subscription as { endpoint?: unknown })?.endpoint === undefined) {
            throw Object.assign(new Error("subscription.endpoint must be a string"), { statusCode: 400 });
          }
          if ((subscription as { endpoint?: unknown }).endpoint === "https://broken.example/x") {
            throw new Error("/home/user/.localharness/web-push/subscriptions.json cannot be written");
          }
          subscribed.push(subscription);
          return { id: "abc", label: "x", createdAt: "2026-01-01T00:00:00.000Z", service: "push.example" };
        },
        unsubscribe: async (target: string) => target === "abc",
        test: async () => ({ delivered: 1, failed: 0 }),
      },
    });
    port = Number(new URL(handle.origin).port);
    cookie = String((await call(port, "/")).headers["set-cookie"]).split(";")[0]!;
    bare = await startWebServer(session as never, new EventBroker(), 0);
    barePort = Number(new URL(bare.origin).port);
    bareCookie = String((await call(barePort, "/")).headers["set-cookie"]).split(";")[0]!;
  });

  afterAll(async () => {
    await handle.close();
    await bare.close();
  });

  const post = (target: number, jar: string, path: string, body: unknown, extra: Record<string, string> = {}) =>
    call(target, path, {
      method: "POST",
      headers: { cookie: jar, origin: `http://127.0.0.1:${target}`, "content-type": "application/json", ...extra },
      body: JSON.stringify(body),
    });

  it("lets the page declare a manifest and a service worker in its CSP", async () => {
    const page = await call(port, "/");
    expect(String(page.headers["content-security-policy"])).toMatch(/manifest-src 'self'/u);
    expect(String(page.headers["content-security-policy"])).toMatch(/worker-src 'self'/u);
    expect(page.body.toString()).toContain('<link rel="manifest" href="/manifest.webmanifest">');
  });

  it("serves real PNG icons of the advertised sizes", async () => {
    for (const [path, size] of [["/icon-192.png", 192], ["/icon-512.png", 512], ["/apple-touch-icon.png", 180]] as const) {
      const icon = (await call(port, path)).body;
      expect(icon.subarray(1, 4).toString("ascii"), path).toBe("PNG");
      expect(icon.readUInt32BE(16), path).toBe(size);
      expect(icon.readUInt32BE(20), path).toBe(size);
    }
  });

  it("tracks presence from the event stream's URL and the page's reports", async () => {
    await new Promise<void>((resolve, reject) => {
      const stream = request(
        {
          host: "127.0.0.1",
          port,
          path: "/api/events?client=page-test-0001&visible=1",
          headers: { host: `127.0.0.1:${port}`, cookie },
        },
        (incoming) => {
          incoming.once("data", async () => {
            try {
              expect(broker.activeClientCount).toBe(1);
              const hidden = await post(port, cookie, "/api/presence", { client: "page-test-0001", visible: false });
              expect(hidden.status).toBe(200);
              expect(JSON.parse(hidden.body.toString())).toEqual({ known: true });
              expect(broker.activeClientCount).toBe(0);
              expect((await post(port, cookie, "/api/presence", { client: "x", visible: true })).status).toBe(400);
              expect((await post(port, cookie, "/api/presence", { client: "page-test-0001", visible: true }, { origin: "http://evil.example" })).status).toBe(403);
              stream.destroy();
              resolve();
            } catch (error) {
              reject(error);
            }
          });
        },
      );
      stream.on("error", () => undefined);
      stream.end();
    });
  });

  it("answers the push routes through the host's notifications, behind the session", async () => {
    expect((await call(port, "/api/push")).status).toBe(401);
    const list = await call(port, "/api/push", { headers: { cookie } });
    expect(JSON.parse(list.body.toString()).subscriptions).toHaveLength(1);
    expect(JSON.parse((await call(port, "/api/push/key", { headers: { cookie } })).body.toString())).toEqual({ publicKey: "BPublicKey" });

    const subscription = { endpoint: "https://push.example/x", keys: { p256dh: "p", auth: "a" } };
    expect((await post(port, cookie, "/api/push/subscribe", { subscription, label: "phone" })).status).toBe(200);
    expect(subscribed).toEqual([subscription]);
    const malformed = await post(port, cookie, "/api/push/subscribe", { subscription: {} });
    expect(malformed.status).toBe(400);
    expect(JSON.parse(malformed.body.toString()).error).toMatch(/endpoint/);
    // A failure of the host's own disk reaches the page without its path.
    const broken = await post(port, cookie, "/api/push/subscribe", { subscription: { endpoint: "https://broken.example/x" } });
    expect(broken.status).toBe(500);
    expect(broken.body.toString()).not.toContain("/home/user");

    expect(JSON.parse((await post(port, cookie, "/api/push/unsubscribe", { id: "abc" })).body.toString())).toEqual({ removed: true });
    expect((await post(port, cookie, "/api/push/unsubscribe", {})).status).toBe(400);
    expect(JSON.parse((await post(port, cookie, "/api/push/test", {})).body.toString())).toEqual({ delivered: 1, failed: 0 });
    expect((await post(port, cookie, "/api/push/test", {}, { origin: "http://evil.example" })).status).toBe(403);
  });

  it("answers 404 on the push routes of a host without notifications", async () => {
    expect((await call(barePort, "/api/push", { headers: { cookie: bareCookie } })).status).toBe(404);
    expect((await call(barePort, "/api/push/key", { headers: { cookie: bareCookie } })).status).toBe(404);
    expect((await post(barePort, bareCookie, "/api/push/test", {})).status).toBe(404);
  });
});
