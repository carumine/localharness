import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";
import { type ChatSummary, createChatStorage, createMirrorGate } from "@localharness/tools-node";
import { DEFAULT_CONFIG } from "@localharness/core";
import { rebuildConversation, sameChatProfile } from "@localharness/host";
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

describe("ChatController.reopen and the exact rebuild", () => {
  it("returns the events as stored, so /resume judges the profile the chat ran on", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lh-controller-profile-"));
    try {
      const base = createChatStorage({ transcriptsDirectory: join(dir, "chats") });
      // reopen resolves an id against the default directory; this test keeps
      // its chats in its own one.
      const here = (path: string) => join(dir, "chats", basename(path));
      const storage: typeof base = {
        ...base,
        readEvents: (path) => base.readEvents(here(path)),
        openWriter: (workspaceRoot, options) =>
          base.openWriter(workspaceRoot, options?.path ? { ...options, path: here(options.path) } : options),
      };
      const local = { profile: "local", location: "local" as const };
      const remote = { profile: "qwen-remote", location: "remote" as const };
      const controller = new ChatController(join(dir, "work"), () => undefined, local, storage);
      controller.transcript.append({ type: "user_message", text: "look" });
      controller.transcript.append({ type: "reasoning_replay", generation: 1, text: "local thoughts" });
      controller.transcript.append({ type: "assistant_text", text: "looked" });
      controller.transcript.append({ type: "turn_stopped", reason: "completed", detail: "done" });
      await controller.writer.flush();
      const id = basename(controller.writer.filePath);

      // Under another profile: the reopen appends that profile, but the events
      // it returns are the file's, and the rebuild is the plain one.
      const underRemote = await controller.reopen(id, remote);
      expect(underRemote.events.length).toBeGreaterThan(0);
      expect(sameChatProfile(underRemote.events, local)).toBe(true);
      expect(sameChatProfile(underRemote.events, remote)).toBe(false);
      const plain = rebuildConversation(underRemote.events, DEFAULT_CONFIG, "profile_switch", "cli");
      expect(plain.initialHistory.some((message) => message.reasoning_content !== undefined)).toBe(false);
      expect(controller.allEvents().at(-1)).toMatchObject({ type: "chat_profile", profile: "qwen-remote" });

      // The CLI binds the chat to qwen-remote as it reopens it: from then on
      // that is the chat's profile, and going back to "local" is a switch.
      controller.transcript.append({ type: "user_message", text: "go on" });
      await controller.writer.flush();
      const afterRemote = await controller.reopen(id, local);
      expect(sameChatProfile(afterRemote.events, local)).toBe(false);
      expect(sameChatProfile(afterRemote.events, remote)).toBe(true);
      // Reopened under "local" again, after that switch: exact.
      const again = await controller.reopen(id, local);
      expect(sameChatProfile(again.events, local)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
