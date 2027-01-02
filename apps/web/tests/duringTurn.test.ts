import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error -- plain ESM test helper without type declarations
import { startFakeProvider } from "../../../test/fake-provider/server.mjs";
// @ts-expect-error -- plain ESM test helper without type declarations
import { neverEnds, say } from "../../../test/fake-provider/scripts.mjs";
import { WebSession } from "../src/host/session.js";

interface FakeProvider {
  apiBase: string;
  close(): Promise<void>;
  chatRequests(): Array<{ body?: any }>;
}

interface Fixture {
  root: string;
  session: WebSession;
  provider: FakeProvider;
  published: Array<Record<string, any>>;
  onChatRequest(fn: (request: { body?: any }) => void): void;
}

const fixtures: Fixture[] = [];
const roots: string[] = [];

async function until(predicate: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function fixture(turns: any[]): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "lh-web-during-turn-"));
  roots.push(root);
  const home = join(root, "home");
  const storage = join(root, "storage");
  await mkdir(join(home, ".localharness"), { recursive: true });
  await mkdir(storage, { recursive: true });
  let hook: ((request: { body?: any }) => void) | undefined;
  const provider = (await startFakeProvider({
    model: "fake-model",
    turns,
    onRequest: (request: { path: string; body?: any }) => {
      if (request.path === "/v1/chat/completions") hook?.(request);
    },
  })) as FakeProvider;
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
      "",
    ].join("\n"),
    "utf8",
  );
  const published: Array<Record<string, any>> = [];
  const session = await WebSession.create(
    {
      workspaceRoot: storage,
      mode: "chat",
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        LOCALHARNESS_CONFIG: config,
        LOCALHARNESS_PROFILE: "local",
        LOCALHARNESS_API_BASE: provider.apiBase,
      },
    },
    (message) => published.push(message as Record<string, any>),
  );
  const current: Fixture = {
    root,
    session,
    provider,
    published,
    onChatRequest(fn) {
      hook = fn;
    },
  };
  fixtures.push(current);
  return current;
}

function lastUserText(request: { body?: any }): string {
  const messages = request.body?.messages ?? [];
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index]?.role === "user") {
      const content = messages[index].content;
      return typeof content === "string" ? content : JSON.stringify(content);
    }
  }
  return "";
}

afterEach(async () => {
  for (const current of fixtures.splice(0).reverse()) {
    await current.session.dispose();
    await current.provider.close();
  }
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("web host messages during a turn", () => {
  it("delivers one message in the next generation of the same turn", async () => {
    const current = await fixture([say("first"), say("second")]);
    current.onChatRequest(() => {
      if (current.provider.chatRequests().length === 1) {
        expect(current.session.submit("follow up")).toBe("queued");
      }
    });
    expect(current.session.submit("start")).toBe("started");
    await until(
      () => current.provider.chatRequests().length === 2 && !current.session.busy,
      "the queued generation",
    );
    expect(current.provider.chatRequests()).toHaveLength(2);
    expect(lastUserText(current.provider.chatRequests()[1]!)).toContain("follow up");
    expect(current.published.filter((message) => message.type === "turn_done")).toHaveLength(1);
  });

  it("delivers two messages in their original order", async () => {
    const current = await fixture([say("first"), say("second")]);
    current.onChatRequest(() => {
      if (current.provider.chatRequests().length === 1) {
        expect(current.session.submit("one")).toBe("queued");
        expect(current.session.submit("two")).toBe("queued");
      }
    });
    current.session.submit("start");
    await until(() => current.provider.chatRequests().length === 2 && !current.session.busy, "two queued messages");
    const users = (current.provider.chatRequests()[1]!.body?.messages ?? [])
      .filter((message: any) => message.role === "user")
      .map((message: any) => message.content);
    expect(users.slice(-2)).toEqual(["one", "two"]);
  });

  it("treats a queued command as a barrier", async () => {
    const current = await fixture([say("first"), say("second"), say("third")]);
    current.onChatRequest(() => {
      if (current.provider.chatRequests().length === 1) {
        expect(current.session.submit("before")).toBe("queued");
        expect(current.session.submit("/status")).toBe("queued");
        expect(current.session.submit("after")).toBe("queued");
      }
    });
    current.session.submit("start");
    await until(
      () => current.provider.chatRequests().length === 3 && !current.session.busy,
      "the command barrier",
    );
    const requests = current.provider.chatRequests();
    expect(lastUserText(requests[1]!)).toContain("before");
    expect(lastUserText(requests[1]!)).not.toContain("after");
    expect(lastUserText(requests[2]!)).toContain("after");
    expect(current.published.some((message) => message.type === "command_output" && message.title === "Status")).toBe(true);
    expect(current.published.filter((message) => message.type === "turn_done")).toHaveLength(2);
  });

  it("keeps later messages behind a command that is still finishing", async () => {
    const current = await fixture([say("after command")]);
    expect(current.session.submit("/status")).toBe("started");
    expect(current.session.submit("after command")).toBe("queued");
    await until(
      () => current.provider.chatRequests().length === 1 && !current.session.busy,
      "the message after a command",
    );
    expect(lastUserText(current.provider.chatRequests()[0]!)).toContain("after command");
  });

  it("keeps a message when the sending client has no further interaction", async () => {
    const current = await fixture([say("first"), say("second")]);
    current.onChatRequest(() => {
      if (current.provider.chatRequests().length === 1) {
        // No listener or subsequent request is needed after this admission.
        expect(current.session.submit("from a disconnected phone")).toBe("queued");
      }
    });
    current.session.submit("start");
    await until(() => current.provider.chatRequests().length === 2 && !current.session.busy, "disconnected sender message");
    expect(lastUserText(current.provider.chatRequests()[1]!)).toContain("from a disconnected phone");
  });

  it("holds queued messages after an interrupted empty-answer turn", async () => {
    const current = await fixture([say(""), say(""), say(""), say(""), say("must not run")]);
    current.onChatRequest(() => {
      if (current.provider.chatRequests().length === 4) {
        expect(current.session.submit("queued after empty")).toBe("queued");
      }
    });
    current.session.submit("start");
    await until(
      () => current.provider.chatRequests().length >= 4 && !current.session.busy,
      "the interrupted turn",
    );
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(current.provider.chatRequests()).toHaveLength(4);
    expect(current.session.queuedMessageCount).toBe(1);
    expect(current.published.filter((message) => message.type === "turn_done")).toHaveLength(1);
  });

  it("starts a queued message after Stop", async () => {
    const current = await fixture([neverEnds(), say("after stop")]);
    current.onChatRequest(() => {
      if (current.provider.chatRequests().length === 1) {
        expect(current.session.submit("queued before stop")).toBe("queued");
      }
    });
    current.session.submit("start");
    await until(() => current.provider.chatRequests().length === 1 && current.session.busy, "the hanging turn");
    current.session.cancel();
    await until(
      () => current.provider.chatRequests().length === 2 && !current.session.busy,
      "the post-stop message",
    );
    expect(lastUserText(current.provider.chatRequests()[1]!)).toContain("queued before stop");
    expect(current.published.filter((message) => message.type === "turn_done")).toHaveLength(2);
  });

  it("publishes the queue count in snapshots and queue_state events", async () => {
    const current = await fixture([{ ...say("first"), chunkDelayMs: 100 }, say("second")]);
    current.onChatRequest(() => {
      if (current.provider.chatRequests().length === 1) current.session.submit("queued");
    });
    current.session.submit("start");
    await until(() => current.session.queuedMessageCount === 1, "the queued snapshot");
    expect(current.session.snapshot()).toMatchObject({ queued: 1, queuesMessages: true });
    expect(current.published.some((message) => message.type === "queue_state" && message.count === 1)).toBe(true);
    await until(() => current.provider.chatRequests().length === 2 && !current.session.busy, "queue drain");
    expect(current.session.snapshot().queued).toBe(0);
    // Each change once: the checkpoints of an idle queue stay silent.
    expect(current.published.filter((message) => message.type === "queue_state").map((message) => message.count)).toEqual([1, 0]);
  });

  it("refuses an unsupported image instead of queueing it", async () => {
    const current = await fixture([neverEnds()]);
    current.onChatRequest(() => {
      if (current.provider.chatRequests().length === 1) {
        expect(current.session.submit("photo", ["data:image/png;base64,QUJDRA=="])).toBe(false);
        expect(current.session.queuedMessageCount).toBe(0);
      }
    });
    current.session.submit("start");
    await until(() => current.provider.chatRequests().length === 1 && current.session.busy, "the hanging turn");
    current.session.cancel();
    await until(() => !current.session.busy, "stopped turn");
    expect(current.provider.chatRequests()).toHaveLength(1);
    expect(current.published.some((message) => message.type === "notice" && message.level === "error")).toBe(true);
  });

  it("caps the queue at twenty and empties it on dispose", async () => {
    const current = await fixture([neverEnds()]);
    current.onChatRequest(() => {
      if (current.provider.chatRequests().length === 1) {
        for (let index = 0; index < 25; index++) {
          const admission = current.session.submit(`message ${index}`);
          expect(admission).toBe(index < 20 ? "queued" : false);
        }
      }
    });
    current.session.submit("start");
    await until(() => current.session.queuedMessageCount === 20, "the full queue");
    expect(current.session.snapshot().queued).toBe(20);
    await current.session.dispose();
    expect(current.session.snapshot().queued).toBe(0);
  });

  it("keeps messages behind /new queued into the new chat", async () => {
    const current = await fixture([say("first"), say("after")]);
    const oldChat = current.session.snapshot().chatId;
    current.onChatRequest(() => {
      if (current.provider.chatRequests().length === 1) {
        expect(current.session.submit("/new")).toBe("queued");
        expect(current.session.submit("after")).toBe("queued");
      }
    });
    current.session.submit("start");
    await until(
      () => current.provider.chatRequests().length === 2 && !current.session.busy,
      "the new chat message",
    );
    expect(current.session.snapshot().chatId).not.toBe(oldChat);
    expect(lastUserText(current.provider.chatRequests()[1]!)).toContain("after");
    expect(current.session.snapshot().queued).toBe(0);
  });
});
