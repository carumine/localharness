import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { parseWebOptions } from "../src/options.js";

// The server reads its bundled page script at startup; a source run has no
// bundle, so only that one read is faked (as in serverHttp.test.ts).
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
const { bearerToken, readAuthToken, tokenMatches, AuthTokenError } = await import("../src/host/authToken.js");

const TOKEN = "s3cret-shared-token-for-tests-0123456789";

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function call(
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const outgoing = request(
      { host: "127.0.0.1", port, path, method: options.method ?? "GET", headers: { host: `127.0.0.1:${port}`, ...options.headers } },
      (incoming) => {
        const chunks: Buffer[] = [];
        incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
        incoming.on("end", () =>
          resolve({ status: incoming.statusCode ?? 0, headers: incoming.headers, body: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    outgoing.on("error", reject);
    if (options.body !== undefined) outgoing.write(options.body);
    outgoing.end();
  });
}

const session = {
  chatRoot: tmpdir(),
  chatId: "current",
  acceptsImages: false,
  snapshot: () => ({ ok: true }),
  diagnostics: async () => ({}),
  downloadableArtifact: async () => undefined,
  decide: () => false,
  cancel: () => undefined,
  refreshCapabilities: async () => {},
};

describe("--auth-token-file", () => {
  let root: string;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "lh-web-token-"));
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("is an option with a path, absent by default", () => {
    expect(parseWebOptions([]).authTokenFile).toBeUndefined();
    expect(parseWebOptions(["--auth-token-file", "/run/token"]).authTokenFile).toBe("/run/token");
    expect(() => parseWebOptions(["--auth-token-file"])).toThrow(/requires a value/u);
  });

  it("reads a private token file and refuses an open, short or missing one without echoing it", async () => {
    const good = join(root, "good");
    await writeFile(good, `${TOKEN}\n`);
    await chmod(good, 0o600);
    expect(await readAuthToken(good)).toBe(TOKEN);

    const short = join(root, "short");
    await writeFile(short, "tooshort");
    await chmod(short, 0o600);
    await expect(readAuthToken(short)).rejects.toThrow(AuthTokenError);

    await expect(readAuthToken(join(root, "missing"))).rejects.toThrow(/cannot be read/u);
    if (process.platform !== "win32") {
      const open = join(root, "open");
      await writeFile(open, TOKEN);
      await chmod(open, 0o644);
      const failure = await readAuthToken(open).catch((error: Error) => error);
      expect(String(failure)).toMatch(/chmod 600/u);
      expect(String(failure)).not.toContain(TOKEN);
    }
  });

  it("compares in constant time and reads only a Bearer header", () => {
    expect(tokenMatches(TOKEN, TOKEN)).toBe(true);
    expect(tokenMatches(`${TOKEN}x`, TOKEN)).toBe(false);
    expect(tokenMatches("", TOKEN)).toBe(false);
    expect(tokenMatches(undefined, TOKEN)).toBe(false);
    expect(bearerToken(`Bearer ${TOKEN}`)).toBe(TOKEN);
    expect(bearerToken(`Basic ${TOKEN}`)).toBeUndefined();
    expect(bearerToken(undefined)).toBeUndefined();
  });
});

describe("web server with a shared token", () => {
  let handle: Awaited<ReturnType<typeof startWebServer>>;
  let port: number;

  beforeAll(async () => {
    handle = await startWebServer(session as never, new EventBroker(), 0, {
      host: "127.0.0.1",
      allowedHosts: [],
      authToken: TOKEN,
    });
    port = Number(new URL(handle.origin).port);
  });
  afterAll(async () => {
    await handle.close();
  });

  it("answers 401 without details to every route when no token is shown", async () => {
    for (const path of ["/", "/client.js", "/styles.css", "/api/state", "/api/events"]) {
      const reply = await call(port, path);
      expect(reply.status, path).toBe(401);
      expect(reply.body, path).toBe("Unauthorized");
      expect(reply.headers["set-cookie"], path).toBeUndefined();
    }
    const post = await call(port, "/api/stop", {
      method: "POST",
      headers: { origin: `http://127.0.0.1:${port}`, "content-type": "application/json" },
      body: "{}",
    });
    expect(post.status).toBe(401);
  });

  it("refuses a wrong token, as a header or in the URL", async () => {
    expect((await call(port, "/api/state", { headers: { authorization: "Bearer wrong-token-value-0000000000" } })).status).toBe(401);
    const wrong = await call(port, "/?token=wrong-token-value-0000000000");
    expect(wrong.status).toBe(401);
    expect(wrong.headers["set-cookie"]).toBeUndefined();
  });

  it("admits the Bearer token on the page, the API and an action", async () => {
    const authorization = `Bearer ${TOKEN}`;
    const page = await call(port, "/", { headers: { authorization } });
    expect(page.status).toBe(200);
    expect(String(page.headers["set-cookie"])).toMatch(/HttpOnly; SameSite=Strict/u);
    expect((await call(port, "/api/state", { headers: { authorization } })).status).toBe(200);
    const stop = await call(port, "/api/stop", {
      method: "POST",
      headers: { authorization, origin: `http://127.0.0.1:${port}`, "content-type": "application/json" },
      body: "{}",
    });
    expect(stop.status).toBe(202);
    // The token never replaces the Origin check on a mutation.
    const crossSite = await call(port, "/api/stop", {
      method: "POST",
      headers: { authorization, origin: "http://evil.example", "content-type": "application/json" },
      body: "{}",
    });
    expect(crossSite.status).toBe(403);
  });

  it("trades ?token= for the session cookie once and redirects the token out of the URL", async () => {
    const entry = await call(port, `/?token=${encodeURIComponent(TOKEN)}`);
    expect(entry.status).toBe(303);
    expect(entry.headers.location).toBe("/");
    expect(entry.body).not.toContain(TOKEN);
    const cookie = String(entry.headers["set-cookie"]).split(";")[0]!;
    expect(cookie).toMatch(/^localharness_web_session=/u);
    expect(cookie).not.toContain(TOKEN);
    expect((await call(port, "/", { headers: { cookie } })).status).toBe(200);
    expect((await call(port, "/client.js", { headers: { cookie } })).status).toBe(200);
    expect((await call(port, "/api/state", { headers: { cookie } })).status).toBe(200);
  });
});

describe("web server with a shared token: what a phone app needs", () => {
  let handle: Awaited<ReturnType<typeof startWebServer>>;
  let port: number;

  beforeAll(async () => {
    handle = await startWebServer(session as never, new EventBroker(), 0, {
      host: "127.0.0.1",
      allowedHosts: [],
      authToken: TOKEN,
    });
    port = Number(new URL(handle.origin).port);
  });
  afterAll(async () => {
    await handle.close();
  });

  it("serves the manifest, the service worker and the icons without the token, and nothing else", async () => {
    const manifest = await call(port, "/manifest.webmanifest");
    expect(manifest.status).toBe(200);
    expect(manifest.headers["content-type"]).toMatch(/^application\/manifest\+json/u);
    expect(JSON.parse(manifest.body)).toMatchObject({ start_url: "/", display: "standalone" });
    const worker = await call(port, "/sw.js");
    expect(worker.status).toBe(200);
    expect(worker.headers["content-type"]).toMatch(/^text\/javascript/u);
    expect(worker.body).toContain('addEventListener("push"');
    expect(worker.body).not.toContain('addEventListener("fetch"');
    for (const icon of ["/icon-192.png", "/icon-512.png", "/apple-touch-icon.png"]) {
      const reply = await call(port, icon);
      expect(reply.status, icon).toBe(200);
      expect(reply.headers["content-type"], icon).toBe("image/png");
      expect(reply.headers["set-cookie"], icon).toBeUndefined();
    }
    expect((await call(port, "/api/push")).status).toBe(401);
  });

  it("shows a browser that navigates without the token a form, still with 401 and no cookie", async () => {
    const page = await call(port, "/", { headers: { accept: "text/html,application/xhtml+xml" } });
    expect(page.status).toBe(401);
    expect(page.headers["set-cookie"]).toBeUndefined();
    expect(page.body).toContain('<form method="get" action="/">');
    expect(page.body).toContain('name="token"');
    expect(page.body).not.toContain(TOKEN);
    expect(String(page.headers["content-security-policy"])).toMatch(/form-action 'self'/u);
    expect(String(page.headers["content-security-policy"])).not.toMatch(/script-src/u);
    // What the form submits is the existing `/?token=` exchange.
    expect((await call(port, `/?token=${encodeURIComponent(TOKEN)}`, { headers: { accept: "text/html" } })).status).toBe(303);
  });

  it("gives the form again after a wrong token, not a dead end", async () => {
    const page = await call(port, "/?token=wrong-token-value-0000000000", { headers: { accept: "text/html" } });
    expect(page.status).toBe(401);
    expect(page.headers["set-cookie"]).toBeUndefined();
    expect(page.body).toContain('name="token"');
  });
});

describe("web server without a token", () => {
  it("behaves as before: the page hands out the cookie to anyone", async () => {
    const handle = await startWebServer(session as never, new EventBroker(), 0);
    try {
      const port = Number(new URL(handle.origin).port);
      const page = await call(port, "/");
      expect(page.status).toBe(200);
      expect(page.headers["set-cookie"]).toBeDefined();
      expect((await call(port, "/api/state")).status).toBe(401);
      // A Bearer header means nothing when no token was configured.
      expect((await call(port, "/api/state", { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(401);
      expect((await call(port, "/?token=anything")).status).toBe(200);
    } finally {
      await handle.close();
    }
  });
});
