import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LineCodec } from "@localharness/tools-node";
import {
  MIRROR_HOST_MAX_CHARS,
  MIRROR_INPUT_MAX_CHARS,
  MIRROR_INPUT_MAX_ITEMS,
  MIRROR_PROFILE_MAX_CHARS,
  MIRROR_WORKSPACE_MAX_CHARS,
  MirrorStore,
} from "../src/host/mirrorStore.js";

/** A codec that hides the record behind a header, like the encrypted one does. */
function wrappingCodec(): LineCodec {
  return {
    header: () => JSON.stringify({ segment: 1 }),
    encode: (line) => JSON.stringify({ e: Buffer.from(line, "utf8").toString("base64") }),
    decoder: () => {
      return (line) => {
        const record = JSON.parse(line) as { segment?: number; e?: string };
        if (record.segment === 1) return undefined;
        return record.e === undefined ? undefined : Buffer.from(record.e, "base64").toString("utf8");
      };
    },
  };
}

const ORIGIN = { host: "laptop", workspace: "/home/user/work/app", profile: "local-model" };

function event(text: string): { type: string; text: string } {
  return { type: "user_message", text };
}

describe("mirror store", () => {
  let root: string;
  let clock: { now: number };
  let store: MirrorStore;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "lh-mirror-"));
    clock = { now: Date.parse("2026-11-23T10:00:00.000Z") };
    store = new MirrorStore({ directory: join(root, "web-mirror"), now: () => clock.now });
  });

  afterEach(async () => {
    await store.close();
    await rm(root, { recursive: true, force: true });
  });

  it("takes the first batch at zero and reports how far the copy got", async () => {
    const result = await store.ingest("laptop-abc", { from: 0, events: [event("one"), event("two")], origin: ORIGIN });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.chat.stored).toBe(2);
    expect(result.chat.host).toBe("laptop");
    expect(result.chat.workspace).toBe("/home/user/work/app");
    const list = await store.list();
    expect(list.map((chat) => chat.id)).toEqual(["laptop-abc"]);
    expect((await store.read("laptop-abc")).map((item) => (item as { text: string }).text)).toEqual(["one", "two"]);
  });

  it("labels a copy by the first words its user typed, and keeps that label", async () => {
    await store.ingest("laptop-abc", { from: 0, events: [{ type: "assistant_text", text: "not a question" }], origin: ORIGIN });
    expect((await store.get("laptop-abc"))?.title).toBe("");
    await store.ingest("laptop-abc", { from: 1, events: [event("  Rewrite this module  "), event("again")] });
    expect((await store.get("laptop-abc"))?.title).toBe("Rewrite this module");
    // A later message does not retitle the copy, and the label survives a restart.
    await store.ingest("laptop-abc", { from: 3, events: [event("another subject")] });
    const reopened = new MirrorStore({ directory: join(root, "web-mirror"), now: () => clock.now });
    expect((await reopened.get("laptop-abc"))?.title).toBe("Rewrite this module");
  });

  it("keeps a long label short enough to be a row, not a quote", async () => {
    await store.ingest("laptop-abc", { from: 0, events: [event(Array(40).fill("lengthy").join(" "))] });
    const title = (await store.get("laptop-abc"))?.title ?? "";
    expect(title.length).toBeLessThanOrEqual(90);
    expect(title.endsWith("…")).toBe(true);
  });

  it("keeps an updated origin in the copy it holds, not only on disk", async () => {
    await store.ingest("laptop-abc", { from: 0, events: [event("one")], origin: ORIGIN });
    await store.ingest("laptop-abc", { from: 1, events: [event("two")], origin: { ...ORIGIN, host: "laptop-renamed" } });
    expect((await store.get("laptop-abc"))?.host).toBe("laptop-renamed");
    // The next batch must not write the stale host back over the new one.
    await store.ingest("laptop-abc", { from: 2, events: [event("three")] });
    const meta = JSON.parse(await readFile(join(root, "web-mirror", "laptop-abc", "meta.json"), "utf8")) as { host: string };
    expect(meta.host).toBe("laptop-renamed");
  });

  it("refuses a batch that does not start where the copy stopped, naming the index it wants", async () => {
    await store.ingest("laptop-abc", { from: 0, events: [event("one")] });
    const ahead = await store.ingest("laptop-abc", { from: 5, events: [event("six")] });
    expect(ahead).toEqual({ ok: false, reason: "sequence", expected: 1 });
    const behind = await store.ingest("laptop-abc", { from: 0, events: [event("one again")] });
    expect(behind).toEqual({ ok: false, reason: "sequence", expected: 1 });
    // Nothing was written by either refusal: the copy is still the one event.
    expect((await store.get("laptop-abc"))?.stored).toBe(1);
  });

  it("resynchronises on reset, dropping what it held", async () => {
    await store.ingest("laptop-abc", { from: 0, events: [event("stale a"), event("stale b")] });
    const reset = await store.ingest("laptop-abc", { from: 0, events: [event("fresh")], reset: true });
    expect(reset.ok).toBe(true);
    expect((await store.read("laptop-abc")).map((item) => (item as { text: string }).text)).toEqual(["fresh"]);
    // After a reset the owner continues from the new length.
    expect((await store.ingest("laptop-abc", { from: 1, events: [event("second")] })).ok).toBe(true);
  });

  it("keeps two chats apart and forgets one on drop", async () => {
    await store.ingest("laptop-abc", { from: 0, events: [event("laptop")], origin: ORIGIN });
    await store.ingest("desktop-xyz", { from: 0, events: [event("desktop")], origin: { ...ORIGIN, host: "desktop" } });
    expect((await store.list()).map((chat) => chat.host).sort()).toEqual(["desktop", "laptop"]);
    expect(await store.drop("laptop-abc")).toBe(true);
    expect(await store.get("laptop-abc")).toBeUndefined();
    expect((await store.read("laptop-abc")).length).toBe(0);
    expect((await store.list()).map((chat) => chat.id)).toEqual(["desktop-xyz"]);
  });

  it("refuses an id that is not a plain token and a body that is not events", async () => {
    expect(await store.ingest("../escape", { from: 0, events: [event("x")] })).toEqual({
      ok: false,
      reason: "invalid",
    });
    expect(await store.ingest("ok-id", { from: 0, events: [{ nope: true }] })).toEqual({
      ok: false,
      reason: "invalid",
    });
    expect(await store.ingest("ok-id", { from: -1, events: [] })).toEqual({ ok: false, reason: "invalid" });
    expect(await store.get("../escape")).toBeUndefined();
  });

  it("writes the copies through the codec, so the plaintext never reaches the disk", async () => {
    const coded = new MirrorStore({
      directory: join(root, "coded"),
      codec: wrappingCodec,
      now: () => clock.now,
    });
    await coded.ingest("laptop-abc", { from: 0, events: [event("the password is secret")], origin: ORIGIN });
    const raw = await readFile(join(root, "coded", "laptop-abc", "events.jsonl"), "utf8");
    expect(raw).not.toContain("secret");
    expect(raw.split("\n")[0]).toContain('"segment":1');
    expect((await coded.read("laptop-abc")).map((item) => (item as { text: string }).text)).toEqual([
      "the password is secret",
    ]);
    await coded.close();
  });

  it("forgets a copy whose owner has been quiet past the retention window", async () => {
    await store.ingest("quiet", { from: 0, events: [event("old")], origin: ORIGIN });
    clock.now += 8 * 86_400_000;
    await store.ingest("talking", { from: 0, events: [event("new")], origin: ORIGIN });
    expect(await store.prune()).toBe(1);
    expect((await store.list()).map((chat) => chat.id)).toEqual(["talking"]);
  });

  it("stops accepting a copy that reaches its ceiling", async () => {
    const small = new MirrorStore({ directory: join(root, "small"), maxChatBytes: 400, now: () => clock.now });
    const first = await small.ingest("laptop-abc", {
      from: 0,
      events: [event("x".repeat(300))],
      origin: ORIGIN,
    });
    expect(first.ok).toBe(true);
    const second = await small.ingest("laptop-abc", { from: 1, events: [event("y".repeat(300))] });
    expect(second).toEqual({ ok: false, reason: "chat-full" });
    expect((await small.get("laptop-abc"))?.full).toBe(true);
    await small.close();
  });

  it("frees the quietest copies when the hub ceiling is reached, never the one arriving", async () => {
    const tight = new MirrorStore({ directory: join(root, "tight"), maxTotalBytes: 900, now: () => clock.now });
    await tight.ingest("oldest", { from: 0, events: [event("x".repeat(400))], origin: ORIGIN });
    clock.now += 60_000;
    await tight.ingest("middle", { from: 0, events: [event("y".repeat(400))], origin: ORIGIN });
    clock.now += 60_000;
    const arriving = await tight.ingest("just-arrived", {
      from: 0,
      events: [event("z".repeat(400))],
      origin: ORIGIN,
    });
    expect(arriving.ok).toBe(true);
    const ids = (await tight.list()).map((chat) => chat.id);
    expect(ids).not.toContain("oldest");
    expect(ids).toContain("just-arrived");
    await tight.close();
  });

  it("survives a restart: the metadata is re-read and the owner continues where it was", async () => {
    await store.ingest("laptop-abc", { from: 0, events: [event("one"), event("two")], origin: ORIGIN });
    await store.close();
    const reopened = new MirrorStore({ directory: join(root, "web-mirror"), now: () => clock.now });
    const chat = await reopened.get("laptop-abc");
    expect(chat?.stored).toBe(2);
    expect(chat?.host).toBe("laptop");
    expect((await reopened.ingest("laptop-abc", { from: 2, events: [event("three")] })).ok).toBe(true);
    expect((await reopened.read("laptop-abc")).length).toBe(3);
    await reopened.close();
  });

  it("serialises batches that arrive together, so none of them is lost", async () => {
    const first = store.ingest("laptop-abc", { from: 0, events: [event("a")], origin: ORIGIN });
    const second = store.ingest("laptop-abc", { from: 1, events: [event("b")] });
    const [a, b] = await Promise.all([first, second]);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect((await store.get("laptop-abc"))?.stored).toBe(2);
    expect((await store.read("laptop-abc")).map((item) => (item as { text: string }).text)).toEqual(["a", "b"]);
  });

  describe("the queue a viewer leaves for the owner", () => {
    /** A copy whose owner said it takes text, with one event in it. */
    async function openCopy(id = "laptop-abc"): Promise<void> {
      const result = await store.ingest(id, {
        from: 0,
        events: [event("open the file")],
        origin: ORIGIN,
        acceptsInput: true,
      });
      expect(result.ok).toBe(true);
    }

    /** What an owner does with text it has been given: look, then clear. */
    async function drain(from: MirrorStore, id: string): Promise<string[]> {
      const items = await from.peekInputs(id);
      await from.clearInputs(id, items.map((item) => item.id));
      return items.map((item) => item.text);
    }

    it("refuses text the owner never asked for", async () => {
      await store.ingest("laptop-abc", { from: 0, events: [event("open the file")], origin: ORIGIN });
      expect(await store.queueInput("laptop-abc", "send the tests")).toEqual({ ok: false, reason: "no-input" });
      expect(await store.pendingInputs("laptop-abc")).toBe(0);
    });

    it("hands over the text the owner offered, oldest first, and only once sent", async () => {
      await openCopy();
      expect(await store.queueInput("laptop-abc", "  first  ")).toEqual({ ok: true, pending: 1 });
      expect(await store.queueInput("laptop-abc", "second")).toEqual({ ok: true, pending: 2 });
      expect(await store.pendingInputs("laptop-abc")).toBe(2);
      const seen = await store.peekInputs("laptop-abc");
      expect(seen.map((item) => item.text)).toEqual(["first", "second"]);
      expect(seen[0]?.id).toMatch(/[0-9a-f-]{36}/);
      expect(seen[0]?.at).toBe("2026-11-23T10:00:00.000Z");
      // Looking is not taking: until the hub has written the answer there is
      // nothing to remove, so a read that dies mid-flight loses nothing.
      expect(await store.pendingInputs("laptop-abc")).toBe(2);
      await store.clearInputs("laptop-abc", [seen[0]!.id]);
      expect((await store.peekInputs("laptop-abc")).map((item) => item.text)).toEqual(["second"]);
      await store.clearInputs("laptop-abc", seen.map((item) => item.id));
      expect(await store.peekInputs("laptop-abc")).toEqual([]);
      expect(await store.pendingInputs("laptop-abc")).toBe(0);
    });

    it("keeps what arrived while a batch was on its way out", async () => {
      await openCopy();
      await store.queueInput("laptop-abc", "handed to the owner");
      const handed = (await store.peekInputs("laptop-abc")).map((item) => item.id);
      // A viewer types while the response is being written: that message was not
      // part of what this owner was given, so clearing must not sweep it away.
      await store.queueInput("laptop-abc", "arrived later");
      await store.clearInputs("laptop-abc", handed);
      expect((await store.peekInputs("laptop-abc")).map((item) => item.text)).toEqual(["arrived later"]);
      expect(await store.pendingInputs("laptop-abc")).toBe(1);
    });

    it("clears nothing when the ids are not the ones waiting", async () => {
      await openCopy();
      await store.queueInput("laptop-abc", "in coda");
      await store.clearInputs("laptop-abc", ["id-that-is-not-there"]);
      expect((await store.peekInputs("laptop-abc")).map((item) => item.text)).toEqual(["in coda"]);
      await store.clearInputs("laptop-abc", []);
      expect(await store.pendingInputs("laptop-abc")).toBe(1);
    });

    it("stops being offered input as soon as the owner says so, without a restart", async () => {
      await openCopy();
      expect(await store.queueInput("laptop-abc", "one")).toEqual({ ok: true, pending: 1 });
      await store.ingest("laptop-abc", { from: 1, events: [], acceptsInput: false });
      expect((await store.get("laptop-abc"))?.acceptsInput).toBe(false);
      expect(await store.queueInput("laptop-abc", "due")).toEqual({ ok: false, reason: "no-input" });
      // What was already left is still there for the owner to read: switching the
      // offer off stops new text, it does not throw away what a viewer wrote.
      expect(await drain(store, "laptop-abc")).toEqual(["one"]);
    });

    it("refuses an empty message, one too long to be a message, and an id that is not a token", async () => {
      await openCopy();
      expect(await store.queueInput("laptop-abc", "   ")).toEqual({ ok: false, reason: "invalid" });
      expect(await store.queueInput("laptop-abc", "x".repeat(MIRROR_INPUT_MAX_CHARS + 1))).toEqual({
        ok: false,
        reason: "invalid",
      });
      expect(await store.queueInput("../other", "text")).toEqual({ ok: false, reason: "invalid" });
      expect(await store.peekInputs("../other")).toEqual([]);
    });

    it("stops a viewer that types faster than the owner reads", async () => {
      await openCopy();
      for (let index = 0; index < MIRROR_INPUT_MAX_ITEMS; index += 1) {
        expect((await store.queueInput("laptop-abc", `message ${index}`)).ok).toBe(true);
      }
      expect(await store.queueInput("laptop-abc", "one too many")).toEqual({ ok: false, reason: "queue-full" });
      expect(await store.pendingInputs("laptop-abc")).toBe(MIRROR_INPUT_MAX_ITEMS);
    });

    it("keeps what is waiting across a restart of the hub", async () => {
      await openCopy();
      await store.queueInput("laptop-abc", "text waiting");
      await store.close();
      const reopened = new MirrorStore({ directory: join(root, "web-mirror"), now: () => clock.now });
      expect(await reopened.pendingInputs("laptop-abc")).toBe(1);
      expect(await drain(reopened, "laptop-abc")).toEqual(["text waiting"]);
      await reopened.close();
    });

    it("writes the queue through the codec, so the text is not readable off the disk", async () => {
      const coded = new MirrorStore({
        directory: join(root, "coded"),
        codec: wrappingCodec,
        now: () => clock.now,
      });
      await coded.ingest("laptop-abc", {
        from: 0,
        events: [event("open the file")],
        origin: ORIGIN,
        acceptsInput: true,
      });
      await coded.queueInput("laptop-abc", "production key in the text");
      const raw = await readFile(join(root, "coded", "laptop-abc", "input.jsonl"), "utf8");
      expect(raw).not.toContain("production key");
      expect(await drain(coded, "laptop-abc")).toEqual(["production key in the text"]);
      await coded.close();
    });

    it("drops the queue with the copy, and leaves nothing behind", async () => {
      await openCopy();
      await store.queueInput("laptop-abc", "waiting");
      expect(await store.drop("laptop-abc")).toBe(true);
      expect(await store.pendingInputs("laptop-abc")).toBe(0);
      await expect(readFile(join(root, "web-mirror", "laptop-abc", "input.jsonl"), "utf8")).rejects.toThrow();
    });
  });

  describe("a copy that should not exist", () => {
    it("does not create a copy for an empty reset, or an empty batch, it does not hold", async () => {
      expect(await store.ingest("laptop-abc", { from: 0, events: [], reset: true, origin: ORIGIN })).toEqual({
        ok: true,
        chat: undefined,
        removed: false,
      });
      expect(await store.ingest("laptop-abc", { from: 0, events: [], origin: ORIGIN })).toEqual({
        ok: true,
        chat: undefined,
        removed: false,
      });
      expect(await store.list()).toEqual([]);
      // Nothing on disk either: no directory, no meta.json, no "Untitled chat" row.
      await expect(stat(join(root, "web-mirror", "laptop-abc"))).rejects.toThrow();
    });

    it("drops the copy on a reset to nothing", async () => {
      await store.ingest("laptop-abc", { from: 0, events: [event("one"), event("two")], origin: ORIGIN });
      expect(await store.ingest("laptop-abc", { from: 0, events: [], reset: true })).toEqual({
        ok: true,
        chat: undefined,
        removed: true,
      });
      expect(await store.get("laptop-abc")).toBeUndefined();
      await expect(stat(join(root, "web-mirror", "laptop-abc"))).rejects.toThrow();
    });

    it("refuses a reset that does not start at 0, and keeps the copy it was refused for", async () => {
      await store.ingest("laptop-abc", { from: 0, events: [event("one"), event("two")], origin: ORIGIN });
      expect(await store.ingest("laptop-abc", { from: 1, events: [event("x")], reset: true })).toEqual({
        ok: false,
        reason: "invalid",
      });
      expect((await store.read("laptop-abc")).map((item) => (item as { text: string }).text)).toEqual(["one", "two"]);
      expect((await store.get("laptop-abc"))?.stored).toBe(2);
    });
  });

  describe("a disk that refuses a write", () => {
    it("answers write-failed and takes the same batch once the disk is back", async () => {
      await store.ingest("laptop-abc", { from: 0, events: [event("one")], origin: ORIGIN });
      // A directory where the copy's file was: every append fails, as on a full
      // or read-only disk. The store has to let go of the writer that failed.
      const file = join(root, "web-mirror", "laptop-abc", "events.jsonl");
      await rm(file, { force: true });
      await mkdir(file);
      expect(await store.ingest("laptop-abc", { from: 1, events: [event("two")] })).toEqual({
        ok: false,
        reason: "write-failed",
      });
      expect((await store.get("laptop-abc"))?.stored).toBe(1);

      await rm(file, { recursive: true, force: true });
      const again = await store.ingest("laptop-abc", { from: 1, events: [event("two")] });
      expect(again.ok).toBe(true);
      expect((await store.get("laptop-abc"))?.stored).toBe(2);
      expect((await store.read("laptop-abc")).map((item) => (item as { text: string }).text)).toEqual(["two"]);
    });

    it("answers write-failed for a viewer's text and queues the next one once the disk is back", async () => {
      await store.ingest("laptop-abc", { from: 0, events: [event("one")], origin: ORIGIN, acceptsInput: true });
      const queue = join(root, "web-mirror", "laptop-abc", "input.jsonl");
      await mkdir(queue);
      expect(await store.queueInput("laptop-abc", "first")).toEqual({ ok: false, reason: "write-failed" });
      await rm(queue, { recursive: true, force: true });
      expect(await store.queueInput("laptop-abc", "second")).toEqual({ ok: true, pending: 1 });
      expect((await store.peekInputs("laptop-abc")).map((item) => item.text)).toEqual(["second"]);
    });
  });

  it("forgets quiet copies while the hub runs, not only at startup", async () => {
    await store.ingest("laptop-abc", { from: 0, events: [event("one")], origin: ORIGIN });
    const failures: unknown[] = [];
    await store.startRetention((error) => failures.push(error), 20);
    expect(await store.list()).toHaveLength(1);
    // Eight days later, with no restart in between.
    clock.now += 8 * 86_400_000;
    const deadline = Date.now() + 2000;
    while ((await store.list()).length > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(await store.list()).toEqual([]);
    expect(failures).toEqual([]);
  });

  it("bounds what an owner declares about itself", async () => {
    const long = (char: string, count: number) => char.repeat(count);
    const result = await store.ingest("laptop-abc", {
      from: 0,
      events: [event("one")],
      origin: { host: long("h", 500), workspace: long("w", 5000), profile: long("p", 500) },
    });
    expect(result.ok).toBe(true);
    let chat = await store.get("laptop-abc");
    expect(chat?.host).toHaveLength(MIRROR_HOST_MAX_CHARS);
    expect(chat?.workspace).toHaveLength(MIRROR_WORKSPACE_MAX_CHARS);
    expect(chat?.profile).toHaveLength(MIRROR_PROFILE_MAX_CHARS);
    // The same bound on a later batch that changes the origin.
    await store.ingest("laptop-abc", { from: 1, events: [event("two")], origin: { host: long("x", 500) } });
    chat = await store.get("laptop-abc");
    expect(chat?.host).toBe(long("x", MIRROR_HOST_MAX_CHARS));
  });
});
