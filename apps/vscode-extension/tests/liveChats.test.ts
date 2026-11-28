import { describe, expect, it } from "vitest";
import { LiveChats, type LiveChatSession } from "../src/chat/liveChats.js";

interface FakeSession extends LiveChatSession {
  transcriptPath: string;
  busy: boolean;
  queuedMessageCount: number;
  disposed: number;
}

function session(path: string): FakeSession {
  const value: FakeSession = {
    transcriptPath: path,
    busy: false,
    queuedMessageCount: 0,
    disposed: 0,
    dispose: async () => {
      value.disposed += 1;
    },
  };
  return value;
}

describe("LiveChats", () => {
  it("routes only the active chat while the previous one keeps running", () => {
    const pool = new LiveChats<FakeSession, string>();
    const first = session("first.jsonl");
    const second = session("second.jsonl");
    pool.register(first, { profileName: "a", config: "a" });
    pool.register(second, { profileName: "b", config: "b" });
    pool.activate(first);
    first.busy = true;

    expect(pool.record(first, { type: "delta", text: "one" }).deliver).toBe(true);
    pool.activate(second);
    expect(pool.record(first, { type: "delta", text: "two" })).toMatchObject({
      deliver: false,
      activityChanged: true,
    });
    expect(pool.backgroundActivity()).toEqual({ running: 1, unread: 1, attention: 0, total: 1 });
    expect(pool.activate(first)).toEqual([
      { type: "delta", text: "one" },
      { type: "delta", text: "two" },
    ]);
  });

  it("retains pending decisions and clears attention when they resolve", () => {
    const pool = new LiveChats<FakeSession, string>();
    const first = session("first.jsonl");
    const second = session("second.jsonl");
    pool.register(first, { profileName: "a", config: "a" });
    pool.register(second, { profileName: "b", config: "b" });
    pool.activate(second);

    pool.record(first, { type: "approval_requested", approvalId: "call-1" });
    expect(pool.activity("first.jsonl")).toMatchObject({ attention: true, unread: true });
    pool.record(first, { type: "approval_resolved", approvalId: "call-1" });
    expect(pool.activity("first.jsonl")).toMatchObject({ attention: false, unread: true });
  });

  it("counts a running background chat before it has unread output", () => {
    const pool = new LiveChats<FakeSession, string>();
    const first = session("first.jsonl");
    const second = session("second.jsonl");
    pool.register(first, { profileName: "a", config: "a" });
    pool.register(second, { profileName: "b", config: "b" });
    pool.activate(first);
    first.busy = true;
    pool.activate(second);

    expect(pool.backgroundActivity()).toEqual({
      running: 1,
      unread: 0,
      attention: 0,
      total: 1,
    });
  });

  it("compacts completed streaming messages to the durable timeline", () => {
    const pool = new LiveChats<FakeSession, string>();
    const first = session("first.jsonl");
    pool.register(first, { profileName: "a", config: "a" }, [
      { type: "event", event: { type: "user_message" } },
    ]);
    pool.record(first, { type: "turn_started" });
    pool.record(first, { type: "delta", text: "partial" });
    pool.record(first, { type: "event", event: { type: "assistant_message" } });
    pool.record(first, { type: "turn_done" });

    expect(pool.activate(first)).toEqual([
      { type: "event", event: { type: "user_message" } },
      { type: "event", event: { type: "assistant_message" } },
    ]);
  });

  it("disposes every foreground and background session", async () => {
    const pool = new LiveChats<FakeSession, string>();
    const first = session("first.jsonl");
    const second = session("second.jsonl");
    pool.register(first, { profileName: "a", config: "a" });
    pool.register(second, { profileName: "b", config: "b" });

    await pool.disposeAll();

    expect(first.disposed).toBe(1);
    expect(second.disposed).toBe(1);
    expect(pool.entries()).toEqual([]);
  });
});
