import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request, type ClientRequest, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// The source test run has no bundled client.js; the real server reads it only
// when it starts. Everything else uses the real filesystem and HTTP server.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    readFile: (async (path: unknown, ...rest: unknown[]) =>
      String(path).endsWith("client.js")
        ? Promise.resolve("/* client */")
        : actual.readFile(path, ...rest)) as any,
  };
});

// @ts-expect-error -- plain ESM test helper without type declarations
import { startFakeProvider } from "../../../test/fake-provider/server.mjs";
import { EventBroker, startWebServer } from "../src/host/server.js";
import { WebSession } from "../src/host/session.js";

interface FakeProvider {
  apiBase: string;
  close(): Promise<void>;
}

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

interface Stream {
  request: ClientRequest;
  response: IncomingMessage;
  text(): string;
}

const cleanups: Array<() => Promise<void>> = [];

async function until(predicate: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function call(
  port: number,
  path: string,
  options: { method?: string; cookie?: string; body?: unknown } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const outgoing = request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: options.method ?? "GET",
        headers: {
          host: `127.0.0.1:${port}`,
          ...(options.cookie ? { cookie: options.cookie } : {}),
          ...(options.body === undefined
            ? {}
            : { origin: `http://127.0.0.1:${port}`, "content-type": "application/json" }),
        },
      },
      (incoming) => {
        const chunks: Buffer[] = [];
        incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
        incoming.on("end", () =>
          resolve({
            status: incoming.statusCode ?? 0,
            headers: incoming.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    outgoing.on("error", reject);
    if (options.body !== undefined) outgoing.write(JSON.stringify(options.body));
    outgoing.end();
  });
}

async function openStream(port: number, cookie: string, client: string): Promise<Stream> {
  let text = "";
  const outgoing = request({
    host: "127.0.0.1",
    port,
    path: `/api/events?client=${client}&visible=1`,
    headers: { host: `127.0.0.1:${port}`, cookie },
  });
  outgoing.on("error", () => undefined);
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    outgoing.once("response", resolve);
    outgoing.once("error", reject);
    outgoing.end();
  });
  response.on("data", (chunk: Buffer) => {
    text += chunk.toString("utf8");
  });
  return { request: outgoing, response, text: () => text };
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("a web client disconnecting during a workspace turn", () => {
  it("lets the turn finish and gives a new client the complete snapshot", async () => {
    const root = await mkdtemp(join(tmpdir(), "lh-web-reconnect-"));
    const home = join(root, "home");
    const workspace = join(root, "project");
    await mkdir(join(home, ".localharness"), { recursive: true });
    await mkdir(workspace, { recursive: true });
    const provider = (await startFakeProvider({
      model: "fake-model",
      turns: [
        { text: ["complete ", "answer"], chunkDelayMs: 150 },
        { text: ["queued answer"] },
      ],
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
        "    tools:",
        "      fileWritesPolicy: allow",
        "      terminalPolicy: deny",
        "",
      ].join("\n"),
      "utf8",
    );
    const broker = new EventBroker();
    const published: Array<Record<string, any>> = [];
    const session = await WebSession.create(
      {
        workspaceRoot: workspace,
        mode: "workspace",
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          LOCALHARNESS_CONFIG: config,
          LOCALHARNESS_PROFILE: "local",
          LOCALHARNESS_API_BASE: provider.apiBase,
        },
      },
      (message) => {
        published.push(message as Record<string, any>);
        broker.publish(message);
      },
    );
    const handle = await startWebServer(session, broker, 0);
    const port = Number(new URL(handle.origin).port);
    cleanups.push(async () => {
      broker.close();
      await handle.close();
      await session.dispose();
      await provider.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const page = await call(port, "/");
    const cookie = String(page.headers["set-cookie"]).split(";")[0]!;
    const first = await openStream(port, cookie, "client-one");
    await until(() => first.text().includes('"type":"bootstrap"'), "the first bootstrap");
    const submitted = await call(port, "/api/messages", {
      method: "POST",
      cookie,
      body: { text: "run the answer" },
    });
    expect(submitted.status).toBe(202);
    await until(() => first.text().includes('"type":"turn_started"'), "the first turn");
    const queued = await call(port, "/api/messages", {
      method: "POST",
      cookie,
      body: { text: "while busy" },
    });
    expect(queued.status).toBe(202);
    expect(JSON.parse(queued.body)).toEqual({ accepted: true, queued: true });
    // Drop the only browser connection while the provider is still streaming.
    first.request.destroy();
    first.response.destroy();
    await until(
      () => published.some((message) => message.type === "turn_done") && !session.busy,
      "the turn to finish without a client",
    );

    const second = await openStream(port, cookie, "client-two");
    await until(() => second.text().includes('"type":"bootstrap"'), "the second bootstrap");
    const bootstrap = second.text()
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)))
      .find((message) => message.type === "bootstrap");
    expect(bootstrap).toBeDefined();
    expect(JSON.stringify(bootstrap.state.events)).toContain("complete answer");
    expect(JSON.stringify(bootstrap.state.events)).toContain("while busy");
    expect(bootstrap.state.busy).toBe(false);
    expect(bootstrap.state).toMatchObject({ queuesMessages: true, queued: 0 });
    second.request.destroy();
    second.response.destroy();
  }, 30_000);
});
