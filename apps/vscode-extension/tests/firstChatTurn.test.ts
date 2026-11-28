/**
 * A chat gets its file when it says something, not when the sidebar opens.
 *
 * The provenance line (`chat_profile`) used to be appended inside the
 * ChatSession constructor, so every webview that merely loaded wrote a ~140
 * byte transcript of a conversation that never happened — a chat titled by its
 * own filename stamp, listed forever as if it had been used. The line is held
 * now and written by `ensurePrologue()` immediately before the first event a
 * turn produces. These tests drive the real session against the scripted
 * endpoint: opening, closing and reopening a chat must leave nothing new on
 * disk, and the first message must land in a file that opens with provenance.
 */
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, type LocalHarnessConfig } from "@localharness/core";
import { createChatStorage } from "@localharness/tools-node";
import type { TranscriptEvent } from "@localharness/protocol";
import { startFakeProvider } from "../../../test/fake-provider/server.mjs";
import { say } from "../../../test/fake-provider/scripts.mjs";
import { ChatSession } from "../src/chat/session.js";

let root: string;
let transcripts: string;
let workspaceRoot: string;
let provider: { apiBase: string; close(): Promise<void> };
let config: LocalHarnessConfig;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "lh-first-turn-"));
  transcripts = join(root, "transcripts");
  workspaceRoot = join(root, "workspace");
  // The store exists from the start: the assertion is about the chats in it,
  // not about whether its directory was created.
  await mkdir(transcripts, { recursive: true });
  await mkdir(workspaceRoot, { recursive: true });
  provider = (await startFakeProvider({
    model: "fake-model",
    turns: [say("Eccomi.")],
    repeatLast: true,
  })) as typeof provider;
  config = {
    ...DEFAULT_CONFIG,
    model: { ...DEFAULT_CONFIG.model, apiBase: provider.apiBase, model: "fake-model" },
  };
});

afterAll(async () => {
  await provider?.close();
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

/** A session wired like `chatView.createSession`, over a temporary chat store. */
function newSession(resume?: {
  filePath: string;
  events: TranscriptEvent[];
  written: number;
}): ChatSession {
  return new ChatSession(
    () => true,
    workspaceRoot,
    config,
    "test-profile",
    undefined,
    { systemMessage: "Test prompt." },
    resume,
    [],
    undefined,
    undefined,
    createChatStorage({
      transcriptsDirectory: transcripts,
      runsDirectory: join(root, "runs"),
    }),
  );
}

/** The chat files the store holds, newest name last. */
async function storedChats(): Promise<string[]> {
  return (await readdir(transcripts)).sort();
}

async function storedEvents(file: string): Promise<Array<Record<string, unknown>>> {
  const text = await readFile(join(transcripts, file), "utf8");
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("the first turn of a chat", () => {
  it("leaves no transcript behind when the chat is only opened and closed", async () => {
    const session = newSession();
    session.start();
    expect(session.untouched).toBe(true);
    await session.dispose();

    expect(await storedChats()).toEqual([]);
  });

  it("writes the provenance line first, with the message that earned it", async () => {
    const session = newSession();
    session.start();
    await session.handleUserMessage("Ciao.");
    await session.flush();

    const chats = await storedChats();
    expect(chats).toHaveLength(1);
    const events = await storedEvents(chats[0]!);
    expect(events[0]).toMatchObject({
      type: "chat_profile",
      profile: "test-profile",
      model: "fake-model",
    });
    expect(events[1]?.type).toBe("user_message");
    expect(session.untouched).toBe(false);
    await session.dispose();
  });

  it("does not repeat the provenance line when a reopened chat keeps its profile", async () => {
    const file = "2026-01-01T00-00-00-000Z-workspace.jsonl";
    const prologue: TranscriptEvent = {
      seq: 0,
      timestamp: new Date(0).toISOString(),
      type: "chat_profile",
      profile: "test-profile",
      location: "local",
    };
    await writeFile(join(transcripts, file), `${JSON.stringify(prologue)}\n`, "utf8");

    const session = newSession({
      filePath: join(transcripts, file),
      events: [prologue],
      written: 1,
    });
    session.start();
    expect(session.untouched).toBe(true);
    await session.handleUserMessage("Di nuovo.");
    await session.flush();

    const events = await storedEvents(file);
    expect(events.filter((event) => event.type === "chat_profile")).toHaveLength(1);
    expect(events[1]?.type).toBe("user_message");
    await session.dispose();
  });
});
