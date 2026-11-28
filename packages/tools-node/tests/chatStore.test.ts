/**
 * Chat store contract: chats are their transcript files. Listing is scoped
 * to one workspace, ids from the UI are gated before touching the
 * filesystem, and a torn final line never blocks resuming a chat.
 */

import { mkdtemp, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  deleteChat,
  listChats,
  readChatEvents,
  resolveChatPath,
} from "../src/chat/chatStore.js";

/**
 * A workspace path spelled the way the platform running the test spells one.
 * A Windows literal here made every listing test fail on Linux for a reason
 * that had nothing to do with the store: `basename` does not split on
 * backslashes there, so the chat suffix never matched.
 */
const WORKSPACE =
  process.platform === "win32" ? "C:\\work\\myproject" : "/work/myproject";

function line(event: unknown): string {
  return `${JSON.stringify(event)}\n`;
}

async function storeWith(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "localharness-chats-"));
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(dir, name), content, "utf8");
  }
  return dir;
}

describe("listChats", () => {
  it("lists only this workspace's chats, newest first, titled by first user message", async () => {
    const dir = await storeWith({
      "2026-07-12T10-00-00-000Z-myproject.jsonl":
        line({ type: "user_message", seq: 0, timestamp: "t", text: "  fix the\n build  " }) +
        line({ type: "assistant_text", seq: 1, timestamp: "t", text: "ok" }),
      "2026-07-12T11-00-00-000Z-myproject.jsonl": line({
        type: "user_message",
        seq: 0,
        timestamp: "t",
        text: "x".repeat(200),
      }),
      "2026-07-12T09-00-00-000Z-otherproject.jsonl": line({
        type: "user_message",
        seq: 0,
        timestamp: "t",
        text: "not mine",
      }),
    });
    // Directory-order and name-order must not decide recency: age the newer name.
    const old = new Date("2026-07-01T00:00:00Z");
    await utimes(join(dir, "2026-07-12T11-00-00-000Z-myproject.jsonl"), old, old);

    const chats = await listChats(WORKSPACE, dir);
    expect(chats.map((c) => c.id)).toEqual([
      "2026-07-12T10-00-00-000Z-myproject.jsonl",
      "2026-07-12T11-00-00-000Z-myproject.jsonl",
    ]);
    expect(chats[0]!.title).toBe("fix the build");
    expect(chats[1]!.title).toHaveLength(80);
    expect(chats[1]!.title.endsWith("…")).toBe(true);
  });

  it("returns an empty list when the directory does not exist", async () => {
    const chats = await listChats(WORKSPACE, join(tmpdir(), "localharness-nope"));
    expect(chats).toEqual([]);
  });

  it("titles a chat by its prose even when the first message carries a large image", async () => {
    // A base64 screenshot pushes the first line far past the old fixed window;
    // the title must still come from the prose that precedes it on that line.
    const bigImage = `data:image/png;base64,${"A".repeat(64_000)}`;
    const dir = await storeWith({
      "img-myproject.jsonl": line({
        type: "user_message",
        seq: 0,
        timestamp: "t",
        text: "what does this diagram show",
        images: [bigImage],
      }),
    });
    const chats = await listChats(WORKSPACE, dir);
    expect(chats[0]!.title).toBe("what does this diagram show");
  });

  it("labels an image-only opener instead of leaving it nameless", async () => {
    const dir = await storeWith({
      "shot-myproject.jsonl": line({
        type: "user_message",
        seq: 0,
        timestamp: "t",
        text: "",
        images: [`data:image/png;base64,${"A".repeat(40_000)}`],
      }),
    });
    const chats = await listChats(WORKSPACE, dir);
    expect(chats[0]!.title).toBe("🖼 Screenshot");
  });

  it("titles a chat that opens with a request to the image service", async () => {
    const dir = await storeWith({
      "picture-myproject.jsonl":
        line({ type: "chat_profile", seq: 0, timestamp: "t", profile: "local", location: "local" }) +
        line({
          type: "image_request",
          seq: 1,
          timestamp: "t",
          requestId: "r1",
          prompt: "make the bicycle green",
          images: [`data:image/png;base64,${"A".repeat(40_000)}`],
        }),
    });
    const chats = await listChats(WORKSPACE, dir);
    expect(chats[0]!.title).toBe("make the bicycle green");
  });

  it("skips profile provenance when naming an ordinary chat", async () => {
    const dir = await storeWith({
      "profile-myproject.jsonl":
        line({ type: "chat_profile", seq: 0, timestamp: "t", profile: "local", location: "local" }) +
        line({ type: "user_message", seq: 1, timestamp: "t", text: "fix the router" }),
    });
    const chats = await listChats(WORKSPACE, dir);
    expect(chats[0]!.title).toBe("fix the router");
  });

  it("names a linked advisor chat without exposing its review packet", async () => {
    const dir = await storeWith({
      "advisor-myproject.jsonl":
        line({ type: "chat_profile", seq: 0, timestamp: "t", profile: "qwen-remote", location: "remote" }) +
        line({ type: "host_message", seq: 1, timestamp: "t", kind: "advisor_request", text: "private bounded evidence" }),
    });
    const chats = await listChats(WORKSPACE, dir);
    expect(chats[0]!.title).toBe("Advisor · qwen-remote");
  });

  it("still lists a chat whose transcript has no readable title", async () => {
    const dir = await storeWith({ "stamp-myproject.jsonl": "not json\n" });
    const chats = await listChats(WORKSPACE, dir);
    expect(chats).toHaveLength(1);
    expect(chats[0]!.title).toBe("stamp");
  });
});

describe("readChatEvents", () => {
  it("parses every intact event and skips a torn final line", async () => {
    const dir = await storeWith({
      "s-myproject.jsonl":
        line({ type: "user_message", seq: 0, timestamp: "t", text: "hi" }) +
        line({ type: "assistant_text", seq: 1, timestamp: "t", text: "hello" }) +
        '{"type":"tool_call_prop', // crash mid-append
    });
    const events = await readChatEvents(join(dir, "s-myproject.jsonl"));
    expect(events.map((e) => e.type)).toEqual(["user_message", "assistant_text"]);
  });

  it("returns an empty list for a missing file", async () => {
    expect(await readChatEvents(join(tmpdir(), "missing.jsonl"))).toEqual([]);
  });
});

describe("resolveChatPath / deleteChat", () => {
  it("rejects ids that are not plain basenames of this workspace", () => {
    // A backslash is a separator on Windows and an ordinary filename
    // character on POSIX, so this one is only a traversal attempt there.
    if (process.platform === "win32") {
      expect(() => resolveChatPath(WORKSPACE, "..\\evil-myproject.jsonl")).toThrow();
    }
    expect(() => resolveChatPath(WORKSPACE, "../evil-myproject.jsonl")).toThrow();
    expect(() => resolveChatPath(WORKSPACE, "s-otherproject.jsonl")).toThrow();
    expect(() => resolveChatPath(WORKSPACE, "..")).toThrow();
  });

  it("deletes exactly the named chat", async () => {
    const dir = await storeWith({
      "a-myproject.jsonl": line({ type: "user_message", seq: 0, timestamp: "t", text: "a" }),
      "b-myproject.jsonl": line({ type: "user_message", seq: 0, timestamp: "t", text: "b" }),
    });
    await deleteChat(WORKSPACE, "a-myproject.jsonl", dir);
    await expect(stat(join(dir, "a-myproject.jsonl"))).rejects.toThrow();
    const remaining = await listChats(WORKSPACE, dir);
    expect(remaining.map((c) => c.id)).toEqual(["b-myproject.jsonl"]);
  });
});
