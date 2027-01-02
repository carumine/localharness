import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG, type LocalHarnessConfig } from "@localharness/core";
import type { TranscriptEvent } from "@localharness/protocol";
import { createChatStorage, type ChatStorage } from "@localharness/tools-node";
import { startFakeProvider } from "../../../test/fake-provider/server.mjs";
import { callTool, say } from "../../../test/fake-provider/scripts.mjs";
import { ChatSession } from "../src/chat/session.js";

let root: string;
let transcripts: string;
let workspaceRoot: string;
let storage: ChatStorage;
let config: LocalHarnessConfig;
let provider: { apiBase: string; close(): Promise<void> };
let session: ChatSession | undefined;
let onFirstChatRequest: (() => void) | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lh-vscode-during-turn-"));
  transcripts = join(root, "transcripts");
  workspaceRoot = join(root, "workspace");
  await mkdir(transcripts, { recursive: true });
  await mkdir(workspaceRoot, { recursive: true });
  storage = createChatStorage({
    transcriptsDirectory: transcripts,
    runsDirectory: join(root, "runs"),
  });
  let queued = false;
  onFirstChatRequest = undefined;
  provider = (await startFakeProvider({
    model: "fake-model",
    turns: [callTool("list_directory", { path: "." }), say("done"), say("after")],
    onRequest: (request: { method?: string; path?: string }) => {
      if (
        !queued &&
        request.method === "POST" &&
        request.path === "/v1/chat/completions"
      ) {
        queued = true;
        // The first request is recorded before its response is streamed. The
        // session is busy here, so this takes the same queue path as the UI.
        onFirstChatRequest?.();
      }
    },
  })) as typeof provider;
  config = {
    ...DEFAULT_CONFIG,
    model: { ...DEFAULT_CONFIG.model, apiBase: provider.apiBase, model: "fake-model" },
  };
});

afterEach(async () => {
  await session?.dispose();
  session = undefined;
  await provider?.close();
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function newSession(
  deliver: (message: unknown) => boolean,
  resume?: { filePath: string; events: TranscriptEvent[]; written: number },
): ChatSession {
  return new ChatSession(
    deliver,
    workspaceRoot,
    config,
    "test-profile",
    undefined,
    { systemMessage: "Test prompt." },
    resume,
    [],
    undefined,
    undefined,
    storage,
  );
}

function duringTurnMessages(events: readonly TranscriptEvent[]): TranscriptEvent[] {
  return events.filter(
    (event) => event.type === "user_message" && event.text === "follow up",
  );
}

describe("VS Code during-turn delivery", () => {
  it("shows a queued message once live and once when the chat reopens", async () => {
    onFirstChatRequest = () => {
      void session?.handleUserMessage("follow up");
    };
    const posted: unknown[] = [];
    session = newSession((message) => {
      posted.push(message);
      return true;
    });
    session.start();
    await session.handleUserMessage("start");
    await session.flush();

    const liveMessages = posted.filter((message) => {
      if (message === null || typeof message !== "object") return false;
      const record = message as { type?: string; event?: TranscriptEvent };
      return record.type === "event" && duringTurnMessages([record.event!]).length === 1;
    });
    expect(liveMessages).toHaveLength(1);
    const turnDone = posted.filter(
      (message) => message !== null && typeof message === "object" &&
        (message as { type?: string }).type === "turn_done",
    );
    expect(turnDone).toHaveLength(1);
    expect(posted.indexOf(liveMessages[0]!)).toBeLessThan(posted.indexOf(turnDone[0]!));

    const events = session.chatEvents().events;
    expect(duringTurnMessages(events)).toHaveLength(1);
    expect(duringTurnMessages(events)[0]).toMatchObject({ duringTurn: true });
    const filePath = session.transcriptPath;
    await session.dispose();
    session = undefined;

    const reopened = newSession(() => true, {
      filePath,
      events,
      written: events.length,
    });
    session = reopened;
    expect(duringTurnMessages(reopened.chatEvents().events)).toHaveLength(1);
  });

  it("releases the messages after a queued command", async () => {
    onFirstChatRequest = () => {
      void session?.handleUserMessage("/status");
      void session?.handleUserMessage("after");
    };
    const posted: unknown[] = [];
    session = newSession((message) => {
      posted.push(message);
      return true;
    });
    session.start();
    await session.handleUserMessage("start");

    await vi.waitFor(() => {
      const events = session?.chatEvents().events ?? [];
      expect(events.some((event) => event.type === "user_message" && event.text === "after")).toBe(true);
      expect(session?.queuedMessageCount).toBe(0);
      expect(session?.busy).toBe(false);
    });
    expect(posted.filter((message) => {
      if (message === null || typeof message !== "object") return false;
      const record = message as { type?: string; title?: string };
      return record.type === "command_output" && record.title === "Status";
    })).toHaveLength(1);
  });

  it("leaves the following messages for navigation after /new", async () => {
    onFirstChatRequest = () => {
      void session?.handleUserMessage("/new");
      void session?.handleUserMessage("after");
    };
    const posted: unknown[] = [];
    session = newSession((message) => {
      posted.push(message);
      return true;
    });
    session.start();
    await session.handleUserMessage("start");

    await vi.waitFor(() => {
      expect(posted.some((message) => {
        if (message === null || typeof message !== "object") return false;
        const record = message as { type?: string; action?: string };
        return record.type === "command_action" && record.action === "new_chat";
      })).toBe(true);
      expect(session?.queuedMessageCount).toBe(1);
      expect(session?.busy).toBe(false);
    });
    expect(session?.chatEvents().events.some(
      (event) => event.type === "user_message" && event.text === "after",
    )).toBe(false);
  });
});
