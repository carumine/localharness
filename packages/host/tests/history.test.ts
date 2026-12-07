/**
 * The shared work history: the `history:` section, entries at the end of a
 * chat and at a compaction, the queue when the service is down, and the
 * startup block. A local HTTP server on 127.0.0.1 stands in for the service.
 */

import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError, type GenerateFn, type LocalHarnessConfig, validateConfig } from "@localharness/core";
import type { HistoryEntriesEvent, TranscriptEvent } from "@localharness/protocol";
import {
  displayFolder,
  entriesFromSummary,
  historyPromptBlock,
  HistoryQueue,
  historyReadsAreCloud,
  HistoryRecorder,
  parseHistoryReply,
  sessionDigest,
} from "../src/history.js";
import { sessionPromptOptions } from "../src/memory.js";

const TOKEN = "device-token-for-tests-0123456789";

interface Received {
  method: string;
  url: string;
  authorization: string | undefined;
  body: unknown;
}

let server: Server | undefined;
let received: Received[] = [];
let dir: string;

async function body(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : undefined;
}

/** A stand-in for the history service: /entries, /entries/recent, /categories. */
async function startService(recent: unknown[] = []): Promise<string> {
  server = createServer(async (request, response) => {
    const parsed = await body(request);
    received.push({ method: request.method ?? "", url: request.url ?? "", authorization: request.headers.authorization, body: parsed });
    const reply = (status: number, value: unknown) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(value));
    };
    if (request.headers.authorization !== `Bearer ${TOKEN}`) return reply(401, { error: "missing or wrong token" });
    if (request.url === "/entries") {
      const entries = (parsed as { entries: { uid: string; kind: string }[] }).entries;
      return reply(200, {
        device: "laptop",
        results: entries.map((entry, index) =>
          entry.kind === "opinion" ? { index, uid: entry.uid, error: "kind" } : { uid: entry.uid, id: index + 1, duplicate: false },
        ),
      });
    }
    if (request.url === "/entries/recent") return reply(200, { category: "lab/inference", entries: recent });
    if (request.url === "/categories") {
      return reply(200, {
        categories: [
          { path: "lab" },
          { path: "lab/inference" },
          { path: "tools" },
          { path: "work/client-a", reserved: true },
        ],
      });
    }
    reply(404, { error: "unknown route" });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
}

/** An address where nothing listens: a sleeping service. */
async function deadEndpoint(): Promise<string> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

function config(history: Record<string, unknown> | undefined, extra: Record<string, unknown> = {}): LocalHarnessConfig {
  return validateConfig({
    model: { apiBase: "http://127.0.0.1:8080", model: "qwen-test" },
    ...(history ? { history } : {}),
    ...extra,
  });
}

function env(): NodeJS.ProcessEnv {
  return { LOCALHARNESS_CONFIG: join(dir, "config.yaml"), LH_HISTORY_TOKEN: TOKEN };
}

const SESSION: TranscriptEvent[] = [
  { type: "user_message", seq: 0, timestamp: "t0", text: "Measure the speed of the new preset on llama" },
  { type: "assistant_text", seq: 1, timestamp: "t1", text: "Measured: 41.2 ops/s against 39.8, error 0.013. Change adopted." },
] as TranscriptEvent[];

const goodReply: GenerateFn = async () => ({
  message: {
    role: "assistant",
    content: JSON.stringify({
      entries: [
        { type: "session", title: "Measurement of the new preset", text: "Measurement asked and done.", category: "lab/inference" },
        { type: "measurement", title: "41.2 ops/s against 39.8", text: "error 0.013, under 0.02" },
        { type: "opinion", title: "ignored", text: "" },
      ],
    }),
  },
  finishReason: "stop",
});

function recorder(
  cfg: LocalHarnessConfig,
  events: Omit<HistoryEntriesEvent, "seq" | "timestamp">[],
  options: { recording?: boolean; workspaceRoot?: string } = {},
): HistoryRecorder {
  return new HistoryRecorder({
    config: cfg,
    workspaceRoot: options.workspaceRoot ?? join(homedir(), "projects", "llama"),
    profile: "local-flash",
    transcriptPath: "/home/user/.localharness/transcripts/2026-11-20T10-00-00-000Z-llama.jsonl",
    append: (event) => events.push(event),
    recording: () => options.recording ?? true,
    env: env(),
  });
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "lh-history-"));
  received = [];
});

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
  await rm(dir, { recursive: true, force: true });
});

describe("history: section", () => {
  it("is off without the section and off when disabled", () => {
    expect(config(undefined).history).toBeUndefined();
    expect(config({ enabled: false }).history).toBeUndefined();
  });

  it("keeps entries local by default", () => {
    const history = config({ enabled: true }).history!;
    expect(history.share).toBe(false);
    expect(history.inject).toBe(false);
    expect(history.injectCount).toBe(5);
    expect(history.writeOnClose).toBe(true);
  });

  it("needs an endpoint and a token to share or inject", () => {
    expect(() => config({ enabled: true, share: true })).toThrow(ConfigError);
    expect(() => config({ enabled: true, share: true, endpoint: "http://history.example:8083" })).toThrow(/tokenEnv/);
    expect(() =>
      config({ enabled: true, share: true, inject: true, endpoint: "http://history.example:8083", tokenEnv: "A", tokenFile: "/x" }),
    ).toThrow(/alternatives/);
    expect(() => config({ enabled: true, category: "Work/Client A" })).toThrow(/lowercase/);
    expect(() => config({ enabled: true, colour: "red" })).toThrow(/unknown key/);
    expect(config({ enabled: true, share: true, endpoint: "http://history.example:8083/", tokenEnv: "LH_HISTORY_TOKEN" }).history!.endpoint).toBe(
      "http://history.example:8083",
    );
  });
});

describe("entries", () => {
  const ctx = {
    config: config({ enabled: true }).history!,
    workspaceRoot: "/home/user/projects/demo",
    profile: "p",
    chatId: "chat-1",
  };

  it("come from a compaction summary without another generation", () => {
    const summary = [
      "Goal: measure the new preset with the exact levers.",
      "Key facts: the inference fork, branch lab.",
      "Errors:",
      "- the queue stalled on a held lock, fixed by waiting for the queue to end",
      "Done:",
      "- measurement done, 41.2 ops/s against 39.8 before",
      "Next: adopt the preset.",
    ].join("\n");
    const entries = entriesFromSummary(summary, ctx, 1);
    expect(entries.map((entry) => entry.type)).toEqual(["session", "result", "problem"]);
    expect(entries[0]!.title).toBe("measure the new preset with the exact levers.");
    expect(entries[0]!.text).toContain("Done:");
    expect(entries[0]!.uid).toBe("chat-1:compact:1:0");
    expect(entriesFromSummary("nothing useful here", ctx, 2)).toEqual([]);
  });

  it("parse the model's JSON and refuse an unusable reply", () => {
    const parsed = parseHistoryReply(
      `<think>ok</think>Here: {"entries":[{"type":"session","title":"T","text":"x"},{"type":"decision","title":"D","text":"y"}]}`,
      ctx,
      "close",
    );
    expect("entries" in parsed && parsed.entries.map((entry) => entry.uid)).toEqual(["chat-1:close:0", "chat-1:close:1"]);
    expect(parseHistoryReply("no json", ctx, "close")).toEqual({ problem: "no JSON object in the reply" });
    expect(parseHistoryReply('{"entries":[{"type":"decision","title":"D"}]}', ctx, "close")).toEqual({
      problem: "no session entry in the reply",
    });
  });

  it("digest the session within its budget", () => {
    const digest = sessionDigest(SESSION, 200);
    expect(digest.length).toBeLessThanOrEqual(200);
    expect(digest).toContain("Measure the speed");
  });

  it("send the folder with the home hidden", () => {
    expect(displayFolder("/home/user/projects/demo", "/home/user")).toBe("~/projects/demo");
    expect(displayFolder("/srv/x", "/home/user")).toBe("/srv/x");
  });
});

describe("HistoryRecorder", () => {
  it("writes the model's entries at the end and sends them", async () => {
    const endpoint = await startService();
    const events: Omit<HistoryEntriesEvent, "seq" | "timestamp">[] = [];
    const cfg = config({ enabled: true, share: true, endpoint, tokenEnv: "LH_HISTORY_TOKEN" });
    const outcome = await recorder(cfg, events).onClose(SESSION, goodReply);
    expect(outcome).toMatchObject({ written: 2, source: "model", destination: "shared", delivery: "sent" });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "history_entries", trigger: "close", source: "model", destination: "shared" });
    expect(events[0]!.entries.map((entry) => entry.type)).toEqual(["session", "measurement"]);
    const post = received.find((request) => request.url === "/entries")!;
    expect(post.authorization).toBe(`Bearer ${TOKEN}`);
    const sent = (post.body as { entries: Record<string, unknown>[] }).entries;
    expect(sent[0]).toMatchObject({
      uid: "2026-11-20T10-00-00-000Z-llama:close:0",
      kind: "session",
      category: "lab/inference",
      project: "llama",
      folder: "~/projects/llama",
      author: "qwen-test",
      source: "localharness",
    });
    // The queue is empty after a successful send.
    expect(await new HistoryQueue(join(dir, "history-queue.jsonl")).read()).toEqual([]);
  });

  it("asks the model with the service's categories", async () => {
    const endpoint = await startService();
    let prompt = "";
    const generate: GenerateFn = async (messages) => {
      prompt = String(messages[1]!.content);
      return goodReply(messages, []);
    };
    await recorder(config({ enabled: true, share: true, endpoint, tokenEnv: "LH_HISTORY_TOKEN" }), []).onClose(SESSION, generate);
    expect(prompt).toContain("lab/inference, tools");
    expect(prompt).toContain("Measure the speed of the new preset");
  });

  it("queues the entries when the service is down, and the next drain sends them", async () => {
    const dead = await deadEndpoint();
    const events: Omit<HistoryEntriesEvent, "seq" | "timestamp">[] = [];
    const cfg = config({ enabled: true, share: true, endpoint: dead, tokenEnv: "LH_HISTORY_TOKEN", timeoutMs: 1000 });
    const outcome = await recorder(cfg, events).onClose(SESSION, goodReply);
    expect(outcome.delivery).toBe("queued");
    expect(events).toHaveLength(1);
    const queue = new HistoryQueue(join(dir, "history-queue.jsonl"));
    expect((await queue.read()).map((entry) => entry.kind)).toEqual(["session", "measurement"]);

    const endpoint = await startService();
    const live = new HistoryRecorder({
      config: config({ enabled: true, share: true, endpoint, tokenEnv: "LH_HISTORY_TOKEN" }),
      workspaceRoot: "/w/p",
      profile: "p",
      append: () => undefined,
      env: env(),
    });
    const drained = await queue.drain(live.client!);
    expect(drained).toMatchObject({ accepted: 2, rejected: 0, remaining: 0 });
    expect(await queue.read()).toEqual([]);
  });

  it("keeps entries in the transcript only with share false: no network, no queue", async () => {
    const endpoint = await startService();
    const events: Omit<HistoryEntriesEvent, "seq" | "timestamp">[] = [];
    const outcome = await recorder(config({ enabled: true, endpoint, tokenEnv: "LH_HISTORY_TOKEN" }), events).onClose(SESSION, goodReply);
    expect(outcome).toMatchObject({ written: 2, destination: "local", delivery: "local" });
    expect(events[0]!.destination).toBe("local");
    // Not even the categories are read: nothing at all leaves the machine.
    expect(received).toEqual([]);
    expect(existsSync(join(dir, "history-queue.jsonl"))).toBe(false);
  });

  it("hides reserved category names from a cloud reader's prompt", async () => {
    const endpoint = await startService();
    const prompts: string[] = [];
    const generate: GenerateFn = async (messages) => {
      prompts.push(String(messages[1]!.content));
      return goodReply(messages, []);
    };
    const shared = { enabled: true, share: true, endpoint, tokenEnv: "LH_HISTORY_TOKEN" };
    await recorder(config(shared), []).onClose(SESSION, generate);
    const cloud = validateConfig({ model: { apiBase: "https://api.example.com/v1", model: "m" }, history: shared });
    await recorder(cloud, []).onClose(SESSION, generate);
    expect(prompts[0]).toContain("work/client-a");
    expect(prompts[1]).toContain("lab/inference");
    expect(prompts[1]).not.toContain("work/client-a");
  });

  it("never writes a plain-text queue under required encryption", async () => {
    const dead = await deadEndpoint();
    const cfg = config(
      { enabled: true, share: true, endpoint: dead, tokenEnv: "LH_HISTORY_TOKEN", timeoutMs: 1000 },
      { storage: { encryption: "required" } },
    );
    const outcome = await recorder(cfg, []).onClose(SESSION, goodReply);
    expect(outcome.delivery).toBe("skipped");
    expect(outcome.detail).toMatch(/encrypted storage/);
    expect(existsSync(join(dir, "history-queue.jsonl"))).toBe(false);
  });

  it("writes nothing for an unrecorded chat, nor twice for the same chat", async () => {
    const events: Omit<HistoryEntriesEvent, "seq" | "timestamp">[] = [];
    expect((await recorder(config({ enabled: true }), events, { recording: false }).onClose(SESSION, goodReply)).written).toBe(0);
    const once = recorder(config({ enabled: true }), events);
    await once.onClose(SESSION, goodReply);
    expect((await once.onClose(SESSION, goodReply)).detail).toBe("already written");
    expect(events).toHaveLength(1);
  });

  it("falls back to the host's session entry when the model's reply is unusable", async () => {
    const events: Omit<HistoryEntriesEvent, "seq" | "timestamp">[] = [];
    const broken: GenerateFn = async () => ({ message: { role: "assistant", content: "sorry" }, finishReason: "stop" });
    const outcome = await recorder(config({ enabled: true }), events).onClose(SESSION, broken);
    expect(outcome.source).toBe("host");
    expect(events[0]).toMatchObject({ source: "host", detail: "no JSON object in the reply" });
    expect(events[0]!.entries[0]!.text).toContain("Last answer: Measured");
  });

  it("writes compaction entries through the system prompt hook", async () => {
    const events: Omit<HistoryEntriesEvent, "seq" | "timestamp">[] = [];
    const cfg = config({ enabled: true, category: "lab/inference" });
    const history = recorder(cfg, events);
    const options = sessionPromptOptions({
      config: cfg,
      context: { workspaceRoot: "/w/p", terminalShell: "bash" },
      onSummary: (summary) => history.onSummary(summary),
    });
    await options.onContextSummary!("Goal: redo the import.\nDone:\n- import redone and checked with the tests");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ trigger: "compaction", source: "summary", destination: "local" });
    expect(events[0]!.entries[0]!.category).toBe("lab/inference");
  });
});

describe("historyPromptBlock", () => {
  const recent = [1, 2, 3, 4, 5].map((n) => ({
    id: n,
    kind: "decision",
    date: `2026-11-1${n}T10:00:00Z`,
    title: `Decision number ${n} on the preset`,
    text: "x".repeat(400),
    category: "lab/inference",
    device: "workstation",
  }));

  it("places the recent entries in the prompt within the budget", async () => {
    const endpoint = await startService(recent);
    const cfg = config({ enabled: true, share: true, inject: true, endpoint, tokenEnv: "LH_HISTORY_TOKEN", injectMaxChars: 900 });
    const result = await historyPromptBlock({ config: cfg, workspaceRoot: join(homedir(), "projects", "llama"), env: env() });
    expect(result.block).toContain("# Recent work history");
    expect(result.block).toContain("Decision number 1");
    expect(result.block!.length).toBeLessThanOrEqual(900);
    const asked = received.find((request) => request.url === "/entries/recent")!.body as Record<string, unknown>;
    expect(asked).toMatchObject({ project: "llama", folder: "~/projects/llama", limit: 5, cloud: false });

    const options = sessionPromptOptions({
      config: cfg,
      context: { workspaceRoot: "/w/p", terminalShell: "bash" },
      historyBlock: result.block!,
    });
    expect(options.systemMessage).toContain("Decision number 1");
  });

  it("shrinks to 1% of a small context window", async () => {
    const endpoint = await startService(recent);
    const cfg = config({ enabled: true, share: true, inject: true, endpoint, tokenEnv: "LH_HISTORY_TOKEN", injectMaxChars: 8000 });
    const result = await historyPromptBlock({ config: cfg, workspaceRoot: "/w/p", contextSize: 8_192, env: env() });
    expect(result.block!.length).toBeLessThanOrEqual(Math.floor(8_192 * 4 * 0.01));
  });

  it("sends neither folder nor project without share, and needs a category", async () => {
    const endpoint = await startService(recent);
    const base = { enabled: true, inject: true, endpoint, tokenEnv: "LH_HISTORY_TOKEN" };
    const without = await historyPromptBlock({ config: config(base), workspaceRoot: "/w/client-folder", env: env() });
    expect(without.block).toBeUndefined();
    expect(without.problem).toMatch(/needs history.category/);
    expect(received).toEqual([]);
    const withCategory = await historyPromptBlock({
      config: config({ ...base, category: "work/client-a" }),
      workspaceRoot: "/w/client-folder",
      env: env(),
    });
    expect(withCategory.count).toBeGreaterThan(0);
    const asked = received.find((request) => request.url === "/entries/recent")!.body as Record<string, unknown>;
    expect(asked).toMatchObject({ category: "work/client-a", project: "", folder: "" });
    expect(JSON.stringify(received)).not.toContain("client-folder");
  });

  it("gives up quietly when the service sleeps", async () => {
    const cfg = config({ enabled: true, share: true, inject: true, endpoint: await deadEndpoint(), tokenEnv: "LH_HISTORY_TOKEN", timeoutMs: 1000 });
    const result = await historyPromptBlock({ config: cfg, workspaceRoot: "/w/p", env: env() });
    expect(result.block).toBeUndefined();
    expect(result.problem).toMatch(/unreachable/);
  });

  it("reads the token from a file", async () => {
    const endpoint = await startService(recent);
    const file = join(dir, "token");
    await writeFile(file, `# history token\n${TOKEN}\n`, "utf8");
    const cfg = config({ enabled: true, share: true, inject: true, endpoint, tokenFile: file });
    expect((await historyPromptBlock({ config: cfg, workspaceRoot: "/w/p", env: {} })).count).toBeGreaterThan(0);
    expect(await readFile(file, "utf8")).toContain(TOKEN);
  });
});

describe("historyReadsAreCloud", () => {
  it("treats hosted providers and public endpoints as cloud, the tailnet as local", () => {
    const at = (apiBase: string, extra: Record<string, unknown> = {}) =>
      historyReadsAreCloud(validateConfig({ model: { apiBase, ...extra } }));
    expect(at("http://127.0.0.1:8080")).toBe(false);
    expect(at("http://100.64.1.2:8080")).toBe(false);
    expect(at("http://192.168.0.20:8080")).toBe(false);
    expect(at("http://host.tail1234.ts.net:8080")).toBe(false);
    expect(at("https://api.example.com/v1")).toBe(true);
    // ULA is an IPv6 address; a public name that starts with fd/fc is not one.
    expect(at("http://[fd7a:115c:a1e0::1]:8080")).toBe(false);
    expect(at("https://fd-api.example.com/v1")).toBe(true);
    expect(historyReadsAreCloud(validateConfig({ model: { apiBase: "http://127.0.0.1:8080" }, history: { enabled: true, cloud: true } }))).toBe(true);
  });
});
