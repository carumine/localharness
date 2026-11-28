/**
 * The hub over real HTTP: who may write, who may read, and what a page comes
 * out as.
 *
 * The two credentials are the point of the whole design, so they are tested
 * against a live listener rather than against the handlers: a push must land
 * with the push token ALONE (a host has no session cookie), and a page must
 * refuse everyone who does not hold the chat's own credential.
 */

import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { encodeArtifactPush } from "@localharness/tools-node";
import type { PublishedArtifact } from "@localharness/protocol";

type FsPromises = typeof import("node:fs/promises");

// The server reads its bundled page script from next to itself at startup; in a
// source test run that bundle does not exist, so only that one read is faked.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = (await importOriginal()) as FsPromises;
  const read = actual.readFile as (...args: unknown[]) => Promise<unknown>;
  return {
    ...actual,
    readFile: (path: unknown, ...rest: unknown[]): Promise<unknown> =>
      String(path).endsWith("client.js") ? Promise.resolve("/* client */") : read(path, ...rest),
  };
});

const { EventBroker, startWebServer } = await import("../src/host/server.js");
const { artifactFileId, PublishedStore } = await import("../src/host/publishedStore.js");
const { createPublishedHub, isHubBaseUrl } = await import("../src/host/publishedRoutes.js");

const CHAT_TOKEN = "chat-token-0123456789abcdef";
const PUSH_TOKEN = "push-token-0123456789abcdef";
const BASE_URL = "https://chat.example.org/a";

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

function call(
  port: number,
  path: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    /** One request on its own socket: for a body the server is told not to read. */
    singleConnection?: boolean;
  } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const outgoing = request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: options.method ?? "GET",
        agent: options.singleConnection === true ? false : undefined,
        headers: { host: `127.0.0.1:${port}`, ...options.headers },
      },
      (incoming) => {
        const chunks: Buffer[] = [];
        incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
        incoming.on("end", () =>
          resolve({
            status: incoming.statusCode ?? 0,
            headers: incoming.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    outgoing.on("error", reject);
    if (options.body !== undefined) outgoing.write(options.body);
    outgoing.end();
  });
}

function sha256Hex(content: Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

/** A link that carries the token once, the way a bookmark on a phone does. */
function tokenLink(path: string, token: string): string {
  return `${path}?token=${token}`;
}

/** One publish exactly as `artifact_publish` builds it, ready to push. */
function pushBody(file: string, content: Buffer, over: Partial<PublishedArtifact> = {}): string {
  const kind = file.endsWith(".svg") ? "svg" : file.endsWith(".md") ? "markdown" : "html";
  const artifact: PublishedArtifact = {
    id: artifactFileId(file)!,
    name: "bench-gpu",
    title: "Benchmark map",
    kind,
    version: 1,
    file,
    publishedAt: "2026-11-24T10:05:00.000Z",
    sizeBytes: content.length,
    ...over,
  };
  return JSON.stringify(encodeArtifactPush(artifact, content, sha256Hex(content), "workstation"));
}

const PAGE = Buffer.from("<!doctype html><title>bench</title><p>rows</p>", "utf8");
const SVG = Buffer.from("<svg xmlns=\"http://www.w3.org/2000/svg\"><text>x</text></svg>", "utf8");
const MARKDOWN = Buffer.from("# Title\n<script>alert(1)</script>", "utf8");

describe("the artifact hub over HTTP", () => {
  let root: string;
  let handle: Awaited<ReturnType<typeof startWebServer>>;
  let port: number;
  let store: PublishedStore;

  /** `null` means no Authorization header at all — `undefined` would take the default. */
  const push = (body: string, token: string | null = PUSH_TOKEN) =>
    call(port, "/api/published", {
      method: "POST",
      headers: {
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
        "content-type": "application/json",
      },
      body,
    });

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "lh-published-http-"));
    store = new PublishedStore({ directory: root });
    const hub = createPublishedHub({ store, pushToken: PUSH_TOKEN, publicBaseUrl: BASE_URL });
    handle = await startWebServer(
      { chatRoot: root, chatId: "current", snapshot: () => ({ ok: true }) } as never,
      new EventBroker(),
      0,
      { host: "127.0.0.1", allowedHosts: [], authToken: CHAT_TOKEN, published: hub },
    );
    port = Number(new URL(handle.origin).port);
  });

  afterAll(async () => {
    await handle.close();
    await rm(root, { recursive: true, force: true });
  });

  describe("writing", () => {
    it("refuses a push with no token or the wrong one", async () => {
      const body = pushBody("2026-11-24/trial-a1a1a1a1a1a1.html", PAGE);
      expect((await push(body, null)).status).toBe(401);
      expect((await push(body, "wrong-token")).status).toBe(401);
      expect((await store.list()).length).toBe(0);
    });

    it("takes a push from a machine that has no chat credential at all", async () => {
      const reply = await push(pushBody("2026-11-24/bench-gpu-0123456789ab.html", PAGE));

      expect(reply.status).toBe(200);
      expect(JSON.parse(reply.body.toString("utf8"))).toMatchObject({
        ok: true,
        duplicate: false,
        id: "0123456789ab",
        url: `${BASE_URL}/2026-11-24/bench-gpu-0123456789ab.html`,
      });
    });

    it("answers a repeated push with duplicate and the same address", async () => {
      const body = pushBody("2026-11-24/bench-gpu-1122334455ff.html", PAGE);
      expect((await push(body)).status).toBe(200);

      const again = await push(body);
      expect(again.status).toBe(200);
      expect(JSON.parse(again.body.toString("utf8"))).toMatchObject({ ok: true, duplicate: true });
    });

    it("refuses a body that is not JSON, and one that is not a push", async () => {
      expect((await push("non-json")).status).toBe(400);

      const otherSchema = await push(JSON.stringify({ schemaVersion: 2 }));
      expect(otherSchema.status).toBe(400);
      expect(JSON.parse(otherSchema.body.toString("utf8")).code).toBe("PUSH_SCHEMA");

      const noArtifact = await push(JSON.stringify({ schemaVersion: 1 }));
      expect(noArtifact.status).toBe(400);
      expect(JSON.parse(noArtifact.body.toString("utf8")).code).toBe("PUSH_ARTIFACT");
    });

    it("refuses a body that claims to be bigger than the ceiling", async () => {
      const oversized = await call(port, "/api/published", {
        method: "POST",
        singleConnection: true,
        headers: {
          authorization: `Bearer ${PUSH_TOKEN}`,
          "content-type": "application/json",
          "content-length": String(64 * 1024 * 1024),
        },
        body: "{}",
      });
      expect(oversized.status).toBe(413);
    });

    it("refuses a push whose content does not match its hash", async () => {
      // The size is corrected to the swapped bytes, so the envelope stays
      // self-consistent and only the hash gives the lie away: exactly what the
      // store checks and the protocol alone would not catch.
      const other = Buffer.from("<p>altro</p>", "utf8");
      const honest = JSON.parse(pushBody("2026-11-24/bench-gpu-3344556677bb.html", PAGE));
      const lying = {
        ...honest,
        artifact: { ...honest.artifact, sizeBytes: other.length },
        contentBase64: other.toString("base64"),
      };

      const reply = await push(JSON.stringify(lying));

      expect(reply.status).toBe(400);
      expect(JSON.parse(reply.body.toString("utf8")).code).toBe("PUSH_HASH");
      expect((await store.list()).find((entry) => entry.id === "3344556677bb")).toBeUndefined();
    });
  });

  describe("reading", () => {
    beforeAll(async () => {
      expect((await push(pushBody("2026-11-24/bench-gpu-0123456789ab.html", PAGE))).status).toBe(200);
      expect((await push(pushBody("2026-11-24/diagram-4455667788cc.svg", SVG))).status).toBe(200);
      expect((await push(pushBody("2026-11-24/nota-5566778899dd.md", MARKDOWN))).status).toBe(200);
    });

    it("never serves a page to someone with no credential", async () => {
      expect((await call(port, "/a/")).status).toBe(401);
      expect((await call(port, "/a/2026-11-24/bench-gpu-0123456789ab.html")).status).toBe(401);
      expect((await call(port, "/a/index.json")).status).toBe(401);
    });

    it("does not let the push token read", async () => {
      const reply = await call(port, "/a/", { headers: { authorization: `Bearer ${PUSH_TOKEN}` } });
      expect(reply.status).toBe(401);
    });

    it("serves the page to the chat token, byte for byte, sandboxed", async () => {
      const reply = await call(port, "/a/2026-11-24/bench-gpu-0123456789ab.html", {
        headers: { authorization: `Bearer ${CHAT_TOKEN}` },
      });

      expect(reply.status).toBe(200);
      expect(reply.body).toEqual(PAGE);
      expect(String(reply.headers["content-security-policy"])).toContain("sandbox allow-scripts");
      expect(reply.headers["content-type"]).toBe("text/html; charset=utf-8");
    });

    it("serves a session cookie obtained from a token link, and drops the token", async () => {
      const bootstrap = await call(
        port,
        tokenLink("/a/2026-11-24/bench-gpu-0123456789ab.html", CHAT_TOKEN),
      );
      expect(bootstrap.status).toBe(303);
      expect(bootstrap.headers.location).toBe("/a/2026-11-24/bench-gpu-0123456789ab.html");
      const cookie = String(bootstrap.headers["set-cookie"]).split(";")[0]!;

      const page = await call(port, "/a/2026-11-24/bench-gpu-0123456789ab.html", { headers: { cookie } });
      expect(page.status).toBe(200);
      expect(page.body).toEqual(PAGE);
    });

    it("serves an SVG with a policy that has no script source", async () => {
      const reply = await call(port, "/a/2026-11-24/diagram-4455667788cc.svg", {
        headers: { authorization: `Bearer ${CHAT_TOKEN}` },
      });
      expect(reply.status).toBe(200);
      expect(reply.headers["content-type"]).toBe("image/svg+xml; charset=utf-8");
      expect(String(reply.headers["content-security-policy"])).not.toContain("script");
    });

    it("serves Markdown escaped, so a script in the document is text", async () => {
      const reply = await call(port, "/a/2026-11-24/nota-5566778899dd.md", {
        headers: { authorization: `Bearer ${CHAT_TOKEN}` },
      });
      expect(reply.status).toBe(200);
      // Escaped as numeric entities by the wrapper: what matters is that no
      // tag survives, not which of the two spellings the escaper chose.
      expect(reply.body.toString("utf8")).toContain("&#60;script&#62;");
      expect(reply.body.toString("utf8")).not.toContain("<script");
    });

    it("lists the pages under its own prefix", async () => {
      const reply = await call(port, "/a/", { headers: { authorization: `Bearer ${CHAT_TOKEN}` } });

      expect(reply.status).toBe(200);
      expect(reply.body.toString("utf8")).toContain('href="/a/2026-11-24/bench-gpu-0123456789ab.html"');
      expect(reply.body.toString("utf8")).toContain("Benchmark map");
    });

    it("answers the index as JSON without a local path in it", async () => {
      const reply = await call(port, "/a/index.json", {
        headers: { authorization: `Bearer ${CHAT_TOKEN}` },
      });

      expect(reply.status).toBe(200);
      const parsed = JSON.parse(reply.body.toString("utf8")) as {
        schemaVersion: number;
        artifacts: { origin?: string }[];
      };
      expect(parsed.schemaVersion).toBe(1);
      expect(parsed.artifacts.length).toBeGreaterThanOrEqual(3);
      expect(parsed.artifacts[0]?.origin).toBe("workstation");
      expect(reply.body.toString("utf8")).not.toContain(root);
    });

    it("follows /a/latest/<name> to the newest version", async () => {
      const v2 = pushBody("2026-11-25/bench-gpu-6677889900aa.html", PAGE, { version: 2 });
      expect((await push(v2)).status).toBe(200);

      const reply = await call(port, "/a/latest/bench-gpu", {
        headers: { authorization: `Bearer ${CHAT_TOKEN}` },
      });

      expect(reply.status).toBe(303);
      expect(reply.headers.location).toBe("/a/2026-11-25/bench-gpu-6677889900aa.html");
    });

    it("refuses a path that tries to leave the hub folder", async () => {
      const bearer = { authorization: `Bearer ${CHAT_TOKEN}` };
      expect((await call(port, "/a/%2e%2e/outside.html", { headers: bearer })).status).toBe(404);
      expect((await call(port, "/a/nope.html", { headers: bearer })).status).toBe(404);
      expect((await call(port, "/a/2026-11-24/secret.txt", { headers: bearer })).status).toBe(404);
    });

    it("answers HEAD with headers and no body", async () => {
      const reply = await call(port, "/a/2026-11-24/bench-gpu-0123456789ab.html", {
        method: "HEAD",
        headers: { authorization: `Bearer ${CHAT_TOKEN}` },
      });
      expect(reply.status).toBe(200);
      expect(reply.body.length).toBe(0);
      expect(reply.headers["content-length"]).toBe(String(PAGE.length));
    });

    it("refuses a method that is not a read", async () => {
      const reply = await call(port, "/a/", {
        method: "DELETE",
        headers: { authorization: `Bearer ${CHAT_TOKEN}`, origin: `http://127.0.0.1:${port}` },
      });
      expect(reply.status).toBe(405);
      expect(reply.headers.allow).toBe("GET, HEAD");
    });
  });

  describe("a host that is not a hub", () => {
    it("answers 404 on both routes", async () => {
      const plain = await startWebServer(
        { chatRoot: root, chatId: "current", snapshot: () => ({ ok: true }) } as never,
        new EventBroker(),
        0,
        { host: "127.0.0.1", allowedHosts: [], authToken: CHAT_TOKEN },
      );
      try {
        const plainPort = Number(new URL(plain.origin).port);
        // With no hub there is no ingest route at all, so the POST is just
        // another /api/ call and the shared-token gate answers it first: the
        // push token is not a credential this host knows.
        const posted = await call(plainPort, "/api/published", {
          method: "POST",
          headers: { authorization: `Bearer ${PUSH_TOKEN}`, "content-type": "application/json" },
          body: "{}",
        });
        expect(posted.status).toBe(401);
        const honestPost = await call(plainPort, "/api/published", {
          method: "POST",
          headers: {
            authorization: `Bearer ${CHAT_TOKEN}`,
            "content-type": "application/json",
            origin: `http://127.0.0.1:${plainPort}`,
          },
          body: "{}",
        });
        expect(honestPost.status).toBe(404);
        const viewed = await call(plainPort, "/a/", { headers: { authorization: `Bearer ${CHAT_TOKEN}` } });
        expect(viewed.status).toBe(404);
      } finally {
        await plain.close();
      }
    });
  });
});

/**
 * The startup check on `--published-base-url`, kept as a function of its own
 * because the expression it replaced was wrong in a way no live test could
 * see: it compared the path against `//a`, so every correct value was refused
 * and the hub could not start at all. A check that refuses the intended input
 * needs its own cases, with the intended input among them.
 */
describe("the base URL a hub is willing to hand out", () => {
  it("takes the prefix on its own, on any host", () => {
    expect(isHubBaseUrl("http://127.0.0.1:4399/a")).toBe(true);
    expect(isHubBaseUrl("https://chat.example.org/a")).toBe(true);
  });

  it("takes it under a proxy path too", () => {
    expect(isHubBaseUrl("https://chat.example.org/lh/a")).toBe(true);
  });

  it("refuses an address that serves nothing", () => {
    expect(isHubBaseUrl("https://chat.example.org")).toBe(false);
    expect(isHubBaseUrl("https://chat.example.org/artifacts")).toBe(false);
    expect(isHubBaseUrl("https://chat.example.org/a3")).toBe(false);
    expect(isHubBaseUrl("/a")).toBe(false);
  });
});
