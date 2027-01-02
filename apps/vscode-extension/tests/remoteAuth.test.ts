/**
 * Remote mode against the real HTTP adapter of localharness-web started with a
 * shared token (`--auth-token-file`): the session behind it is a stub, the
 * admission is the real one.
 */
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { resolveRemoteAuthToken } from "../src/remote/remoteAuth.js";
import { RemoteHostClient, type RemoteConnection } from "../src/remote/remoteClient.js";
import { parseRemoteUrl, type RemoteTarget } from "../src/remote/remoteUrl.js";
import { until } from "./remoteFakeHost.js";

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

const { EventBroker, startWebServer } = await import("../../web/src/host/server.js");

const TOKEN = "remote-shared-token-for-tests-0123456789";

describe("remote client and a host that requires a token", () => {
  let handle: Awaited<ReturnType<typeof startWebServer>>;
  let target: RemoteTarget;
  const clients: RemoteHostClient[] = [];
  let stops = 0;

  beforeAll(async () => {
    const session = {
      chatRoot: "/nonexistent",
      chatId: "current",
      acceptsImages: false,
      snapshot: () => ({ profile: "local", events: [], busy: false }),
      refreshIfStale: async () => undefined,
      diagnostics: async () => ({}),
      downloadableArtifact: async () => undefined,
      decide: () => false,
      cancel: () => {
        stops += 1;
      },
      refreshCapabilities: async () => undefined,
    };
    handle = await startWebServer(session as never, new EventBroker(), 0, {
      host: "127.0.0.1",
      allowedHosts: [],
      authToken: TOKEN,
    });
    const parsed = parseRemoteUrl(handle.origin);
    if (!parsed?.ok) throw new Error("bad origin");
    target = parsed.target;
  });

  afterAll(async () => {
    for (const client of clients) client.dispose();
    await handle.close();
  });

  function client(authToken?: string | (() => Promise<string | undefined>)) {
    const messages: unknown[] = [];
    const states: RemoteConnection[] = [];
    const created = new RemoteHostClient({
      target,
      ...(authToken ? { authToken } : {}),
      onMessage: (message) => messages.push(message),
      onConnection: (state) => states.push(state),
      backoffMs: () => 100,
    });
    clients.push(created);
    return { client: created, messages, states };
  }

  it("without a token: no stream, and the reason says to set one", async () => {
    const { client: anonymous, messages, states } = client();
    anonymous.start();
    await until(() => states.some((state) => state.state === "reconnecting"), 3_000, "refusal");
    expect(states.find((state) => state.state === "reconnecting")).toMatchObject({
      reason: expect.stringMatching(/requires a token: set it with LocalHarness: Set Remote Host Token/u),
    });
    expect(messages).toEqual([]);
    const reply = await anonymous.post("/api/stop", {});
    expect(reply.status).toBe(401);
    expect(stops).toBe(0);
  });

  it("with a wrong token: refused, and the token is never echoed", async () => {
    const { client: wrong, states } = client("wrong-token-wrong-token-wrong-token");
    wrong.start();
    await until(() => states.some((state) => state.state === "reconnecting"), 3_000, "refusal");
    const text = JSON.stringify(states);
    expect(text).toMatch(/refused the token/u);
    expect(text).not.toContain("wrong-token-wrong-token");
  });

  it("with the token: stream, bootstrap and actions", async () => {
    const { client: authorized, messages, states } = client(TOKEN);
    authorized.start();
    await until(() => messages.length > 0, 3_000, "bootstrap");
    expect(messages[0]).toMatchObject({ type: "bootstrap", state: { profile: "local" } });
    expect(states.map((state) => state.state)).toContain("connected");
    const reply = await authorized.post("/api/stop", {});
    expect(reply.status).toBe(202);
    expect(stops).toBe(1);
    expect(JSON.stringify(states)).not.toContain(TOKEN);
  });

  it("with remote.authTokenFile: reads the private file and connects to the real host", async () => {
    const root = await mkdtemp(join(tmpdir(), "lh-remote-real-token-"));
    const path = join(root, "web-token");
    await writeFile(path, `${TOKEN}\n`, { mode: 0o600 });
    await chmod(path, 0o600);
    const { client: authorized, messages, states } = client(() =>
      resolveRemoteAuthToken(target, { url: target.origin, authTokenFile: path }, undefined),
    );
    try {
      authorized.start();
      await until(() => messages.length > 0, 3_000, "file-token bootstrap");
      expect(states.map((state) => state.state)).toContain("connected");
      expect((await authorized.post("/api/stop", {})).status).toBe(202);
      expect(JSON.stringify({ messages, states })).not.toContain(TOKEN);
    } finally {
      authorized.dispose();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
