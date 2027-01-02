/**
 * Remote mode against a real `localharness-web`, end to end on loopback.
 *
 * The real WebSession and the real HTTP adapter of apps/web, on an ephemeral
 * port, talking to the scripted OpenAI-compatible server of
 * test/fake-provider: no GPU, no model, no fixed port. Two controllers stand
 * for two devices on the same host — the editor of one laptop and another
 * screen — and a bare client stands for a browser tab.
 */
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
// @ts-expect-error -- plain ESM test helper without type declarations
import { startFakeProvider } from "../../../test/fake-provider/server.mjs";
// @ts-expect-error -- plain ESM test helper without type declarations
import { callTool, neverEnds, say } from "../../../test/fake-provider/scripts.mjs";
import { RemoteChatController } from "../src/remote/remoteChat.js";
import { RemoteHostClient } from "../src/remote/remoteClient.js";
import { parseRemoteUrl, type RemoteTarget } from "../src/remote/remoteUrl.js";
import { until } from "./remoteFakeHost.js";

// The web server reads its bundled page script at startup; a source run has no
// bundle, so that one read is faked, exactly as apps/web/tests/serverHttp does.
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

interface FakeProvider {
  apiBase: string;
  chatRequests(): unknown[];
  close(): Promise<void>;
}

describe("remote mode against a real localharness-web", () => {
  let root: string;
  let provider: FakeProvider;
  let session: InstanceType<typeof WebSession>;
  let server: Awaited<ReturnType<typeof startWebServer>>;
  let target: RemoteTarget;
  const devices: Array<{ controller: RemoteChatController; posted: Posted[] }> = [];

  function device(): { controller: RemoteChatController; posted: Posted[]; of(type: string): Posted[] } {
    const posted: Posted[] = [];
    const controller = new RemoteChatController(target, {
      post: (message) => posted.push(message as Posted),
      copyToClipboard: () => undefined,
      notifyWarning: () => undefined,
      confirmWarning: async () => false,
    });
    devices.push({ controller, posted });
    return { controller, posted, of: (type) => posted.filter((message) => message.type === type) };
  }

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "lh-remote-integration-"));
    provider = (await startFakeProvider({
      model: "fake-model",
      turns: [
        say("Hi from the remote host"),
        callTool("run_command", { command: "touch should-not-exist.txt" }, { id: "call_remote_1" }),
        say("Understood, not run."),
        neverEnds(),
        say("queued after stop"),
      ],
    })) as FakeProvider;
    const home = join(root, "home");
    const storage = join(root, "web-chat");
    await mkdir(join(home, ".localharness"), { recursive: true });
    await mkdir(storage, { recursive: true });
    const config = join(home, ".localharness", "config.yaml");
    await writeFile(
      config,
      [
        "defaultProfile: local",
        "profiles:",
        "  local:",
        "    model:",
        `      apiBase: ${provider.apiBase}`,
        "      model: fake-model",
        "    tools:",
        "      fileWritesPolicy: ask",
        "      terminalPolicy: ask",
        "",
      ].join("\n"),
      "utf8",
    );
    const broker = new EventBroker();
    session = await WebSession.create(
      {
        workspaceRoot: storage,
        mode: "chat",
        env: { ...process.env, HOME: home, USERPROFILE: home, LOCALHARNESS_CONFIG: config, LOCALHARNESS_PROFILE: "local" },
      },
      (message) => broker.publish(message),
    );
    server = await startWebServer(session, broker, 0);
    session.start(() => broker.clientCount > 0);
    const parsed = parseRemoteUrl(server.origin);
    if (!parsed?.ok) throw new Error(`unexpected origin ${server.origin}`);
    target = parsed.target;
  });

  afterAll(async () => {
    for (const { controller } of devices) controller.dispose();
    await server?.close();
    await session?.dispose();
    await provider?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it("shares one conversation between devices, queues a concurrent message and relays approvals", async () => {
    const laptop = device();
    const other = device();
    laptop.controller.handleWebviewMessage({ type: "webview_ready" });
    other.controller.handleWebviewMessage({ type: "webview_ready" });
    await until(() => laptop.of("chat_reset").length > 0 && other.of("chat_reset").length > 0, 5_000, "both bootstraps");
    expect(laptop.of("status")[0]).toMatchObject({ ok: true, text: `remote: ${target.label}` });

    // 1. A message from the laptop is answered, and the other device sees it all.
    laptop.controller.handleWebviewMessage({ type: "user_message", text: "hello" });
    const answered = (posted: Posted[]) =>
      posted.some(
        (message) =>
          message.type === "event" &&
          (message.event as { type?: string; text?: string }).type === "assistant_text" &&
          String((message.event as { text?: string }).text).includes("Hi from the remote host"),
      );
    await until(() => answered(laptop.posted) && answered(other.posted), 10_000, "answer on both devices");
    await until(() => laptop.of("turn_done").length > 0 && other.of("turn_done").length > 0, 10_000, "turn_done");
    const userEvents = other.posted.filter(
      (message) => message.type === "event" && (message.event as { type?: string }).type === "user_message",
    );
    expect(userEvents.length).toBe(1);
    expect(other.of("delta").map((message) => message.text).join("")).toContain("Hi from the remote host");

    // 2. The model asks to run a command: both devices get the card, the other
    //    device denies, the laptop sees the resolution. Nothing runs.
    other.controller.handleWebviewMessage({ type: "user_message", text: "run something" });
    await until(
      () => laptop.of("approval_requested").length > 0 && other.of("approval_requested").length > 0,
      10_000,
      "approval card on both",
    );
    const card = other.of("approval_requested")[0]!;
    expect(card).toMatchObject({ tool: "run_command" });
    expect(String(card.detail)).toContain("touch should-not-exist.txt");
    other.controller.handleWebviewMessage({ type: "approval_decision", approvalId: card.approvalId, decision: "deny" });
    await until(
      () => laptop.of("approval_resolved").some((message) => message.decision === "deny"),
      10_000,
      "denial seen by the laptop",
    );
    await until(() => laptop.of("turn_done").length >= 2, 10_000, "second turn done");
    await expect(stat(join(root, "web-chat", "should-not-exist.txt"))).rejects.toThrow();

    // 3. A turn that never ends: a browser tab and the other device are both
    //    admitted to the host queue, and Stop lets that queue start afterwards.
    laptop.controller.handleWebviewMessage({ type: "user_message", text: "keep going" });
    await until(() => session.snapshot().busy, 10_000, "turn running");
    const browser = new RemoteHostClient({ target, onMessage: () => undefined, onConnection: () => undefined });
    try {
      const queued = await browser.post("/api/messages", { text: "me too" });
      expect(queued.status).toBe(202);
      expect(queued.body).toMatchObject({ accepted: true, queued: true });
    } finally {
      browser.dispose();
    }
    // The other device sends during the same turn; the counter belongs to the
    // host and includes the browser's message too.
    other.controller.handleWebviewMessage({ type: "user_message", text: "after that" });
    await until(() => session.queuedMessageCount === 2, 5_000, "two messages in the host queue");
    await until(() => other.of("queue_state").some((message) => message.count === 2), 5_000, "host counter on the other device");
    other.controller.handleWebviewMessage({ type: "cancel_turn" });
    await until(() => provider.chatRequests().length === 5 && !session.snapshot().busy, 10_000, "queued turn after Stop");
    await until(() => laptop.of("turn_done").length >= 4, 10_000, "the queued turn seen by the laptop");
    expect(provider.chatRequests().length).toBe(5);
    const transcript = session.snapshot().events as Array<{ type: string; text?: string }>;
    expect(transcript.filter((event) => event.type === "user_message").map((event) => event.text)).toEqual([
      "hello",
      "run something",
      "keep going",
      "me too",
      "after that",
    ]);
    for (const text of ["me too", "after that"]) {
      for (const posted of [laptop.posted, other.posted]) {
        expect(posted.filter((message) =>
          message.type === "event" &&
          (message.event as { type?: string; text?: string }).type === "user_message" &&
          (message.event as { text?: string }).text === text
        )).toHaveLength(1);
      }
    }
  }, 30_000);
});
