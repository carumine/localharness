import { request } from "node:http";
import { describe, expect, it, vi, beforeAll, afterAll } from "vitest";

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

const { EventBroker, relativeWorkspacePath, startWebServer } = await import("../src/host/server.js");

interface Reply {
  status: number;
  body: Record<string, any>;
}

function call(
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Reply & { headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    const outgoing = request(
      { host: "127.0.0.1", port, path, method: options.method ?? "GET", headers: { host: `127.0.0.1:${port}`, ...options.headers } },
      (incoming) => {
        const chunks: Buffer[] = [];
        incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
        incoming.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let body: Record<string, any> = {};
          try {
            body = text ? JSON.parse(text) : {};
          } catch {
            body = { text };
          }
          resolve({ status: incoming.statusCode ?? 0, headers: incoming.headers, body });
        });
      },
    );
    outgoing.on("error", reject);
    if (options.body !== undefined) outgoing.write(options.body);
    outgoing.end();
  });
}

const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";

/*
 * The routes of the remote diff: authenticated like every /api route (cookie
 * or Bearer token, Host header), the undo behind the Origin and JSON gates of
 * every mutation, the path checked before the session sees it.
 */
describe("web host change routes", () => {
  const token = "t".repeat(40);
  let handle: Awaited<ReturnType<typeof startWebServer>>;
  let port: number;
  let cookie: string;
  const fileCalls: Array<{ id: string; path: string; side: string }> = [];
  const undoCalls: unknown[] = [];
  const forgotten: string[] = [];
  let undoAnswer: unknown = { ok: true, results: [] };

  beforeAll(async () => {
    const session = {
      chatRoot: "/tmp/unused-ws",
      chatId: "current",
      acceptsImages: false,
      snapshot: () => ({ ok: true }),
      refreshIfStale: async () => {},
      changesView: () => ({
        available: true,
        since: "2026-11-20T00:00:00.000Z",
        changes: [{ id: ID, callId: "call_1", tool: "write_file", at: "x", files: [], diff: true, undo: "next" }],
        undo: { allowed: true },
      }),
      changeFile: (id: string, path: string, side: string) => {
        fileCalls.push({ id, path, side });
        if (path === "big.bin") return { status: "too_large", bytes: 9_000_000, limit: 2_097_152 };
        return path === "a.txt" ? { status: "ok", exists: true, content: "hello\n", bytes: 6 } : { status: "not_found" };
      },
      forgetChanges: (id: string) => forgotten.push(id),
      undoChanges: async (body: unknown) => {
        undoCalls.push(body);
        return undoAnswer;
      },
    };
    handle = await startWebServer(session as never, new EventBroker(), 0, {
      host: "127.0.0.1",
      allowedHosts: [],
      authToken: token,
    });
    port = Number(new URL(handle.origin).port);
    const page = await call(port, `/?token=${token}`);
    cookie = String(page.headers["set-cookie"]).split(";")[0]!;
  });

  afterAll(async () => {
    await handle.close();
  });

  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    call(port, path, {
      method: "POST",
      headers: { cookie, origin: `http://127.0.0.1:${port}`, "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });

  it("refuses every change route without the cookie or the token", async () => {
    expect((await call(port, "/api/changes")).status).toBe(401);
    expect((await call(port, `/api/changes/file?id=${ID}&path=a.txt&side=after`)).status).toBe(401);
    expect(
      (await call(port, "/api/changes/undo", {
        method: "POST",
        headers: { origin: `http://127.0.0.1:${port}`, "content-type": "application/json" },
        body: JSON.stringify({ all: true }),
      })).status,
    ).toBe(401);
    expect((await call(port, "/api/changes", { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
    expect(undoCalls).toEqual([]);
  });

  it("refuses a Host header it does not answer to", async () => {
    expect((await call(port, "/api/changes", { headers: { cookie, host: `evil.example:${port}` } })).status).toBe(421);
  });

  it("lists the changes with the cookie or the Bearer token", async () => {
    const withCookie = await call(port, "/api/changes", { headers: { cookie } });
    expect(withCookie.status).toBe(200);
    expect(withCookie.body.changes[0].id).toBe(ID);
    const withToken = await call(port, "/api/changes", { headers: { authorization: `Bearer ${token}` } });
    expect(withToken.status).toBe(200);
  });

  it("serves one side of a recorded file, 404 for anything else, 413 above the limit", async () => {
    const ok = await call(port, `/api/changes/file?id=${ID}&path=a.txt&side=before`, { headers: { cookie } });
    expect(ok).toMatchObject({ status: 200, body: { exists: true, content: "hello\n", bytes: 6 } });
    expect((await call(port, `/api/changes/file?id=${ID}&path=other.txt&side=before`, { headers: { cookie } })).status).toBe(404);
    const big = await call(port, `/api/changes/file?id=${ID}&path=big.bin&side=after`, { headers: { cookie } });
    expect(big.status).toBe(413);
  });

  it("stops path traversal and malformed ids before the session sees them", async () => {
    fileCalls.length = 0;
    for (const path of ["../etc/passwd", "a/../../b", "/etc/passwd", "C:/Windows/win.ini", "..\\x", "", "a%00b"]) {
      const reply = await call(port, `/api/changes/file?id=${ID}&path=${encodeURIComponent(path === "a%00b" ? "a\0b" : path)}&side=after`, {
        headers: { cookie },
      });
      expect(reply.status, path).toBe(400);
    }
    expect((await call(port, `/api/changes/file?id=../x&path=a.txt&side=after`, { headers: { cookie } })).status).toBe(400);
    expect((await call(port, `/api/changes/file?id=${ID}&path=a.txt&side=middle`, { headers: { cookie } })).status).toBe(400);
    expect(fileCalls).toEqual([]);
  });

  it("puts the undo behind the Origin and JSON gates, and checks its body", async () => {
    undoCalls.length = 0;
    expect((await post("/api/changes/undo", { all: true }, { origin: "http://evil.example" })).status).toBe(403);
    expect(
      (await call(port, "/api/changes/undo", {
        method: "POST",
        headers: { cookie, origin: `http://127.0.0.1:${port}`, "content-type": "text/plain" },
        body: "{}",
      })).status,
    ).toBe(415);
    expect((await call(port, "/api/changes/undo", { headers: { cookie } })).status).toBe(405);
    expect((await post("/api/changes/undo", {})).status).toBe(400);
    expect((await post("/api/changes/undo", { id: "../../x" })).status).toBe(400);
    expect(undoCalls).toEqual([]);
  });

  it("passes an admitted undo to the session: 200 with results, 409 with the session's code", async () => {
    undoCalls.length = 0;
    undoAnswer = { ok: true, results: [{ id: ID, status: "restored", paths: ["a.txt"], detail: "reverted write_file · a.txt" }] };
    const done = await post("/api/changes/undo", { id: ID });
    expect(done).toMatchObject({ status: 200, body: { results: [{ status: "restored" }] } });
    undoAnswer = { ok: false, code: "busy", error: "an undo can run when the current turn ends" };
    const busy = await post("/api/changes/undo", { all: true });
    expect(busy).toMatchObject({ status: 409, body: { code: "busy" } });
    expect(undoCalls).toEqual([{ id: ID }, { all: true }]);
  });
});

describe("web host change routes, chat deletion", () => {
  it("forgets the changes of a deleted chat", async () => {
    const forgotten: string[] = [];
    const session = {
      chatRoot: "/tmp/unused-ws",
      chatId: "current-unused-ws.jsonl",
      snapshot: () => ({ ok: true }),
      forgetChanges: (id: string) => forgotten.push(id),
    };
    const handle = await startWebServer(session as never, new EventBroker(), 0);
    try {
      const port = Number(new URL(handle.origin).port);
      const page = await call(port, "/");
      const cookie = String(page.headers["set-cookie"]).split(";")[0]!;
      const reply = await call(port, "/api/chats/delete", {
        method: "POST",
        headers: { cookie, origin: `http://127.0.0.1:${port}`, "content-type": "application/json" },
        body: JSON.stringify({ id: "20261120-old-unused-ws.jsonl" }),
      });
      expect(reply.status).toBe(200);
      expect(forgotten).toEqual(["20261120-old-unused-ws.jsonl"]);
    } finally {
      await handle.close();
    }
  });
});

describe("relativeWorkspacePath", () => {
  it("accepts relative paths inside the workspace only", () => {
    expect(relativeWorkspacePath("src/a.ts")).toBe(true);
    expect(relativeWorkspacePath("a..b/c")).toBe(true);
    expect(relativeWorkspacePath("../a")).toBe(false);
    expect(relativeWorkspacePath("src\\..\\..\\a")).toBe(false);
    expect(relativeWorkspacePath("/abs")).toBe(false);
    expect(relativeWorkspacePath("D:\\x")).toBe(false);
    expect(relativeWorkspacePath("")).toBe(false);
  });
});
