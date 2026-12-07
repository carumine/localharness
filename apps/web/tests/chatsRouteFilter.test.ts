import { request } from "node:http";
import { describe, expect, it, vi } from "vitest";
import type { TranscriptEvent } from "@localharness/protocol";

// The server reads its bundled page script from next to itself at startup; in a
// source test run that bundle does not exist, so only that one read is faked.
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

/*
 * A stored chat read over HTTP is the chat a reader sees: the events kept only
 * to rebuild it (the raw reasoning) stay in the file.
 */
function get(port: number, path: string, cookie?: string): Promise<{ status: number; body: any; setCookie?: string }> {
  return new Promise((resolve, reject) => {
    const outgoing = request(
      { host: "127.0.0.1", port, path, headers: { host: `127.0.0.1:${port}`, ...(cookie ? { cookie } : {}) } },
      (incoming) => {
        const chunks: Buffer[] = [];
        incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
        incoming.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let body: any = {};
          try {
            body = text ? JSON.parse(text) : {};
          } catch {
            body = { text };
          }
          resolve({
            status: incoming.statusCode ?? 0,
            body,
            ...(incoming.headers["set-cookie"] ? { setCookie: String(incoming.headers["set-cookie"]) } : {}),
          });
        });
      },
    );
    outgoing.on("error", reject);
    outgoing.end();
  });
}

describe("GET /api/chats/<id>", () => {
  it("returns the chat without the events kept only for a rebuild", async () => {
    const stored = [
      { type: "user_message", seq: 0, timestamp: "2026-12-07T10:00:00Z", text: "hello" },
      { type: "reasoning_replay", seq: 1, timestamp: "2026-12-07T10:00:01Z", generation: 1, text: "raw thoughts" },
      { type: "reasoning_withheld", seq: 2, timestamp: "2026-12-07T10:00:01Z", generation: 2, reason: "secret" },
      { type: "assistant_text", seq: 3, timestamp: "2026-12-07T10:00:02Z", text: "hi" },
      {
        type: "context_handoff",
        seq: 4,
        timestamp: "2026-12-07T10:00:03Z",
        reason: "context_pressure",
        style: "compact",
        message: "summary",
        keptMessages: [{ role: "assistant", content: "kept answer", reasoning_content: "kept thoughts" }],
      },
    ] as unknown as TranscriptEvent[];
    const session = {
      chatRoot: "/tmp/unused-ws",
      chatId: "current-unused-ws.jsonl",
      snapshot: () => ({ ok: true }),
      storage: { readEvents: async () => stored },
    };
    const handle = await startWebServer(session as never, new EventBroker(), 0);
    try {
      const port = Number(new URL(handle.origin).port);
      const page = await get(port, "/");
      const cookie = String(page.setCookie).split(";")[0]!;
      const reply = await get(port, "/api/chats/20261207-old-unused-ws.jsonl", cookie);
      expect(reply.status).toBe(200);
      expect(reply.body.events.map((event: { type: string }) => event.type)).toEqual([
        "user_message",
        "assistant_text",
        "context_handoff",
      ]);
      expect(JSON.stringify(reply.body)).not.toContain("raw thoughts");
      // The messages a compaction kept leave without their reasoning.
      expect(JSON.stringify(reply.body)).not.toContain("kept thoughts");
      expect(reply.body.events[2].keptMessages).toEqual([{ role: "assistant", content: "kept answer" }]);
    } finally {
      await handle.close();
    }
  });
});
