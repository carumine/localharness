import { describe, expect, it, vi } from "vitest";
import type { TranscriptEvent } from "@localharness/protocol";
import {
  ChatNavigationController,
  type ChatNavigationHost,
  type ChatNavigationStore,
  type ChatSessionHandle,
} from "../src/view/chatNavigation.js";
import type { ResumedChat } from "../src/chat/session.js";

function event(seq: number): TranscriptEvent {
  return {
    type: "user_message",
    text: `message ${seq}`,
    seq,
    timestamp: "2026-08-21T09:00:00.000Z",
  } as TranscriptEvent;
}

interface FakeSession extends ChatSessionHandle {
  disposeCalls: number;
  flushCalls: number;
}

function fakeSession(
  options: {
    busy?: boolean;
    readOnly?: boolean;
    transcriptPath?: string;
  } = {},
): FakeSession {
  const session: FakeSession = {
    busy: options.busy ?? false,
    queuedMessageCount: 0,
    readOnly: options.readOnly ?? false,
    transcriptPath:
      options.transcriptPath ?? "/transcripts/current-ws.jsonl",
    disposeCalls: 0,
    flushCalls: 0,
    flush: async () => {
      session.flushCalls += 1;
    },
    dispose: async () => {
      session.disposeCalls += 1;
    },
  };
  return session;
}

/** Recorded calls the host contract received from the controller. */
interface HostHarness {
  host: ChatNavigationHost;
  session: ChatSessionHandle | undefined;
  posted: unknown[];
  infos: string[];
  errors: string[];
  replacements: Array<ResumedChat | undefined>;
  profileStatePosts: number;
  /** How often the controller told the view what the chat on screen is. */
  chatStatePosts: number;
  /** Message types in the order the view was told them, `chat_state` included. */
  order: string[];
  sessions: ChatSessionHandle[];
  replayed: ChatSessionHandle[];
}

function makeHarness(
  options: {
    session?: ChatSessionHandle;
    ready?: boolean;
    profileSwitching?: boolean;
    workspaceRoot?: string | undefined;
    replacementSession?: ChatSessionHandle;
    adoptChatProfile?: (
      events: readonly TranscriptEvent[],
    ) => Promise<boolean>;
  } = {},
): HostHarness {
  const harness: HostHarness = {
    host: undefined as unknown as ChatNavigationHost,
    session: options.session,
    posted: [],
    infos: [],
    errors: [],
    replacements: [],
    profileStatePosts: 0,
    chatStatePosts: 0,
    order: [],
    sessions: options.session ? [options.session] : [],
    replayed: [],
  };
  harness.host = {
    workspaceRoot: () =>
      "workspaceRoot" in options ? options.workspaceRoot : "/ws",
    isReady: () => options.ready ?? true,
    session: () => harness.session,
    sessions: () => harness.sessions,
    sessionByPath: (filePath) =>
      harness.sessions.find((session) => session.transcriptPath === filePath),
    profileSwitching: () => options.profileSwitching ?? false,
    replaceSession: (resume) => {
      harness.replacements.push(resume);
      harness.session = options.replacementSession ?? fakeSession();
      harness.sessions.push(harness.session);
      return harness.session;
    },
    activateSession: (session) => {
      harness.session = session;
    },
    replaySession: (session) => {
      harness.replayed.push(session);
    },
    removeSession: async (session) => {
      await session.dispose();
      harness.sessions = harness.sessions.filter((candidate) => candidate !== session);
      if (harness.session === session) harness.session = undefined;
    },
    chatActivity: (filePath) => {
      const session = harness.sessions.find((candidate) => candidate.transcriptPath === filePath);
      return session
        ? {
            busy: session.busy,
            queuedMessageCount: session.queuedMessageCount,
            unread: false,
            attention: false,
          }
        : undefined;
    },
    backgroundActivity: () => ({ running: 0, unread: 0, attention: 0, total: 0 }),
    post: (message) => {
      harness.posted.push(message);
      harness.order.push((message as { type?: string })?.type ?? "?");
    },
    notifyInfo: (text) => void harness.infos.push(text),
    notifyError: (text) => void harness.errors.push(text),
    adoptChatProfile: options.adoptChatProfile ?? (async () => true),
    postProfileState: () => {
      harness.profileStatePosts += 1;
    },
    postChatState: () => {
      harness.chatStatePosts += 1;
      harness.order.push("chat_state");
    },
  };
  return harness;
}

function makeStore(overrides: Partial<ChatNavigationStore> = {}): {
  store: ChatNavigationStore;
  deleteCalls: Array<[string, string]>;
} {
  const deleteCalls: Array<[string, string]> = [];
  const store: ChatNavigationStore = {
    resolvePath: (_workspaceRoot, id) => `/transcripts/${id}`,
    readEvents: async () => [],
    list: async () => [],
    delete: async (workspaceRoot, id) => {
      deleteCalls.push([workspaceRoot, id]);
    },
    ...overrides,
  };
  return { store, deleteCalls };
}

const SWITCH_WAIT = "LocalHarness: wait for the model switch to finish.";
const READ_ONLY_REASON =
  "Legacy advisor chats are read-only audit records; continue in the linked source chat.";

describe("ChatNavigationController", () => {
  describe("openChat", () => {
    it("replays stored events and reseeds the session", async () => {
      const current = fakeSession();
      const harness = makeHarness({ session: current });
      const events = [event(0), event(1)];
      const readEvents = vi.fn(async () => events);
      const { store } = makeStore({ readEvents });

      await new ChatNavigationController(harness.host, store).openChat(
        "other-ws.jsonl",
      );

      expect(readEvents).toHaveBeenCalledWith("/transcripts/other-ws.jsonl");
      expect(current.disposeCalls).toBe(0);
      expect(harness.replacements).toEqual([
        { filePath: "/transcripts/other-ws.jsonl", events },
      ]);
      expect(harness.posted).toEqual([
        { type: "chat_reset" },
        { type: "event", event: events[0] },
        { type: "event", event: events[1] },
        { type: "chat_mode", readOnly: false, reason: undefined },
      ]);
      expect(harness.profileStatePosts).toBe(1);
    });

    it("marks legacy advisor chats read-only", async () => {
      const harness = makeHarness({
        session: fakeSession(),
        replacementSession: fakeSession({ readOnly: true }),
      });
      const { store } = makeStore();

      await new ChatNavigationController(harness.host, store).openChat(
        "legacy-ws.jsonl",
      );

      expect(harness.posted).toContainEqual({
        type: "chat_mode",
        readOnly: true,
        reason: READ_ONLY_REASON,
      });
    });

    it("ignores the chat already on screen", async () => {
      const current = fakeSession();
      const harness = makeHarness({ session: current });
      const readEvents = vi.fn(async () => []);
      const { store } = makeStore({ readEvents });

      await new ChatNavigationController(harness.host, store).openChat(
        "current-ws.jsonl",
      );

      expect(readEvents).not.toHaveBeenCalled();
      expect(current.disposeCalls).toBe(0);
      expect(harness.replacements).toEqual([]);
      expect(harness.posted).toEqual([]);
    });

    it("reactivates a live background chat without rebuilding it", async () => {
      const current = fakeSession();
      const other = fakeSession({ transcriptPath: "/transcripts/other-ws.jsonl", busy: true });
      const harness = makeHarness({ session: current });
      harness.sessions.push(other);
      const readEvents = vi.fn(async () => []);
      const { store } = makeStore({ readEvents });

      await new ChatNavigationController(harness.host, store).openChat(
        "other-ws.jsonl",
      );

      expect(readEvents).not.toHaveBeenCalled();
      expect(harness.session).toBe(other);
      expect(harness.replayed).toEqual([other]);
      expect(current.disposeCalls).toBe(0);
      expect(harness.posted).toEqual([
        { type: "chat_reset" },
        { type: "chat_mode", readOnly: false, reason: undefined },
      ]);
    });

    it("refuses ids the store cannot resolve", async () => {
      const harness = makeHarness({ session: fakeSession() });
      const readEvents = vi.fn(async () => []);
      const { store } = makeStore({
        readEvents,
        resolvePath: () => {
          throw new Error("not a chat transcript of this workspace: ../evil");
        },
      });

      await new ChatNavigationController(harness.host, store).openChat(
        "../evil",
      );

      expect(readEvents).not.toHaveBeenCalled();
      expect(harness.replacements).toEqual([]);
      expect(harness.posted).toEqual([]);
    });

    it("reports a storage error without retiring the current session", async () => {
      const current = fakeSession();
      const harness = makeHarness({ session: current });
      const { store } = makeStore({
        readEvents: async () => {
          throw new Error("EIO");
        },
      });

      await new ChatNavigationController(harness.host, store).openChat(
        "other-ws.jsonl",
      );

      expect(harness.errors).toEqual([
        "LocalHarness: could not open chat: Error: EIO",
      ]);
      expect(current.disposeCalls).toBe(0);
      expect(harness.replacements).toEqual([]);
      expect(harness.posted).toEqual([]);
    });

    it("aborts when the stored profile cannot be adopted", async () => {
      const current = fakeSession();
      const harness = makeHarness({
        session: current,
        adoptChatProfile: async () => false,
      });
      const { store } = makeStore();

      await new ChatNavigationController(harness.host, store).openChat(
        "other-ws.jsonl",
      );

      expect(current.disposeCalls).toBe(0);
      expect(harness.replacements).toEqual([]);
      expect(harness.posted).toEqual([]);
    });

    it("opens another chat while the current turn keeps running", async () => {
      const current = fakeSession({ busy: true });
      const harness = makeHarness({ session: current });
      const readEvents = vi.fn(async () => []);
      const { store } = makeStore({ readEvents });

      await new ChatNavigationController(harness.host, store).openChat(
        "other-ws.jsonl",
      );

      expect(readEvents).toHaveBeenCalledWith("/transcripts/other-ws.jsonl");
      expect(current.disposeCalls).toBe(0);
      expect(harness.replacements).toEqual([
        { filePath: "/transcripts/other-ws.jsonl", events: [] },
      ]);
      expect(harness.infos).toEqual([]);
    });

    it("does nothing before the view is ready", async () => {
      const harness = makeHarness({ ready: false });
      const readEvents = vi.fn(async () => []);
      const { store } = makeStore({ readEvents });

      await new ChatNavigationController(harness.host, store).openChat(
        "other-ws.jsonl",
      );

      expect(readEvents).not.toHaveBeenCalled();
      expect(harness.posted).toEqual([]);
    });
  });

  describe("startNewChat", () => {
    it("keeps the current session alive and resets the webview", async () => {
      const current = fakeSession();
      const harness = makeHarness({ session: current });
      const { store } = makeStore();

      await new ChatNavigationController(harness.host, store).startNewChat();

      expect(current.disposeCalls).toBe(0);
      expect(harness.replacements).toEqual([undefined]);
      expect(harness.posted).toEqual([
        { type: "chat_reset" },
        { type: "chat_mode", readOnly: false },
      ]);
      expect(harness.profileStatePosts).toBe(1);
    });

    it("starts another chat while the current turn keeps running", async () => {
      const current = fakeSession({ busy: true });
      const harness = makeHarness({ session: current });
      const { store } = makeStore();

      await new ChatNavigationController(harness.host, store).startNewChat();

      expect(current.disposeCalls).toBe(0);
      expect(harness.replacements).toEqual([undefined]);
      expect(harness.posted).toEqual([
        { type: "chat_reset" },
        { type: "chat_mode", readOnly: false },
      ]);
      expect(harness.infos).toEqual([]);
    });

    it("waits for a profile switch", async () => {
      const current = fakeSession();
      const harness = makeHarness({
        session: current,
        profileSwitching: true,
      });
      const { store } = makeStore();

      await new ChatNavigationController(harness.host, store).startNewChat();

      expect(current.disposeCalls).toBe(0);
      expect(harness.replacements).toEqual([]);
      expect(harness.infos).toEqual([SWITCH_WAIT]);
    });
  });

  describe("deleteChat", () => {
    it("keeps the session when deleting a non-active chat", async () => {
      const current = fakeSession();
      const harness = makeHarness({ session: current });
      const { store, deleteCalls } = makeStore();

      await new ChatNavigationController(harness.host, store).deleteChat(
        "other-ws.jsonl",
      );

      expect(deleteCalls).toEqual([["/ws", "other-ws.jsonl"]]);
      expect(current.disposeCalls).toBe(0);
      expect(harness.replacements).toEqual([]);
      // The refreshed list still reaches the webview.
      expect(harness.posted.some(
        (message) => (message as { type?: string }).type === "chat_list",
      )).toBe(true);
    });

    it("retires the active session and lands on a fresh chat", async () => {
      const current = fakeSession();
      const harness = makeHarness({ session: current });
      const { store, deleteCalls } = makeStore();

      await new ChatNavigationController(harness.host, store).deleteChat(
        "current-ws.jsonl",
      );

      expect(current.disposeCalls).toBe(1);
      expect(deleteCalls).toEqual([["/ws", "current-ws.jsonl"]]);
      expect(harness.replacements).toEqual([undefined]);
      expect(harness.posted[0]).toEqual({ type: "chat_reset" });
    });

    it("waits for an in-flight turn before deleting the active chat", async () => {
      const current = fakeSession({ busy: true });
      const harness = makeHarness({ session: current });
      const { store, deleteCalls } = makeStore();

      await new ChatNavigationController(harness.host, store).deleteChat(
        "current-ws.jsonl",
      );

      expect(deleteCalls).toEqual([]);
      expect(current.disposeCalls).toBe(0);
      expect(harness.replacements).toEqual([]);
      expect(harness.infos).toEqual([
        "LocalHarness: stop or wait for that chat before deleting it.",
      ]);
    });

    it("reports a storage error and still refreshes the list", async () => {
      const harness = makeHarness({ session: fakeSession() });
      const { store } = makeStore({
        delete: async () => {
          throw new Error("EBUSY");
        },
      });

      await new ChatNavigationController(harness.host, store).deleteChat(
        "other-ws.jsonl",
      );

      expect(harness.errors).toEqual([
        "LocalHarness: could not delete chat: Error: EBUSY",
      ]);
      expect(harness.posted.some(
        (message) => (message as { type?: string }).type === "chat_list",
      )).toBe(true);
    });
  });

  describe("the starting page", () => {
    it("is announced after a new chat", async () => {
      const harness = makeHarness({ session: fakeSession() });
      const { store } = makeStore();

      await new ChatNavigationController(harness.host, store).startNewChat();

      expect(harness.order).toEqual(["chat_reset", "chat_mode", "chat_state"]);
    });

    it("is announced only after a reopened chat has been replayed", async () => {
      const harness = makeHarness({ session: fakeSession() });
      const events = [event(0), event(1)];
      const { store } = makeStore({ readEvents: async () => events });

      await new ChatNavigationController(harness.host, store).openChat(
        "other-ws.jsonl",
      );

      // The state arrives last on purpose: a view that went to the starting
      // page on `chat_reset` alone would flash it over the history being
      // redrawn a moment later.
      expect(harness.order).toEqual([
        "chat_reset",
        "event",
        "event",
        "chat_mode",
        "chat_state",
      ]);
    });

    it("is announced when deleting the chat on screen lands on a fresh one", async () => {
      const harness = makeHarness({ session: fakeSession() });
      const { store } = makeStore();

      await new ChatNavigationController(harness.host, store).deleteChat(
        "current-ws.jsonl",
      );

      expect(harness.order.slice(0, 2)).toEqual(["chat_reset", "chat_state"]);
    });

    it("is not announced when the navigation is refused", async () => {
      const harness = makeHarness({
        session: fakeSession(),
        profileSwitching: true,
      });
      const { store } = makeStore();

      await new ChatNavigationController(harness.host, store).startNewChat();

      expect(harness.chatStatePosts).toBe(0);
      expect(harness.order).toEqual([]);
    });
  });

  describe("postChatList", () => {
    it("flushes the live session and marks the active chat", async () => {
      const current = fakeSession();
      const harness = makeHarness({ session: current });
      const { store } = makeStore({
        list: async () => [
          {
            id: "current-ws.jsonl",
            filePath: "/transcripts/current-ws.jsonl",
            title: "Current",
            lastModified: "2026-08-21T10:00:00.000Z",
          },
          {
            id: "older-ws.jsonl",
            filePath: "/transcripts/older-ws.jsonl",
            title: "Older",
            lastModified: "2026-08-20T10:00:00.000Z",
          },
        ],
      });

      await new ChatNavigationController(harness.host, store).postChatList();

      expect(current.flushCalls).toBe(1);
      expect(harness.posted).toEqual([
        {
          type: "chat_list",
          chats: [
            {
              id: "current-ws.jsonl",
              title: "Current",
              lastModified: "2026-08-21T10:00:00.000Z",
              active: true,
              busy: false,
              queuedMessageCount: 0,
              unread: false,
              attention: false,
            },
            {
              id: "older-ws.jsonl",
              title: "Older",
              lastModified: "2026-08-20T10:00:00.000Z",
              active: false,
            },
          ],
          background: { running: 0, unread: 0, attention: 0, total: 0 },
        },
      ]);
    });

    it("does nothing without a workspace root", async () => {
      const harness = makeHarness({ workspaceRoot: undefined });
      const list = vi.fn(async () => []);
      const { store } = makeStore({ list });

      await new ChatNavigationController(harness.host, store).postChatList();

      expect(list).not.toHaveBeenCalled();
      expect(harness.posted).toEqual([]);
    });

    it("reports a storage error instead of rejecting", async () => {
      const harness = makeHarness({ session: fakeSession() });
      const { store } = makeStore({
        list: async () => {
          throw new Error("EIO");
        },
      });

      await new ChatNavigationController(harness.host, store).postChatList();

      expect(harness.errors).toEqual([
        "LocalHarness: could not list chats: Error: EIO",
      ]);
      expect(harness.posted).toEqual([]);
    });
  });
});
