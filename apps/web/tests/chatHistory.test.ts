import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { listChats, resolveChatPath } from "@localharness/tools-node";

/**
 * The chat history the sidebar shows is the transcripts directory, filtered by
 * the storage root's basename. That filter is a plain suffix match, so which
 * chats a surface can see is decided by the name of its storage directory —
 * which is exactly why these are the tests worth having.
 */

const STAMP = "2026-09-07T10-00-00-000Z";

async function transcriptsWith(names: readonly string[]): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "localharness-history-"));
  for (const name of names) {
    const line = JSON.stringify({
      type: "user_message",
      text: `hello from ${name}`,
      seq: 0,
      timestamp: new Date().toISOString(),
    });
    await writeFile(join(directory, name), `${line}\n`, "utf8");
  }
  return directory;
}

describe("chat history", () => {
  it("keeps the browser and desktop lists apart", async () => {
    const directory = await transcriptsWith([
      `${STAMP}-web-chat.jsonl`,
      `${STAMP}-desktop-chat.jsonl`,
    ]);

    const web = await listChats("/anywhere/web-chat", directory);
    const desktop = await listChats("/anywhere/desktop-chat", directory);

    expect(web.map((chat) => chat.id)).toEqual([`${STAMP}-web-chat.jsonl`]);
    expect(desktop.map((chat) => chat.id)).toEqual([`${STAMP}-desktop-chat.jsonl`]);
  });

  it("would list the browser's chats if the desktop stored under a bare 'chat'", async () => {
    // Regression guard for why the desktop's storage directory is named
    // "desktop-chat": "-chat.jsonl" is a suffix of "-web-chat.jsonl", so a bare
    // "chat" root silently adopts the browser surface's conversations.
    const directory = await transcriptsWith([`${STAMP}-web-chat.jsonl`]);

    expect(await listChats("/anywhere/chat", directory)).toHaveLength(1);
    expect(await listChats("/anywhere/desktop-chat", directory)).toHaveLength(0);
  });

  it("names a chat after its first user message", async () => {
    const name = `${STAMP}-web-chat.jsonl`;
    const directory = await transcriptsWith([name]);

    const [chat] = await listChats("/anywhere/web-chat", directory);

    expect(chat?.title).toBe(`hello from ${name}`);
  });

  it("reports no chats when nothing has been written yet", async () => {
    const directory = await transcriptsWith([]);

    expect(await listChats("/anywhere/web-chat", directory)).toEqual([]);
  });

  it("refuses an id that is not a plain basename of this surface", () => {
    const root = "/anywhere/web-chat";

    // A path, rather than a basename: the id arrives from the page.
    expect(() => resolveChatPath(root, `../${STAMP}-web-chat.jsonl`)).toThrow();
    // Another surface's transcript, correctly shaped but not ours.
    expect(() => resolveChatPath(root, `${STAMP}-desktop-chat.jsonl`)).toThrow();
    // Not a transcript at all.
    expect(() => resolveChatPath(root, "config.yaml")).toThrow();

    expect(resolveChatPath(root, `${STAMP}-web-chat.jsonl`, "/transcripts")).toContain(
      `${STAMP}-web-chat.jsonl`,
    );
  });

});
