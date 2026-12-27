import { describe, expect, it } from "vitest";
import type { ChatSummary } from "@localharness/tools-node";
import { filterChats } from "../src/chat/chatController.js";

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
