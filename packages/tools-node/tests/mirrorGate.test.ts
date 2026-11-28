/**
 * The mirror switched on and off in the middle of a session.
 *
 * The promise under test is narrow and has to hold exactly: while the mirror is
 * dark nothing leaves and nothing is held in memory either, and the moment it is
 * lit the hub receives the chat from its first event — not from the next one.
 * The hub here keeps the real sequence rule, so switching on twice against a hub
 * that already holds part of the copy is exercised as it happens at sea.
 */

import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { TranscriptEvent } from "@localharness/protocol";
import { createChatStorage } from "../src/storage/chatStorage.js";
import { createMirrorGate, type MirrorGate } from "../src/mirror/mirrorGate.js";
import {
  MirrorConfigError,
  mirrorIdForTranscript,
  type MirrorSettings,
} from "../src/mirror/mirrorTarget.js";
import type { MirrorFetch, MirrorFetchInit, MirrorFetchReply } from "../src/mirror/mirrorClient.js";

const WORKSPACE = "/work/myproject";
const TOKEN = "hub-token-for-tests-0123456789abcdef";

interface Post {
  method: string;
  /** Path the request was dialled at: batches go to `/events`, deletion to the chat. */
  path: string;
  from: number | undefined;
  events: string[];
  reset: boolean;
  /** What the owner said about taking text, batch by batch. */
  acceptsInput: boolean | undefined;
}

/**
 * A hub with the store's rule: a batch must start where the copy stopped, a
 * reset replaces the copy, and what the copy holds is kept so a test can read
 * the copy itself rather than guess from a count.
 */
function fakeHub() {
  const posts: Post[] = [];
  const copy: string[] = [];
  /** What a viewer left, oldest first; the owner's read takes it and it is gone. */
  const inbox: { id: string; text: string; at: string }[] = [];
  /** Paths the owner read its mailbox at, so "never read" is checkable. */
  const reads: string[] = [];
  const fetchImpl: MirrorFetch = async (url: string, init: MirrorFetchInit): Promise<MirrorFetchReply> => {
    const method = init.method;
    const path = new URL(url).pathname;
    if (path.endsWith("/input")) {
      reads.push(path);
      const taken = inbox.splice(0, inbox.length);
      return { status: 200, text: async () => JSON.stringify({ inputs: taken }) };
    }
    if (method === "DELETE") {
      posts.push({ method, path, from: undefined, events: [], reset: false, acceptsInput: undefined });
      copy.length = 0;
      return { status: 200, text: async () => JSON.stringify({ ok: true, removed: true }) };
    }
    const body = JSON.parse(String(init.body)) as {
      from: number;
      events: { text?: string }[];
      reset?: boolean;
      acceptsInput?: boolean;
    };
    const texts = body.events.map((event) => String(event.text ?? ""));
    posts.push({
      method,
      path,
      from: body.from,
      events: texts,
      reset: body.reset === true,
      acceptsInput: body.acceptsInput,
    });
    if (body.reset === true) {
      copy.length = 0;
      copy.push(...texts);
      return { status: 200, text: async () => JSON.stringify({ ok: true, stored: copy.length }) };
    }
    if (body.from !== copy.length) {
      return {
        status: 409,
        text: async () => JSON.stringify({ error: "sequence", expected: copy.length }),
      };
    }
    copy.push(...texts);
    return { status: 200, text: async () => JSON.stringify({ ok: true, stored: copy.length }) };
  };
  return {
    posts,
    fetchImpl,
    reads: () => [...reads],
    copy: () => [...copy],
    /** Text a viewer leaves before anyone is listening: it waits in the queue. */
    leaveText: (...texts: string[]) => {
      for (const text of texts) inbox.push({ id: `in-${inbox.length + 1}`, text, at: "2026-11-23T11:00:00Z" });
    },
    get pending() {
      return inbox.length;
    },
    get stored() {
      return copy.length;
    },
  };
}

function events(count: number, mark: string): TranscriptEvent[] {
  return Array.from({ length: count }, (_, index) => ({
    type: "user_message",
    seq: index,
    timestamp: `2026-11-23T10:0${index}:00Z`,
    text: `${mark} ${index}`,
  })) as unknown as TranscriptEvent[];
}

async function sessionWith(gate: MirrorGate) {
  const dir = await mkdtemp(join(tmpdir(), "lh-mirror-gate-"));
  const storage = createChatStorage({
    transcriptsDirectory: join(dir, "chats"),
    mirror: gate.factory,
  });
  return { storage, dir };
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Enabling pointed at the fake hub: a test that forgot this would dial a host that is not there. */
function toHub(hub: { fetchImpl: MirrorFetch }): MirrorSettings {
  return {
    hubUrl: "http://hub.local:4317",
    token: TOKEN,
    host: "laptop",
    flushDelayMs: 5,
    fetchImpl: hub.fetchImpl,
  };
}

describe("the mirror gate", () => {
  it("sends nothing while the mirror is off, and still writes the chat", async () => {
    const hub = fakeHub();
    const gate = createMirrorGate();
    const { storage } = await sessionWith(gate);
    const rec = storage.openWriter(WORKSPACE);
    for (const event of events(3, "dark")) rec.listener(event);
    await rec.flush();
    await wait(40);

    expect(hub.posts).toHaveLength(0);
    expect(gate.enabled).toBe(false);
    // Off for the mirror, untouched as a transcript: the chat is on disk whole.
    const raw = await readFile(rec.filePath, "utf8");
    expect(raw).toContain("dark 0");
    expect(raw).toContain("dark 2");
  });

  it("switching on mid-chat carries the whole chat, from its first event", async () => {
    const hub = fakeHub();
    const gate = createMirrorGate();
    const { storage } = await sessionWith(gate);
    const rec = storage.openWriter(WORKSPACE);
    for (const event of events(3, "before")) rec.listener(event);
    await rec.flush();

    gate.enable(toHub(hub));
    await wait(60);

    expect(gate.enabled).toBe(true);
    expect(hub.posts).toHaveLength(1);
    expect(hub.posts[0]?.from).toBe(0);
    expect(hub.posts[0]?.events).toEqual(["before 0", "before 1", "before 2"]);
    // Batches land on the copy's `/events`, never on the chat path itself.
    expect(hub.posts[0]?.path).toMatch(/^\/api\/mirror\/[^/]+\/events$/u);

    // And the turns made after the switch keep going, in order.
    for (const event of events(2, "after")) rec.listener(event);
    await wait(60);
    expect(hub.posts.flatMap((post) => post.events)).toEqual([
      "before 0",
      "before 1",
      "before 2",
      "after 0",
      "after 1",
    ]);
  });

  it("off then on again does not duplicate what the hub already holds", async () => {
    const hub = fakeHub();
    const gate = createMirrorGate();
    const { storage } = await sessionWith(gate);
    const rec = storage.openWriter(WORKSPACE);

    gate.enable(toHub(hub));
    for (const event of events(2, "firstround")) rec.listener(event);
    await wait(60);
    const afterFirst = hub.stored;

    await gate.disable();
    for (const event of events(2, "indark")) rec.listener(event);
    await wait(40);
    expect(hub.stored).toBe(afterFirst); // nothing left while dark

    gate.enable(toHub(hub));
    // The fresh client is told "I am at 2" and comes back after its retry delay,
    // which is the client's own 500 ms: waiting less would only prove nothing yet.
    await wait(900);

    // What matters is the copy on the hub: the whole chat, in order, no repeats.
    expect(hub.copy()).toEqual(["firstround 0", "firstround 1", "indark 0", "indark 1"]);
    // The client minted by the second enabling starts from zero, the hub refuses
    // that and names 2, and the client comes back with only what was missing.
    const lastPost = hub.posts.at(-1);
    expect(lastPost?.from).toBe(2);
    expect(lastPost?.events).toEqual(["indark 0", "indark 1"]);
  });

  it("a chat discarded while dark still asks the hub to drop its copy", async () => {
    const hub = fakeHub();
    const gate = createMirrorGate();
    const { storage } = await sessionWith(gate);
    const rec = storage.openWriter(WORKSPACE);

    gate.enable(toHub(hub));
    for (const event of events(2, "todelete")) rec.listener(event);
    await wait(60);
    await gate.disable();

    await rec.discard();
    const deleted = hub.posts.filter((post) => post.method === "DELETE");
    expect(deleted).toHaveLength(1);
    // Deletion is asked for on the chat path, without the `/events` suffix.
    expect(deleted[0]?.path).toMatch(/^\/api\/mirror\/[^/]+$/u);
  });

  it("refuses a hub that is not http and leaves the session as it was", async () => {
    const hub = fakeHub();
    const gate = createMirrorGate();
    const { storage } = await sessionWith(gate);
    const rec = storage.openWriter(WORKSPACE);

    expect(() =>
      gate.enable({ hubUrl: "ftp://hub.local", token: TOKEN, host: "laptop", fetchImpl: hub.fetchImpl }),
    ).toThrow(MirrorConfigError);
    expect(gate.enabled).toBe(false);

    for (const event of events(2, "still")) rec.listener(event);
    await wait(40);
    expect(hub.posts).toHaveLength(0);
  });

  it("hands the viewer's text to the host that switched the gate on, with the chat's id", async () => {
    const hub = fakeHub();
    hub.leaveText("pick it up from the phone");
    const gate = createMirrorGate();
    const { storage } = await sessionWith(gate);
    const rec = storage.openWriter(WORKSPACE);
    const received: { texts: string[]; chatId: string }[] = [];

    // While the gate is dark there is no client to read a mailbox, so a message
    // left before the switch stays on the hub instead of vanishing.
    for (const event of events(1, "dark")) rec.listener(event);
    await wait(40);
    expect(hub.reads()).toHaveLength(0);

    gate.enable({
      ...toHub(hub),
      onInput: (items, chatId) => received.push({ texts: items.map((item) => item.text), chatId }),
    });
    for (const event of events(1, "lit")) rec.listener(event);
    await wait(80);

    expect(received.flatMap((entry) => entry.texts)).toEqual(["pick it up from the phone"]);
    // The id is the copy's, so a session mirroring several chats knows which one
    // the text belongs to.
    expect(received[0]?.chatId).toBe(mirrorIdForTranscript(rec.filePath));
    expect(hub.pending).toBe(0);
    expect(hub.posts.find((post) => post.method === "POST")?.acceptsInput).toBe(true);
    await gate.disable();
  });

  it("takes the offer of text back without switching the mirror off", async () => {
    const hub = fakeHub();
    hub.leaveText("will reach nobody");
    const gate = createMirrorGate();
    const { storage } = await sessionWith(gate);
    const rec = storage.openWriter(WORKSPACE);
    const received: string[] = [];
    let accepts = false;

    gate.enable({
      ...toHub(hub),
      onInput: (items) => received.push(...items.map((item) => item.text)),
      acceptsInput: () => accepts,
    });
    for (const event of events(1, "mirrored")) rec.listener(event);
    await wait(80);

    // The copy keeps going, the mailbox stays shut: no read, and the hub is told no.
    expect(hub.copy()).toEqual(["mirrored 0"]);
    expect(hub.reads()).toHaveLength(0);
    expect(hub.posts.find((post) => post.method === "POST")?.acceptsInput).toBe(false);
    expect(received).toEqual([]);

    accepts = true;
    for (const event of events(1, "again")) rec.listener(event);
    // The dimmer is re-checked locally on the client's idle timer, not on a
    // request: this is the client's own 5 s, so a test cannot wait it out. What is
    // provable here is the flag, which every batch carries again — and the read
    // itself is the next test's subject, which nudges instead of waiting.
    await wait(80);
    expect(hub.posts.at(-1)?.acceptsInput).toBe(true);
    await gate.disable();
  });

  it("wakes every chat's client when the host reopens the mailbox", async () => {
    const hub = fakeHub();
    hub.leaveText("while it was closed");
    const gate = createMirrorGate();
    const { storage } = await sessionWith(gate);
    const first = storage.openWriter(WORKSPACE);
    const second = storage.openWriter("/work/other");
    const received: string[] = [];
    let accepts = false;

    gate.enable({
      ...toHub(hub),
      onInput: (items) => received.push(...items.map((item) => item.text)),
      acceptsInput: () => accepts,
      inputWaitMs: 20,
    });
    for (const event of events(1, "one")) first.listener(event);
    for (const event of events(1, "two")) second.listener(event);
    await wait(80);
    expect(received).toEqual([]);
    expect(hub.pending).toBe(1);

    // `/remote input on` and the `+` menu both say this: the wait becomes one round
    // trip instead of the client's idle sleep, on every chat of the session.
    accepts = true;
    gate.inputsChanged();
    await wait(120);
    expect(received).toEqual(["while it was closed"]);
    expect(hub.pending).toBe(0);
    await gate.disable();
  });

  it("reports what switching on would cover", async () => {
    const hub = fakeHub();
    const gate = createMirrorGate();
    const { storage } = await sessionWith(gate);
    storage.openWriter(WORKSPACE);
    storage.openWriter("/work/other");
    expect(gate.chats).toBe(2);
    expect(gate.hubUrl).toBe("");

    gate.enable({
      hubUrl: "http://hub.local:4317",
      token: TOKEN,
      host: "travel-laptop",
      redact: true,
      fetchImpl: hub.fetchImpl,
      flushDelayMs: 5,
    });
    expect(gate.hubUrl).toBe("http://hub.local:4317");
    expect(gate.hostLabel).toBe("travel-laptop");
    expect(gate.redact).toBe(true);
    await gate.disable();
    expect(gate.enabled).toBe(false);
    // The last hub stays readable after switching off: the UI says where the
    // copy went, not only that it is not going now.
    expect(gate.hubUrl).toBe("http://hub.local:4317");
  });
});

describe("the mirror gate letting go of clients", () => {
  /** A hub whose mailbox read is held until the client hangs up, so a live client is visible. */
  function holdingHub() {
    const hub = fakeHub();
    const held = { open: 0, aborted: 0, reads: 0 };
    const fetchImpl: MirrorFetch = (url, init) => {
      if (!new URL(url).pathname.endsWith("/input")) return hub.fetchImpl(url, init);
      held.reads += 1;
      held.open += 1;
      return new Promise<MirrorFetchReply>((resolve, reject) => {
        init.signal?.addEventListener(
          "abort",
          () => {
            held.open -= 1;
            held.aborted += 1;
            reject(new Error("aborted"));
          },
          { once: true },
        );
        void resolve;
      });
    };
    return { hub, held, fetchImpl };
  }

  it("closes a chat's client when the host closes its writer, and leaves the chat out of the gate", async () => {
    const { hub, held, fetchImpl } = holdingHub();
    const gate = createMirrorGate();
    const { storage } = await sessionWith(gate);
    const first = storage.openWriter(WORKSPACE);
    gate.enable({ ...toHub(hub), fetchImpl, onInput: () => undefined });
    for (const event of events(1, "first chat")) first.listener(event);
    await wait(60);
    expect(held.open).toBe(1);

    // The host opens another chat and lets the previous one go, as the CLI and
    // the web host now do.
    const second = storage.openWriter("/work/other");
    await first.close?.();
    expect(gate.chats).toBe(1);
    expect(held.open).toBe(0);
    expect(held.aborted).toBe(1);

    // The closed chat is not woken by an enabling, and what it is handed stays here.
    const before = hub.posts.length;
    gate.enable({ ...toHub(hub), fetchImpl, onInput: () => undefined });
    first.listener(events(1, "late")[0]!);
    for (const event of events(1, "second chat")) second.listener(event);
    await wait(80);
    const after = hub.posts.slice(before).flatMap((post) => post.events);
    expect(after).toContain("second chat 0");
    expect(after.some((text) => text.startsWith("first chat") || text.startsWith("late"))).toBe(false);
    await gate.disable();
    expect(held.open).toBe(0);
  });

  it("a chat discarded while dark sends one DELETE and leaves nothing running", async () => {
    const { hub, held, fetchImpl } = holdingHub();
    const logs: string[] = [];
    const gate = createMirrorGate();
    const { storage } = await sessionWith(gate);
    const rec = storage.openWriter(WORKSPACE);
    gate.enable({ ...toHub(hub), fetchImpl, onInput: () => undefined, log: (line) => logs.push(line) });
    for (const event of events(1, "todelete")) rec.listener(event);
    await wait(60);
    await gate.disable();
    const readsBefore = held.reads;
    const logsBefore = logs.length;

    await rec.discard();
    await wait(80);
    expect(hub.posts.filter((post) => post.method === "DELETE")).toHaveLength(1);
    // No client was left behind: no mailbox read, nothing held open, and no line
    // saying the chat is mirrored while the mirror is off.
    expect(held.reads).toBe(readsBefore);
    expect(held.open).toBe(0);
    expect(logs.slice(logsBefore).some((line) => line.includes("mirrored to"))).toBe(false);
  });

  it("enabling twice closes the clients of the first enabling", async () => {
    const { hub, held, fetchImpl } = holdingHub();
    const gate = createMirrorGate();
    const { storage } = await sessionWith(gate);
    const rec = storage.openWriter(WORKSPACE);
    gate.enable({ ...toHub(hub), fetchImpl, onInput: () => undefined });
    for (const event of events(1, "first")) rec.listener(event);
    await wait(60);
    expect(held.open).toBe(1);

    gate.enable({ ...toHub(hub), fetchImpl, onInput: () => undefined });
    await wait(60);
    // The first client hung up its held read; only the new one is reading.
    expect(held.aborted).toBe(1);
    expect(held.open).toBe(1);
    expect(hub.copy()).toEqual(["first 0"]);
    await gate.disable();
    expect(held.open).toBe(0);
  });
});

describe("a resumed chat with the mirror lit", () => {
  it("continues the copy the hub holds instead of replacing it", async () => {
    const hub = fakeHub();
    const gate = createMirrorGate();
    const { storage } = await sessionWith(gate);
    gate.enable(toHub(hub));
    const first = storage.openWriter(WORKSPACE);
    for (const event of events(5, "earlier")) first.listener(event);
    await first.flush();
    await wait(60);
    expect(hub.stored).toBe(5);
    await first.close?.();

    // The same chat opened again — `/resume` in the CLI, a new window in VS
    // Code — with its five events read back from disk.
    const resumed = storage.openWriter(WORKSPACE, { path: first.filePath, events: [...first.events] });
    for (const event of events(2, "later")) resumed.listener(event);
    // The new client starts at 0, the hub names 5, the client continues from
    // there after its own retry delay (500 ms).
    await wait(900);
    expect(hub.copy()).toEqual([
      "earlier 0",
      "earlier 1",
      "earlier 2",
      "earlier 3",
      "earlier 4",
      "later 0",
      "later 1",
    ]);
    expect(hub.posts.some((post) => post.reset)).toBe(false);
    await gate.disable();
  });

  it("carries a chat moved across a profile switch, held events and all, without a reset", async () => {
    const hub = fakeHub();
    const gate = createMirrorGate();
    const { storage } = await sessionWith(gate);
    gate.enable(toHub(hub));
    const before = storage.openWriter(WORKSPACE);
    for (const event of events(3, "kept")) before.listener(event);
    await before.flush();
    await wait(60);
    expect(hub.stored).toBe(3);

    // VS Code's profile switch: a new session on the same file, from memory,
    // with two events the file does not hold yet (recording was paused), and the
    // previous session closed after the new one opened.
    const carried = [...before.events, ...events(2, "held")];
    const after = storage.openWriter(WORKSPACE, {
      path: before.filePath,
      events: carried,
      written: 3,
      recording: false,
    });
    await before.close?.();
    after.start();
    await wait(900);
    expect(hub.copy()).toEqual(["kept 0", "kept 1", "kept 2", "held 0", "held 1"]);
    expect(hub.posts.some((post) => post.reset)).toBe(false);
    await gate.disable();
  });
});
