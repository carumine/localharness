/**
 * Remote mode tells the host whether someone is looking at the chat, so the
 * host's phone notifications go out when the editor is connected but away
 * (by design): watched only while the VS Code window has the
 * focus and the chat view is visible.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
// @ts-expect-error -- plain ESM test helper without type declarations
import { startFakeProvider } from "../../../test/fake-provider/server.mjs";
import { RemoteChatController } from "../src/remote/remoteChat.js";
import { parseRemoteUrl, type RemoteTarget } from "../src/remote/remoteUrl.js";
import { remoteChatWatched } from "../src/view/chatView.js";
import { FakeWebHost, until } from "./remoteFakeHost.js";

// The web server reads its bundled page script at startup; a source run has no
// bundle, so that one read is faked, as remoteIntegration.test.ts does.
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
const { WebSession } = await import("../../web/src/host/session.js");

type Posted = Record<string, unknown> & { type: string };

function controllerFor(target: RemoteTarget, active: boolean): { controller: RemoteChatController; posted: Posted[] } {
  const posted: Posted[] = [];
  const controller = new RemoteChatController(
    target,
    {
      post: (message) => posted.push(message as Posted),
      copyToClipboard: () => undefined,
      notifyWarning: () => undefined,
      confirmWarning: async () => false,
    },
    { backoffMs: () => 50, requestTimeoutMs: 1_000, active },
  );
  return { controller, posted };
}

describe("remoteChatWatched", () => {
  it("is watched only with the window focused and the chat visible", () => {
    expect(remoteChatWatched({ focused: true }, { visible: true })).toBe(true);
    expect(remoteChatWatched({ focused: false }, { visible: true })).toBe(false);
    expect(remoteChatWatched({ focused: true }, { visible: false })).toBe(false);
    expect(remoteChatWatched({ focused: false }, { visible: false })).toBe(false);
  });

  it("keeps the old behaviour when the editor reports nothing", () => {
    expect(remoteChatWatched(undefined, undefined)).toBe(true);
    expect(remoteChatWatched({}, {})).toBe(true);
  });
});

describe("presence against the fake host", () => {
  const hosts: FakeWebHost[] = [];
  const controllers: RemoteChatController[] = [];
  afterEach(async () => {
    for (const controller of controllers.splice(0)) controller.dispose();
    await Promise.all(hosts.splice(0).map((host) => host.close()));
  });

  it("carries the state in the stream URL and posts every change, once", async () => {
    const host = new FakeWebHost();
    await host.start();
    hosts.push(host);
    host.handlers.set("POST /api/presence", () => ({ status: 200, body: { known: true } }));
    const parsed = parseRemoteUrl(host.origin);
    if (!parsed?.ok) throw new Error("bad origin");
    const { controller, posted } = controllerFor(parsed.target, false);
    controllers.push(controller);
    controller.handleWebviewMessage({ type: "webview_ready" });
    await until(() => posted.some((m) => m.type === "chat_reset"), 3_000, "bootstrap");

    const stream = host.requests.filter((r) => r.method === "GET" && r.path === "/api/events").at(-1)!;
    const query = new URLSearchParams(stream.query);
    const client = query.get("client") ?? "";
    expect(client).toMatch(/^[0-9a-f]{24}$/u);
    expect(query.get("visible")).toBe("0");

    controller.setActive(true);
    await until(() => host.posts("/api/presence").length === 1, 3_000, "first presence report");
    expect(host.posts("/api/presence")[0]!.body).toEqual({ client, visible: true });
    expect(host.posts("/api/presence")[0]!.headers.origin).toBe(host.origin);

    controller.setActive(true); // no change, nothing sent
    controller.setActive(false);
    await until(() => host.posts("/api/presence").length === 2, 3_000, "second presence report");
    expect(host.posts("/api/presence")[1]!.body).toEqual({ client, visible: false });

    // A reconnect restates the current state in the stream URL.
    host.endStreams();
    await until(
      () => host.requests.filter((r) => r.method === "GET" && r.path === "/api/events").length >= 2,
      3_000,
      "reconnect",
    );
    const again = new URLSearchParams(host.requests.filter((r) => r.path === "/api/events").at(-1)!.query);
    expect(again.get("client")).toBe(client);
    expect(again.get("visible")).toBe("0");
  });

  it("an older host without the route changes nothing for the chat", async () => {
    const host = new FakeWebHost();
    await host.start();
    hosts.push(host);
    const parsed = parseRemoteUrl(host.origin);
    if (!parsed?.ok) throw new Error("bad origin");
    const { controller, posted } = controllerFor(parsed.target, true);
    controllers.push(controller);
    controller.handleWebviewMessage({ type: "webview_ready" });
    await until(() => posted.some((m) => m.type === "chat_reset"), 3_000, "bootstrap");
    controller.setActive(false);
    await until(() => host.posts("/api/presence").length === 1, 3_000, "presence report");
    expect(controller.connectionState).toBe("connected");
    expect(posted.filter((m) => m.type === "error")).toEqual([]);
  });
});

describe("presence against a real localharness-web", () => {
  let root: string;
  let provider: { apiBase: string; close(): Promise<void> };
  let session: InstanceType<typeof WebSession>;
  let server: Awaited<ReturnType<typeof startWebServer>>;
  let broker: InstanceType<typeof EventBroker>;
  let target: RemoteTarget;
  const controllers: RemoteChatController[] = [];

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "lh-remote-presence-"));
    provider = (await startFakeProvider({ model: "fake-model", turns: [] })) as typeof provider;
    const home = join(root, "home");
    const storage = join(root, "web-chat");
    await mkdir(join(home, ".localharness"), { recursive: true });
    await mkdir(storage, { recursive: true });
    const config = join(home, ".localharness", "config.yaml");
    await writeFile(
      config,
      ["defaultProfile: local", "profiles:", "  local:", "    model:", `      apiBase: ${provider.apiBase}`, "      model: fake-model", ""].join("\n"),
      "utf8",
    );
    broker = new EventBroker();
    session = await WebSession.create(
      {
        workspaceRoot: storage,
        mode: "chat",
        env: { ...process.env, HOME: home, USERPROFILE: home, LOCALHARNESS_CONFIG: config, LOCALHARNESS_PROFILE: "local" },
      },
      (message) => broker.publish(message),
    );
    server = await startWebServer(session, broker, 0);
    const parsed = parseRemoteUrl(server.origin);
    if (!parsed?.ok) throw new Error(`unexpected origin ${server.origin}`);
    target = parsed.target;
  });

  afterAll(async () => {
    for (const controller of controllers) controller.dispose();
    await server?.close();
    await session?.dispose();
    await provider?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it("counts the editor as away when it says so, and as watched again when it is back", async () => {
    const { controller, posted } = controllerFor(target, false);
    controllers.push(controller);
    controller.handleWebviewMessage({ type: "webview_ready" });
    await until(() => posted.some((m) => m.type === "chat_reset"), 5_000, "bootstrap");
    await until(() => broker.clientCount === 1, 3_000, "one stream");
    // Connected but unfocused: nobody is watching, the phone gets the notifications.
    expect(broker.activeClientCount).toBe(0);
    controller.setActive(true);
    await until(() => broker.activeClientCount === 1, 3_000, "watched");
    controller.setActive(false);
    await until(() => broker.activeClientCount === 0, 3_000, "away again");
    expect(broker.clientCount).toBe(1);
  });
});
