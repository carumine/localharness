import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EventBroker } from "../src/host/server.js";
import { MirrorRoutes } from "../src/host/mirrorRoutes.js";
import { MirrorStore, MIRROR_INPUT_MAX_ITEMS } from "../src/host/mirrorStore.js";

// The server reads its bundled page script from next to itself at startup; in a
// source test run that bundle does not exist, so only that one read is faked.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("node:fs/promises");
  return {
    ...actual,
    readFile: ((path: unknown, ...rest: unknown[]) =>
      String(path).endsWith("client.js")
        ? Promise.resolve("/* client */")
        : actual.readFile(path as never, ...(rest as [never]))) as typeof actual.readFile,
  };
});

const { mirrorHttpHelpers, startWebServer } = await import("../src/host/server.js");
type Handle = Awaited<ReturnType<typeof startWebServer>>;

const SHARED_TOKEN = "shared-token-0123456789abcdef";
const MIRROR_TOKEN = "mirror-token-0123456789abcdef0";

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  json(): unknown;
}

function call(
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const outgoing = request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: options.method ?? "GET",
        headers: { host: `127.0.0.1:${port}`, ...options.headers },
      },
      (incoming) => {
        const chunks: Buffer[] = [];
        incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
        incoming.on("end", () => {
          const body = Buffer.concat(chunks);
          resolve({
            status: incoming.statusCode ?? 0,
            headers: incoming.headers,
            body,
            json: () => JSON.parse(body.toString("utf8")) as unknown,
          });
        });
      },
    );
    outgoing.on("error", reject);
    if (options.body !== undefined) outgoing.write(options.body);
    outgoing.end();
  });
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** An open event stream, with whatever has arrived so far. */
function openStream(port: number, headers: Record<string, string>): { events: string[]; close(): void } {
  const events: string[] = [];
  const outgoing = request(
    { host: "127.0.0.1", port, path: "/api/events", method: "GET", headers: { host: `127.0.0.1:${port}`, ...headers } },
    (incoming) => incoming.on("data", (chunk: Buffer) => events.push(chunk.toString("utf8"))),
  );
  outgoing.on("error", () => undefined);
  // A request that is never ended is never sent: the stream would sit open,
  // healthy-looking, and receive nothing at all.
  outgoing.end();
  return { events, close: () => outgoing.destroy() };
}

const OWNER = { host: "laptop", workspace: "/home/user/work/app", profile: "local-model" };

/**
 * The least a session has to be for these routes: the event stream asks it for
 * a snapshot and for a staleness check when a page attaches. Nothing here runs
 * a model — the mirror never does.
 */
const STUB_SESSION = { snapshot: () => ({}), refreshIfStale: () => undefined };

describe("mirrored chats over HTTP", () => {
  let root: string;
  let store: MirrorStore;
  let handle: Handle;
  let port: number;
  let cookie: string;

  const ownerPost = (id: string, body: unknown, token = MIRROR_TOKEN) =>
    call(port, `/api/mirror/${id}/events`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "lh-mirror-http-"));
    store = new MirrorStore({ directory: join(root, "web-mirror") });
    const mirror = new MirrorRoutes({
      store,
      broker: new EventBroker(),
      mirrorToken: MIRROR_TOKEN,
      http: mirrorHttpHelpers,
    });
    handle = await startWebServer(STUB_SESSION as never, new EventBroker(), 0, {
      host: "127.0.0.1",
      allowedHosts: [],
      authToken: SHARED_TOKEN,
      mirror,
    });
    port = Number(new URL(handle.origin).port);
    // The page's cookie only goes to someone who showed the shared token.
    const granted = await call(port, `/?token=${SHARED_TOKEN}`);
    expect(granted.status).toBe(303);
    cookie = String(granted.headers["set-cookie"]).split(";")[0]!;
  });

  afterAll(async () => {
    await handle.close();
    await store.close();
    await rm(root, { recursive: true, force: true });
  });

  it("accepts an owner holding the mirror token", async () => {
    const reply = await ownerPost("laptop-abc", {
      from: 0,
      events: [{ type: "user_message", text: "hello" }],
      origin: OWNER,
    });
    expect(reply.status).toBe(200);
    expect(reply.json()).toEqual({ ok: true, stored: 1 });
  });

  it("turns away an owner without the token, or with the wrong one", async () => {
    expect((await call(port, "/api/mirror/x/events", { method: "POST", body: "{}" })).status).toBe(401);
    expect((await ownerPost("x", { from: 0, events: [] }, "wrong-token")).status).toBe(401);
    // The shared token drives the chat here; it is not the mirror's credential.
    expect((await ownerPost("x", { from: 0, events: [] }, SHARED_TOKEN)).status).toBe(401);
  });

  it("grants the mirror token nothing beyond the mirror", async () => {
    const bearer = { authorization: `Bearer ${MIRROR_TOKEN}` };
    expect((await call(port, "/api/state", { headers: bearer })).status).toBe(401);
    expect((await call(port, "/api/chats", { headers: bearer })).status).toBe(401);
    expect((await call(port, "/", { headers: bearer })).status).toBe(401);
  });

  it("reports a batch that arrived out of order with the index it expects", async () => {
    const reply = await ownerPost("laptop-abc", { from: 9, events: [{ type: "user_message", text: "far ahead" }] });
    expect(reply.status).toBe(409);
    expect(reply.json()).toEqual({ error: "sequence", expected: 1 });
  });

  it("shows the copies to a page of this hub, and only to one", async () => {
    expect((await call(port, "/api/mirror")).status).toBe(401);
    const list = await call(port, "/api/mirror", { headers: { cookie } });
    expect(list.status).toBe(200);
    const chats = (list.json() as { chats: { id: string; host: string; live: boolean; stored: number }[] }).chats;
    expect(chats.map((chat) => chat.id)).toEqual(["laptop-abc"]);
    expect(chats[0]?.host).toBe("laptop");
    expect(chats[0]?.stored).toBe(1);
    expect(chats[0]?.live).toBe(true);

    const events = await call(port, "/api/mirror/laptop-abc/events", { headers: { cookie } });
    expect(events.status).toBe(200);
    const body = events.json() as { chat: { id: string }; events: { text: string }[] };
    expect(body.chat.id).toBe("laptop-abc");
    expect(body.events.map((event) => event.text)).toEqual(["hello"]);
    expect((await call(port, "/api/mirror/nobody/events", { headers: { cookie } })).status).toBe(404);
  });

  it("does not let the mirror token read a copy as a page would", async () => {
    const reply = await call(port, "/api/mirror/laptop-abc/events", {
      headers: { authorization: `Bearer ${MIRROR_TOKEN}` },
    });
    expect(reply.status).toBe(401);
  });

  it("streams a mirrored batch to the pages already watching the hub", async () => {
    const broker = new EventBroker();
    const mirror = new MirrorRoutes({ store, broker, mirrorToken: MIRROR_TOKEN, http: mirrorHttpHelpers });
    const watched = await startWebServer(STUB_SESSION as never, broker, 0, {
      host: "127.0.0.1",
      allowedHosts: [],
      mirror,
    });
    const watchedPort = Number(new URL(watched.origin).port);
    const page = await call(watchedPort, "/");
    const pageCookie = String(page.headers["set-cookie"]).split(";")[0]!;
    const stream = openStream(watchedPort, { cookie: pageCookie });
    await wait(50);
    const posted = await call(watchedPort, "/api/mirror/stream-1/events", {
      method: "POST",
      headers: { authorization: `Bearer ${MIRROR_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ from: 0, events: [{ type: "user_message", text: "live now" }], origin: OWNER }),
    });
    expect(posted.status).toBe(200);
    await wait(150);
    const seen = stream.events.join("");
    expect(seen).toContain("mirror_batch");
    expect(seen).toContain("live now");
    expect(seen).toContain("mirror_chats");
    stream.close();
    await watched.close();
    await store.drop("stream-1");
  });

  it("answers 503 when the hub cannot write, and takes the batch once it can", async () => {
    expect((await ownerPost("disk-1", { from: 0, events: [{ type: "user_message", text: "one" }], origin: OWNER })).status).toBe(200);
    const file = join(root, "web-mirror", "disk-1", "events.jsonl");
    await rm(file, { force: true });
    await mkdir(file);
    const refused = await ownerPost("disk-1", { from: 1, events: [{ type: "user_message", text: "two" }] });
    // 503 is what an owner retries; a 400 here stopped the mirror for good.
    expect(refused.status).toBe(503);
    expect((refused.json() as { code: string }).code).toBe("write_failed");
    await rm(file, { recursive: true, force: true });
    const again = await ownerPost("disk-1", { from: 1, events: [{ type: "user_message", text: "two" }] });
    expect(again.status).toBe(200);
    expect(again.json()).toEqual({ ok: true, stored: 2 });
    await store.drop("disk-1");
  });

  it("brings back no copy for the empty reset that follows a discard", async () => {
    const reply = await ownerPost("gone-1", { from: 0, events: [], reset: true, origin: OWNER });
    expect(reply.status).toBe(200);
    expect(reply.json()).toEqual({ ok: true, stored: 0 });
    const list = await call(port, "/api/mirror", { headers: { cookie } });
    const ids = (list.json() as { chats: { id: string }[] }).chats.map((chat) => chat.id);
    expect(ids).not.toContain("gone-1");
  });

  it("answers 404, not 500, to an id whose escapes are malformed", async () => {
    const bearer = { authorization: `Bearer ${MIRROR_TOKEN}` };
    expect((await call(port, "/api/mirror/%E0%A4%A", { method: "DELETE", headers: bearer })).status).toBe(404);
    expect(
      (
        await call(port, "/api/mirror/%E0%A4%A/events", {
          method: "POST",
          headers: { ...bearer, "content-type": "application/json" },
          body: JSON.stringify({ from: 0, events: [] }),
        })
      ).status,
    ).toBe(404);
    expect((await call(port, "/api/mirror/%E0%A4%A/input", { headers: bearer })).status).toBe(404);
    expect((await call(port, "/api/mirror/%E0%A4%A/events", { headers: { cookie } })).status).toBe(404);
    const posted = await call(port, "/api/mirror/%E0%A4%A/input", {
      method: "POST",
      headers: { cookie, origin: `http://127.0.0.1:${port}`, "content-type": "application/json" },
      body: JSON.stringify({ text: "hello" }),
    });
    expect(posted.status).toBe(404);
  });

  describe("the text a viewer leaves for the owner", () => {
    /** A copy whose owner said it takes text, pushed the way an owner pushes. */
    async function offeredCopy(id: string): Promise<void> {
      const posted = await ownerPost(id, {
        from: 0,
        events: [{ type: "user_message", text: "open the file" }],
        origin: OWNER,
        acceptsInput: true,
      });
      expect(posted.status).toBe(200);
    }

    const ownerGetInputs = (id: string, query = "", token = MIRROR_TOKEN) =>
      call(port, `/api/mirror/${id}/input${query}`, { headers: { authorization: `Bearer ${token}` } });

    const viewerPost = (id: string, body: unknown, headers: Record<string, string> = {}) =>
      call(port, `/api/mirror/${id}/input`, {
        method: "POST",
        headers: { cookie, origin: `http://127.0.0.1:${port}`, "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });

    it("takes what a page left and hands it to the owner once, then finds nothing", async () => {
      await offeredCopy("input-1");
      const left = await viewerPost("input-1", { text: "run the tests" });
      expect(left.status).toBe(202);
      expect(left.json()).toEqual({ accepted: true, pending: 1 });

      const got = await ownerGetInputs("input-1");
      expect(got.status).toBe(200);
      const items = (got.json() as { inputs: { text: string; id: string; at: string }[] }).inputs;
      expect(items.map((item) => item.text)).toEqual(["run the tests"]);
      expect(items[0]?.id).toMatch(/[0-9a-f-]{36}/);

      // Read twice is not delivered twice: the second read is empty, so an owner
      // that polls in a loop never runs the same text a second time by accident.
      expect((await ownerGetInputs("input-1")).json()).toEqual({ inputs: [] });
      await store.drop("input-1");
    });

    it("refuses the text of a copy whose owner never asked for it", async () => {
      const posted = await ownerPost("input-2", {
        from: 0,
        events: [{ type: "user_message", text: "plain copy" }],
        origin: OWNER,
      });
      expect(posted.status).toBe(200);
      const refused = await viewerPost("input-2", { text: "command" });
      expect(refused.status).toBe(409);
      expect((refused.json() as { code: string }).code).toBe("input_refused");
      await store.drop("input-2");
    });

    it("refuses a page that is not this hub's own", async () => {
      await offeredCopy("input-3");
      // The gate that guards every other mutation guards this one too: a foreign
      // web page cannot leave text on somebody's hub, and the mirror token is no
      // shortcut — it writes copies, it does not read the queue as a browser.
      const crossOrigin = await viewerPost("input-3", { text: "command" }, { origin: "http://evil.example" });
      expect(crossOrigin.status).toBe(403);
      const noCookie = await call(port, "/api/mirror/input-3/input", {
        method: "POST",
        headers: { origin: `http://127.0.0.1:${port}`, "content-type": "application/json" },
        body: JSON.stringify({ text: "command" }),
      });
      expect(noCookie.status).toBe(401);
      const asForm = await call(port, "/api/mirror/input-3/input", {
        method: "POST",
        headers: { cookie, origin: `http://127.0.0.1:${port}`, "content-type": "text/plain" },
        body: "command",
      });
      expect(asForm.status).toBe(415);
      expect((await ownerGetInputs("input-3")).json()).toEqual({ inputs: [] });
      await store.drop("input-3");
    });

    it("refuses a body that is not text, and a copy that is not here", async () => {
      await offeredCopy("input-4");
      expect((await viewerPost("input-4", { text: "   " })).status).toBe(400);
      expect((await viewerPost("input-4", { text: 42 })).status).toBe(400);
      expect((await viewerPost("nobody", { text: "hello" })).status).toBe(404);
      await store.drop("input-4");
    });

    it("stops a viewer that leaves more than the owner has read", async () => {
      await offeredCopy("input-5");
      for (let index = 0; index < MIRROR_INPUT_MAX_ITEMS; index += 1) {
        expect((await viewerPost("input-5", { text: `message ${index}` })).status).toBe(202);
      }
      const full = await viewerPost("input-5", { text: "one too many" });
      expect(full.status).toBe(429);
      expect((full.json() as { code: string }).code).toBe("queue_full");
      await store.drop("input-5");
    });

    it("gives the queue to nobody but the owner", async () => {
      await offeredCopy("input-6");
      await viewerPost("input-6", { text: "private stuff" });
      // A page reads the copies and the count, never the queue itself: the text
      // is for the machine that owns the chat, and reading it back from the hub
      // is not a viewer route.
      expect((await call(port, "/api/mirror/input-6/input", { headers: { cookie } })).status).toBe(401);
      expect((await ownerGetInputs("input-6", "", SHARED_TOKEN)).status).toBe(401);
      const list = await call(port, "/api/mirror", { headers: { cookie } });
      const chats = (list.json() as { chats: { id: string; pending: number; acceptsInput: boolean }[] }).chats;
      expect(chats.find((chat) => chat.id === "input-6")).toMatchObject({ pending: 1, acceptsInput: true });
      await store.drop("input-6");
    });

    it("wakes an owner that is waiting instead of making it poll", async () => {
      await offeredCopy("input-7");
      const startedAt = Date.now();
      const waiting = ownerGetInputs("input-7", "?wait=4000");
      await wait(100);
      const left = await viewerPost("input-7", { text: "wake up" });
      expect(left.status).toBe(202);
      const reply = await waiting;
      expect(Date.now() - startedAt).toBeLessThan(3000);
      expect((reply.json() as { inputs: { text: string }[] }).inputs.map((item) => item.text)).toEqual([
        "wake up",
      ]);
      await store.drop("input-7");
    });

    it("answers a wait that found nothing, and clamps one that is too long", async () => {
      await offeredCopy("input-8");
      const startedAt = Date.now();
      const empty = await ownerGetInputs("input-8", "?wait=200");
      expect(empty.status).toBe(200);
      expect(empty.json()).toEqual({ inputs: [] });
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(150);
      // Junk is not held on: an owner that sends `?wait=abc` is an owner that
      // wants the answer now, and a hub must not sit on a socket for nobody.
      expect((await ownerGetInputs("input-8", "?wait=abc")).json()).toEqual({ inputs: [] });
      await store.drop("input-8");
    });

    /** An owner read the test hangs up by hand, mid-wait. */
    function heldRead(id: string, waitMs: number) {
      const outgoing = request(
        {
          host: "127.0.0.1",
          port,
          path: `/api/mirror/${id}/input?wait=${waitMs}`,
          method: "GET",
          headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${MIRROR_TOKEN}` },
        },
        () => undefined,
      );
      // Hanging up is the point of the test, so the reset that comes back is
      // expected rather than an unhandled error of the run.
      outgoing.on("error", () => undefined);
      outgoing.end();
      return outgoing;
    }

    it("leaves the queue alone when the owner disappears mid-wait", async () => {
      await offeredCopy("input-9");
      // The owner hangs up while its read is held open, and only then does a
      // viewer leave text. It must still be there for the next read: a message
      // is removed once there has been someone to give it to, not before.
      const abandoned = heldRead("input-9", 5000);
      await wait(150);
      abandoned.destroy();
      await wait(200);
      expect((await viewerPost("input-9", { text: "after it went away" })).status).toBe(202);
      const next = await ownerGetInputs("input-9");
      expect((next.json() as { inputs: { text: string }[] }).inputs.map((item) => item.text)).toEqual([
        "after it went away",
      ]);
      await store.drop("input-9");
    });

    it("does not empty the queue for a read whose socket died as it woke", async () => {
      await offeredCopy("input-10");
      // The harder order: the read is held, the text arrives, and the owner is
      // gone by the time the hub has it in hand. The bytes go out first and the
      // queue is emptied after, so a socket that is no longer there leaves the
      // text where it was rather than swallowing it.
      const abandoned = heldRead("input-10", 5000);
      await wait(150);
      const left = viewerPost("input-10", { text: "arrived while it was already closing" });
      abandoned.destroy();
      expect((await left).status).toBe(202);
      await wait(300);
      const next = await ownerGetInputs("input-10");
      const texts = (next.json() as { inputs: { text: string }[] }).inputs.map((item) => item.text);
      expect(texts).toEqual(["arrived while it was already closing"]);
      await store.drop("input-10");
    });
  });

  describe("a hub that mirrors nothing", () => {
    let bare: Handle;
    let barePort: number;

    beforeEach(async () => {
      bare = await startWebServer(STUB_SESSION as never, new EventBroker(), 0, {
        host: "127.0.0.1",
        allowedHosts: [],
      });
      barePort = Number(new URL(bare.origin).port);
    });

    afterEach(async () => {
      await bare.close();
    });

    it("accepts no owner and offers no list", async () => {
      const posted = await call(barePort, "/api/mirror/x/events", {
        method: "POST",
        headers: { authorization: `Bearer ${MIRROR_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ from: 0, events: [] }),
      });
      expect(posted.status).toBe(401);
      const page = await call(barePort, "/");
      const pageCookie = String(page.headers["set-cookie"]).split(";")[0]!;
      // With no mirror configured the path is simply not a route: the router
      // answers it the way it answers anything under /api that it does not
      // serve, and no copy is listed or accepted either way.
      expect((await call(barePort, "/api/mirror", { headers: { cookie: pageCookie } })).status).toBe(405);
    });
  });
});
