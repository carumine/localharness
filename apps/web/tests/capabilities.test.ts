import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CAPABILITY_REFRESH_MS, servedModelLabel, transcriptionHealthy, WebSession } from "../src/host/session.js";

const serverSource = readFileSync(new URL("../src/host/server.ts", import.meta.url), "utf8");
const sessionSource = readFileSync(new URL("../src/host/session.ts", import.meta.url), "utf8");

/**
 * Photos, vision and the microphone: three past defects, pinned.
 *
 * Every photo failed in the page because the CSP allowed `img-src data:` only
 * while the image was decoded through a `blob:` URL; and the local profile
 * learned whether its model could see only once, at startup, so a vision model
 * started later was never noticed.
 */
describe("attaching a photo", () => {
  it("lets the page decode a picked file through a blob: URL", () => {
    expect(serverSource).toContain('"img-src data: blob:"');
  });

  it("looks at the model again before refusing a photo", () => {
    expect(serverSource).toMatch(
      /body\.images\.length > 0 && !session\.acceptsImages\) \{\s*await session\.refreshCapabilities\(\);/,
    );
    expect(serverSource).toContain('code: "vision_unavailable"');
    expect(serverSource).toContain('url.pathname === "/api/probe"');
  });

  it("re-probes on a timer, which never keeps the process alive", () => {
    expect(sessionSource).toContain("this.refreshTimer.unref();");
    expect(sessionSource).toContain("if (this.refreshTimer !== undefined) clearInterval(this.refreshTimer);");
  });
});

/**
 * The idle probe asks only on behalf of someone. A host left running with no
 * page open — say a small always-on host whose default profile is a cloud
 * endpoint — used to ask
 * that endpoint what it serves every thirty seconds, around the clock.
 */
describe("the idle capability probe", () => {
  let endpoint: Server | undefined;
  let root: string | undefined;

  afterEach(async () => {
    vi.useRealTimers();
    await new Promise<void>((resolve) => (endpoint ? endpoint.close(() => resolve()) : resolve()));
    endpoint = undefined;
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    root = undefined;
  });

  async function sessionAgainstCountingEndpoint() {
    const hits = { models: 0 };
    endpoint = createServer((request, response) => {
      if (request.url?.endsWith("/models")) hits.models++;
      response.writeHead(request.url?.endsWith("/models") ? 200 : 404, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "test-model" }] }));
    });
    await new Promise<void>((resolve) => endpoint!.listen(0, "127.0.0.1", resolve));
    const port = (endpoint!.address() as AddressInfo).port;
    root = join(tmpdir(), `localharness-web-probe-${randomUUID()}`);
    const home = join(root, "home");
    const config = join(home, ".localharness", "config.yaml");
    await mkdir(join(home, ".localharness"), { recursive: true });
    await mkdir(join(root, "storage"), { recursive: true });
    await writeFile(
      config,
      [
        "defaultProfile: local",
        "profiles:",
        "  local:",
        "    model:",
        `      apiBase: http://127.0.0.1:${port}/v1`,
        "      model: test-model",
        "",
      ].join("\n"),
      "utf8",
    );
    const session = await WebSession.create(
      {
        workspaceRoot: join(root, "storage"),
        mode: "chat",
        env: { ...process.env, HOME: home, USERPROFILE: home, LOCALHARNESS_CONFIG: config, LOCALHARNESS_PROFILE: "local" },
      },
      () => undefined,
    );
    return { session, hits };
  }

  async function settle(): Promise<void> {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  it("skips a tick no page is watching, and probes for one that is", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { session, hits } = await sessionAgainstCountingEndpoint();
    let watched = false;
    try {
      session.start(() => watched);
      await settle();
      const afterStart = hits.models;
      expect(afterStart).toBeGreaterThan(0);

      vi.advanceTimersByTime(CAPABILITY_REFRESH_MS * 3);
      await settle();
      expect(hits.models).toBe(afterStart);

      watched = true;
      vi.advanceTimersByTime(CAPABILITY_REFRESH_MS);
      await settle();
      expect(hits.models).toBeGreaterThan(afterStart);
    } finally {
      await session.dispose();
    }
  });

  it("shares one probe between callers that ask at once", async () => {
    const { session, hits } = await sessionAgainstCountingEndpoint();
    try {
      await Promise.all([session.refreshCapabilities(), session.refreshCapabilities(), session.refreshCapabilities()]);
      expect(hits.models).toBe(1);
      // Fresh: a page attaching right now does not ask again.
      await session.refreshIfStale();
      expect(hits.models).toBe(1);
    } finally {
      await session.dispose();
    }
  });
});

describe("the model an endpoint says it serves", () => {
  it("is the one id a llama-server reports", () => {
    expect(servedModelLabel(["C:/models/gemma-4-26B-A4B-it-UD-Q4_K_M.gguf"], "gemma-4-26B-A4B-it-UD-Q4_K_M"))
      .toBe("gemma-4-26B-A4B-it-UD-Q4_K_M");
  });

  it("is nothing for a catalogue of many, or for no id at all", () => {
    expect(servedModelLabel(["a", "b"], "a")).toBeUndefined();
    expect(servedModelLabel([], "no model id")).toBeUndefined();
  });
});

describe("the transcription service's health", () => {
  let server: Server | undefined;
  afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
  });

  async function serve(status: number): Promise<string> {
    server = createServer((request, response) => {
      response.statusCode = request.url === "/health" ? status : 404;
      response.end("{}");
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  }

  it("is up when /health answers 200", async () => {
    expect(await transcriptionHealthy(await serve(200))).toBe(true);
  });

  it("is down while the model loads, and when nothing listens", async () => {
    expect(await transcriptionHealthy(await serve(503))).toBe(false);
    expect(await transcriptionHealthy("http://127.0.0.1:1", 500)).toBe(false);
  });

  it("tolerates a trailing slash in the configured address", async () => {
    expect(await transcriptionHealthy(`${await serve(200)}/`)).toBe(true);
  });
});
