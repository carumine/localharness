import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type ChatSummary, createChatStorage, createMirrorGate } from "@localharness/tools-node";
import { ChatController, filterChats } from "../src/chat/chatController.js";

const chats: ChatSummary[] = [
  {
    id: "2026-09-06-parser-demo.jsonl",
    filePath: "C:/transcripts/2026-09-06-parser-demo.jsonl",
    title: "Fix the command parser",
    lastModified: "2026-09-06T12:00:00.000Z",
  },
  {
    id: "2026-09-05-readme-demo.jsonl",
    filePath: "C:/transcripts/2026-09-05-readme-demo.jsonl",
    title: "Aggiorna README",
    lastModified: "2026-09-05T12:00:00.000Z",
  },
];

describe("filterChats", () => {
  it("searches titles and ids case-insensitively", () => {
    expect(filterChats(chats, "PARSER").map((chat) => chat.id)).toEqual([
      "2026-09-06-parser-demo.jsonl",
    ]);
    expect(filterChats(chats, "readme").map((chat) => chat.id)).toEqual([
      "2026-09-05-readme-demo.jsonl",
    ]);
  });

  it("keeps the original order when the query is empty", () => {
    expect(filterChats(chats).map((chat) => chat.id)).toEqual(chats.map((chat) => chat.id));
  });
});

describe("ChatController and the mirror", () => {
  it("lets go of the previous chat's mirror sink when it opens another chat", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lh-controller-"));
    try {
      const gate = createMirrorGate();
      const storage = createChatStorage({ transcriptsDirectory: join(dir, "chats"), mirror: gate.factory });
      const profile = { profile: "local", location: "local" as const };
      const controller = new ChatController(join(dir, "work"), () => undefined, profile, storage);
      expect(gate.chats).toBe(1);
      // Each new chat used to add a sink the gate never released: a heartbeat and
      // a held read per chat ever opened, once the mirror was lit.
      await controller.startNew(profile);
      await controller.startNew(profile);
      expect(gate.chats).toBe(1);
      await gate.closeAll();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
