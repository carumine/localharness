import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WebSession as WebSessionType } from "../src/host/session.js";

// The source test run has no bundled page script. Keep the real HTTP server,
// but answer that one build-artifact read as the other HTTP tests do.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    readFile: ((path: unknown, ...rest: unknown[]) =>
      String(path).endsWith("client.js")
        ? Promise.resolve("/* client */")
        : actual.readFile(path, ...rest)) as typeof actual.readFile,
  };
});

const { EventBroker, startWebServer } = await import("../src/host/server.js");
const { WebSession } = await import("../src/host/session.js");

const TOKEN = "t".repeat(40);

interface HostEvent {
  type?: string;
  text?: string;
}

function parseEvents(text: string): HostEvent[] {
  const events: HostEvent[] = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (data) events.push(JSON.parse(data) as HostEvent);
  }
  return events;
}

/** Read the first events of a real SSE response, then close that response. */
function readEvents(port: number, clientId: string): Promise<HostEvent[]> {
  return new Promise((resolve, reject) => {
    let text = "";
    let done = false;
    let quietTimer: NodeJS.Timeout | undefined;
    let timeout: NodeJS.Timeout | undefined;
    const stream = request(
      {
        host: "127.0.0.1",
        port,
        path: `/api/events?client=${clientId}&visible=1`,
        headers: {
          host: `127.0.0.1:${port}`,
          authorization: `Bearer ${TOKEN}`,
        },
      },
      (incoming) => {
        incoming.setEncoding("utf8");
        incoming.on("data", (chunk: string) => {
          text += chunk;
          if (quietTimer === undefined) quietTimer = setTimeout(() => finish(), 50);
        });
        incoming.on("end", () => finish());
      },
    );
    const finish = (): void => {
      if (done) return;
      done = true;
      if (quietTimer !== undefined) clearTimeout(quietTimer);
      if (timeout !== undefined) clearTimeout(timeout);
      stream.destroy();
      resolve(parseEvents(text));
    };
    stream.on("error", (error) => {
      if (done) return;
      done = true;
      if (quietTimer !== undefined) clearTimeout(quietTimer);
      if (timeout !== undefined) clearTimeout(timeout);
      reject(error);
    });
    timeout = setTimeout(() => {
      if (done) return;
      done = true;
      stream.destroy();
      reject(new Error("the event stream did not answer"));
    }, 2_000);
    stream.end();
  });
}

describe("retired-key notice on the web event endpoint", () => {
  let root: string | undefined;
  let session: WebSessionType | undefined;
  let handle: Awaited<ReturnType<typeof startWebServer>> | undefined;
  let port = 0;

  afterEach(async () => {
    await handle?.close();
    await session?.dispose();
    handle = undefined;
    session = undefined;
    if (root !== undefined) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    root = undefined;
  });

  async function start(retired: boolean): Promise<void> {
    root = join(tmpdir(), `lh-retired-notice-${randomUUID()}`);
    const home = join(root, "home");
    const storage = join(root, "storage");
    const config = join(home, ".localharness", "config.yaml");
    await mkdir(join(home, ".localharness"), { recursive: true });
    await mkdir(storage, { recursive: true });
    await writeFile(
      config,
      [
        "defaultProfile: local",
        "profiles:",
        "  local:",
        "    model:",
        "      apiBase: http://127.0.0.1:1/v1",
        "      model: test-model",
        ...(retired
          ? [
              "      maxOutputTokens: old",
              "    agent:",
              "      toolRouting:",
              "        enabled: true",
              "    editing:",
              "      maxReadFileChars: old",
            ]
          : []),
        "",
      ].join("\n"),
      "utf8",
    );
    session = await WebSession.create(
      {
        workspaceRoot: storage,
        mode: "chat",
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          LOCALHARNESS_CONFIG: config,
          LOCALHARNESS_PROFILE: "local",
        },
      },
      () => undefined,
    );
    handle = await startWebServer(session, new EventBroker(), 0, {
      host: "127.0.0.1",
      allowedHosts: [],
      authToken: TOKEN,
    });
    port = Number(new URL(handle.origin).port);
  }

  const retiredNotices = (events: readonly HostEvent[]): HostEvent[] =>
    events.filter(
      (event) => event.type === "notice" && event.text?.includes("(agent, editing, model.maxOutputTokens)"),
    );

  it("sends the warning after bootstrap once per page, not on reconnect", async () => {
    await start(true);
    const first = await readEvents(port, "page-one-0001");
    expect(first[0]?.type).toBe("bootstrap");
    expect(retiredNotices(first)).toHaveLength(1);
    expect(first.findIndex((event) => event.type === "notice")).toBeGreaterThan(0);

    const reconnect = await readEvents(port, "page-one-0001");
    expect(reconnect[0]?.type).toBe("bootstrap");
    expect(retiredNotices(reconnect)).toHaveLength(0);

    const secondPage = await readEvents(port, "page-two-0002");
    expect(secondPage[0]?.type).toBe("bootstrap");
    expect(retiredNotices(secondPage)).toHaveLength(1);
  });

  it("sends no notice when the profile has no retired keys", async () => {
    await start(false);
    const events = await readEvents(port, "page-none-0001");
    expect(events[0]?.type).toBe("bootstrap");
    expect(events.filter((event) => event.type === "notice")).toHaveLength(0);
  });
});
