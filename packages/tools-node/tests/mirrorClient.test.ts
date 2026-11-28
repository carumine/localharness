/**
 * The owner's half of the mirror: what it posts, in what order, and what a bad
 * hub is allowed to do to it — which is nothing.
 *
 * The hub here is a small honest copy of the real one: it keeps a sequence and
 * refuses a batch that does not start where its copy stopped, so the tests
 * exercise the real consistency rule instead of a scripted answer.
 */

import { describe, expect, it } from "vitest";
import type { TranscriptEvent } from "@localharness/protocol";
import { MirrorClient, type MirrorFetch } from "../src/mirror/mirrorClient.js";

interface HubRequest {
  method: string;
  url: string;
  token: string | undefined;
  body:
    | {
        from: number;
        events: unknown[];
        reset?: boolean;
        origin?: Record<string, string>;
        acceptsInput?: boolean;
      }
    | undefined;
}

interface HubAnswer {
  status: number;
  body?: unknown;
}

/** One owner read this fake is holding open, waiting for text. */
interface HeldRead {
  answer(answer: HubAnswer): void;
  timer: ReturnType<typeof setTimeout>;
}

const replyOf = (answer: HubAnswer) => ({
  status: answer.status,
  text: async () => (answer.body === undefined ? "" : JSON.stringify(answer.body)),
});

/** True for the mailbox path, with or without its `?wait`. */
const isInputRead = (url: string): boolean => new URL(url).pathname.endsWith("/input");

/** A hub that behaves like `MirrorStore`, with a queue of forced answers. */
class FakeHub {
  readonly requests: HubRequest[] = [];
  /** Answers to give for a given request index; anything else uses the sequence logic. */
  readonly answers: Record<number, HubAnswer> = {};
  /** Transport failure: the request never reaches the hub. */
  offline = false;
  /** Called before answering, with the request index: the test's disturbance. */
  onRequest: ((index: number, hub: FakeHub) => void) | undefined;
  /** What the copy holds, as the real store counts it. */
  stored = 0;
  /** What a viewer left for the owner, oldest first; a read takes it all. */
  readonly inbox: { id: string; text: string; at: string }[] = [];
  /** Reads that came back empty because their wait ran out. */
  timedOutReads = 0;
  private readonly held: HeldRead[] = [];

  get fetch(): MirrorFetch {
    return async (url, init) => {
      const request: HubRequest = {
        method: init.method,
        url,
        token: init.headers.authorization?.replace(/^Bearer /u, ""),
        body:
          init.body === undefined
            ? undefined
            : (JSON.parse(init.body) as NonNullable<HubRequest["body"]>),
      };
      this.requests.push(request);
      if (this.offline) throw new Error("ECONNREFUSED 127.0.0.1:8080");
      // A test may disturb the copy here — losing an event, as a hub that
      // restarted or pruned would — and the sequence rule then answers for it.
      this.onRequest?.(this.requests.length - 1, this);
      const forced = this.answers[this.requests.length - 1];
      if (forced !== undefined) return replyOf(forced);
      // The mailbox has its own rule: an empty queue holds the read open, so a
      // test can see the owner waiting and answer it from the outside.
      if (isInputRead(url)) return this.answerInputRead(url, init.signal).then(replyOf);
      return replyOf(this.sequence(request));
    };
  }

  /** Owner reads sleeping on this hub right now. */
  get waitingReads(): number {
    return this.held.length;
  }

  /** Text a viewer leaves: it queues, and it wakes whoever is waiting for it. */
  leave(...texts: string[]): void {
    for (const text of texts) {
      this.inbox.push({ id: `in-${this.inbox.length + 1}`, text, at: "2026-11-23T11:00:00Z" });
    }
    for (const entry of this.held.splice(0, this.held.length)) {
      clearTimeout(entry.timer);
      entry.answer(this.take());
    }
  }

  private take(): HubAnswer {
    return { status: 200, body: { inputs: this.inbox.splice(0, this.inbox.length) } };
  }

  /**
   * The held read as the hub implements it: text now answers at once, otherwise
   * the read sleeps for `?wait` and an owner that hangs up leaves the queue
   * exactly as it was.
   */
  private answerInputRead(url: string, signal: AbortSignal | undefined): Promise<HubAnswer> {
    const wait = Number(new URL(url).searchParams.get("wait"));
    if (this.inbox.length > 0 || !Number.isFinite(wait) || wait <= 0) {
      return Promise.resolve(this.take());
    }
    return new Promise<HubAnswer>((resolve) => {
      const entry: HeldRead = {
        answer: (answer) => resolve(answer),
        timer: setTimeout(() => {
          this.forget(entry);
          this.timedOutReads += 1;
          resolve({ status: 200, body: { inputs: [] } });
        }, wait),
      };
      this.held.push(entry);
      signal?.addEventListener(
        "abort",
        () => {
          this.forget(entry);
          resolve({ status: 0, body: undefined });
        },
        { once: true },
      );
    });
  }

  private forget(entry: HeldRead): void {
    clearTimeout(entry.timer);
    const at = this.held.indexOf(entry);
    if (at >= 0) this.held.splice(at, 1);
  }

  /** The rule of the real store: a batch must start where the copy stopped. */
  private sequence(request: HubRequest): HubAnswer {
    if (request.method === "DELETE") {
      this.stored = 0;
      return { status: 200, body: { ok: true, removed: true } };
    }
    const body = request.body;
    if (body === undefined) return { status: 400, body: { error: "no body" } };
    if (body.reset === true) this.stored = 0;
    if (body.from !== this.stored) {
      return { status: 409, body: { error: "sequence", expected: this.stored } };
    }
    this.stored = body.from + body.events.length;
    return { status: 200, body: { ok: true, stored: this.stored } };
  }
}

function events(count: number, offset = 0): TranscriptEvent[] {
  return Array.from({ length: count }, (_, index) => ({
    type: "user_message",
    seq: offset + index,
    timestamp: `2026-11-23T10:0${index}:00Z`,
    text: `event ${offset + index}`,
  })) as unknown as TranscriptEvent[];
}

async function until(predicate: () => boolean, what = "condition", timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`${what} not reached within ${timeoutMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function clientFor(hub: FakeHub, overrides: Partial<ConstructorParameters<typeof MirrorClient>[0]> = {}) {
  const problems: string[] = [];
  const client = new MirrorClient({
    hubUrl: "http://hub.local:8080/",
    id: "chat-1",
    token: "mirror-secret",
    origin: { host: "laptop", workspace: "/work/proj", profile: "default" },
    flushDelayMs: 0,
    heartbeatMs: 0,
    minRetryDelayMs: 20,
    maxRetryDelayMs: 40,
    fetchImpl: hub.fetch,
    onProblem: (message) => problems.push(message),
    ...overrides,
  });
  return { client, problems };
}

describe("MirrorClient", () => {
  it("posts the events with its own token, url and origin", async () => {
    const hub = new FakeHub();
    const { client } = clientFor(hub);
    client.send(events(3));
    await until(() => hub.requests.length === 1, "the batch");
    const request = hub.requests[0]!;
    expect(request.url).toBe("http://hub.local:8080/api/mirror/chat-1/events");
    expect(request.method).toBe("POST");
    expect(request.token).toBe("mirror-secret");
    expect(request.body?.from).toBe(0);
    expect(request.body?.events).toHaveLength(3);
    expect(request.body?.reset).toBeUndefined();
    expect(request.body?.origin).toEqual({ host: "laptop", workspace: "/work/proj", profile: "default" });
    await client.close();
  });

  it("keeps the sequence across batches", async () => {
    const hub = new FakeHub();
    const { client } = clientFor(hub, { maxBatchEvents: 2 });
    client.send(events(5));
    await until(() => hub.stored === 5, "all five events");
    expect(hub.requests.map((request) => request.body?.from)).toEqual([0, 2, 4]);
    expect(hub.requests.map((request) => request.body?.events.length)).toEqual([2, 2, 1]);
    await client.close();
  });

  it("does not disturb the caller when the hub is down, and catches up when it returns", async () => {
    const hub = new FakeHub();
    hub.offline = true;
    const { client, problems } = clientFor(hub);
    expect(() => client.send(events(2))).not.toThrow();
    await until(() => problems.some((problem) => problem.includes("ECONNREFUSED")), "a logged failure");
    expect(hub.stored).toBe(0);
    hub.offline = false;
    await until(() => hub.stored === 2, "the catch-up");
    expect(hub.requests.at(-1)?.body?.from).toBe(0);
    await client.close();
  });

  it("resends from the index the hub names after a 409", async () => {
    const hub = new FakeHub();
    // The hub loses one event before the second batch arrives, so its own
    // sequence rule is the one refusing and naming the index.
    hub.onRequest = (index, target) => {
      if (index === 1) target.stored = 1;
    };
    const { client, problems } = clientFor(hub, { maxBatchEvents: 2 });
    client.send(events(4));
    await until(() => problems.some((problem) => problem.includes("resending")), "the realignment");
    await until(() => hub.stored === 4, "the copy to catch up");
    expect(hub.requests.map((request) => request.body?.from)).toEqual([0, 2, 1, 3]);
    expect(hub.requests.every((request) => request.body?.reset !== true)).toBe(true);
    await client.close();
  });

  it("stops on a rejected token instead of hammering the hub", async () => {
    const hub = new FakeHub();
    hub.answers[0] = { status: 401, body: { error: "unauthorized" } };
    const { client, problems } = clientFor(hub);
    client.send(events(1));
    await until(() => client.givenUp, "the mirror to give up");
    client.send(events(1, 1));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(hub.requests).toHaveLength(1);
    expect(problems.join(" ")).toContain("mirror token");
    await client.close();
  });

  it("stops when the hub has no room", async () => {
    const hub = new FakeHub();
    hub.answers[0] = { status: 507, body: { error: "chat-full" } };
    const { client, problems } = clientFor(hub);
    client.send(events(1));
    await until(() => client.givenUp, "the mirror to give up");
    expect(problems.join(" ")).toContain("no room");
    expect(hub.requests).toHaveLength(1);
    await client.close();
  });

  it("deletes the copy of a discarded chat and replaces it from zero afterwards", async () => {
    const hub = new FakeHub();
    const { client } = clientFor(hub);
    client.send(events(2));
    await until(() => hub.stored === 2, "the first two events");
    await client.dropped();
    expect(hub.requests.at(-1)?.method).toBe("DELETE");
    expect(hub.stored).toBe(0);
    client.send(events(1));
    await until(() => hub.stored === 1, "the replacement");
    const last = hub.requests.at(-1)!;
    expect(last.body?.from).toBe(0);
    expect(last.body?.reset).toBe(true);
    await client.close();
  });

  it("replaces the copy when the hub holds more than this chat produced", async () => {
    const hub = new FakeHub();
    hub.stored = 50;
    const { client, problems } = clientFor(hub, { maxBatchEvents: 2 });
    client.send(events(2));
    await until(() => problems.some((problem) => problem.includes("from the start")), "the reset decision");
    await until(() => hub.stored === 2, "the copy rewritten from zero");
    expect(hub.requests.some((request) => request.body?.reset === true)).toBe(true);
    await client.close();
  });

  it("keeps the copy marked live while the chat is idle", async () => {
    const hub = new FakeHub();
    const { client } = clientFor(hub, { heartbeatMs: 20 });
    client.send(events(1));
    await until(() => hub.stored === 1, "the event");
    await until(
      () => hub.requests.some((request) => request.body?.events.length === 0),
      "a heartbeat",
    );
    const heartbeats = hub.requests.filter((request) => request.body?.events.length === 0);
    expect(heartbeats.length).toBeGreaterThan(0);
    expect(heartbeats.every((request) => request.body?.from === 1)).toBe(true);
    await client.close();
  });

  it("never shows an unrecorded chat: with nothing sent, no request goes out", async () => {
    const hub = new FakeHub();
    const { client } = clientFor(hub, { heartbeatMs: 20 });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(hub.requests).toHaveLength(0);
    await client.close();
  });

  it("flushes what is queued when it is closed, without waiting for the debounce", async () => {
    const hub = new FakeHub();
    const { client } = clientFor(hub, { flushDelayMs: 60_000 });
    client.send(events(2));
    await client.close();
    expect(hub.stored).toBe(2);
  });

  it("looks at every event once, even across retries", async () => {
    const hub = new FakeHub();
    hub.answers[0] = { status: 500, body: { error: "boom" } };
    const seen: string[] = [];
    const { client } = clientFor(hub, {
      maxBatchEvents: 2,
      redactEvent: (event) => {
        const text = (event as { text?: string }).text ?? "";
        seen.push(text);
        return { ...event, text: text.replace("hunter2", "<redacted>") } as TranscriptEvent;
      },
    });
    client.send([
      { type: "user_message", seq: 0, timestamp: "t0", text: "event 0 password: hunter2" },
      { type: "user_message", seq: 1, timestamp: "t1", text: "event 1" },
    ] as unknown as TranscriptEvent[]);
    await until(() => hub.stored === 2, "the retry to land");
    expect(seen).toEqual(["event 0 password: hunter2", "event 1"]);
    const posted = JSON.stringify(hub.requests.at(-1)?.body?.events);
    expect(posted).toContain("<redacted>");
    expect(posted).not.toContain("hunter2");
    await client.close();
  });

  describe("the mailbox a viewer leaves text in", () => {
    /** A client that takes text, with the waits shortened to test length. */
    function taking(
      hub: FakeHub,
      overrides: Partial<ConstructorParameters<typeof MirrorClient>[0]> = {},
    ) {
      const incoming: string[] = [];
      const built = clientFor(hub, {
        onInput: (items) => incoming.push(...items.map((item) => item.text)),
        inputWaitMs: 200,
        inputIdleMs: 20,
        ...overrides,
      });
      return { ...built, incoming };
    }

    it("says nothing about text and reads nothing when the host has nowhere to put it", async () => {
      const hub = new FakeHub();
      hub.leave("text for the owner");
      const { client } = clientFor(hub, { inputIdleMs: 20 });
      client.send(events(1));
      await until(() => hub.stored === 1, "the batch");
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(hub.requests.filter((request) => isInputRead(request.url))).toHaveLength(0);
      expect(hub.requests.map((request) => request.body?.acceptsInput)).toEqual([undefined]);
      expect(hub.inbox).toHaveLength(1);
      await client.close();
    });

    it("says whether it takes text, and says it again with every batch", async () => {
      const hub = new FakeHub();
      let accepts = false;
      const { client } = taking(hub, { acceptsInput: () => accepts });
      client.send(events(1));
      await until(() => hub.stored === 1, "the first batch");
      expect(hub.requests.find((request) => request.method === "POST")?.body?.acceptsInput).toBe(false);

      accepts = true;
      client.send(events(1, 1));
      await until(() => hub.stored === 2, "the second batch");
      expect(hub.requests.at(-1)?.body?.acceptsInput).toBe(true);
      await client.close();
    });

    it("reads again the moment the owner reopens the mailbox, and not before", async () => {
      const hub = new FakeHub();
      let accepts = false;
      // A long idle sleep is the case worth testing: without the nudge, the first
      // message a viewer left after the owner changed their mind would wait it out.
      const { client, incoming } = taking(hub, { acceptsInput: () => accepts, inputIdleMs: 5_000 });
      hub.leave("waiting");
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(hub.requests.filter((request) => isInputRead(request.url))).toHaveLength(0);
      expect(incoming).toEqual([]);
      expect(hub.inbox).toHaveLength(1);

      accepts = true;
      client.inputsChanged();
      await until(() => incoming.length === 1, "the read the nudge asked for");
      expect(incoming).toEqual(["waiting"]);
      expect(hub.inbox).toHaveLength(0);

      // Closing again asks for nothing: the offer is read before every request, and
      // a nudge cannot wake a read that should not be happening.
      accepts = false;
      client.inputsChanged();
      const after = hub.requests.filter((request) => isInputRead(request.url)).length;
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(hub.requests.filter((request) => isInputRead(request.url))).toHaveLength(after);
      await client.close();
    });

    it("hands over what a viewer left, oldest first, and takes it off the hub", async () => {
      const hub = new FakeHub();
      hub.leave("first", "then");
      const { client, incoming } = taking(hub);
      await until(() => incoming.length === 2, "both messages");
      expect(incoming).toEqual(["first", "then"]);
      expect(hub.inbox).toHaveLength(0);
      const read = hub.requests.find((request) => isInputRead(request.url))!;
      expect(read.method).toBe("GET");
      expect(read.token).toBe("mirror-secret");
      expect(new URL(read.url).searchParams.get("wait")).toBe("200");
      await client.close();
    });

    it("wakes on the held read instead of asking again", async () => {
      const hub = new FakeHub();
      const { client, incoming } = taking(hub);
      await until(() => hub.waitingReads === 1, "the owner to be waiting on the hub");
      hub.leave("arrived while it slept");
      await until(() => incoming.length === 1, "the wake-up");
      expect(incoming).toEqual(["arrived while it slept"]);
      await client.close();
    });

    it("stops reading on a hub with no mailbox, and keeps mirroring", async () => {
      const hub = new FakeHub();
      // The first request is the read the constructor schedules; a hub older
      // than this feature answers its path with the auth it does not share.
      hub.answers[0] = { status: 401, body: { error: "unauthorized" } };
      const { client, incoming, problems } = taking(hub);
      await until(() => problems.some((problem) => problem.includes("watching only")), "the notice");
      client.send(events(2));
      await until(() => hub.stored === 2, "the copy to keep up");
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(hub.requests.filter((request) => isInputRead(request.url))).toHaveLength(1);
      expect(incoming).toEqual([]);
      await client.close();
    });

    it("keeps mirroring when the hub answers the read with a refusal", async () => {
      const hub = new FakeHub();
      hub.answers[0] = { status: 400, body: { error: "bad request" } };
      const { client, problems } = taking(hub);
      await until(() => problems.some((problem) => problem.includes("refused the read")), "the notice");
      client.send(events(1));
      await until(() => hub.stored === 1, "the copy to keep up");
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(hub.requests.filter((request) => isInputRead(request.url))).toHaveLength(1);
      await client.close();
    });

    it("does not stop reading because the host could not show one message", async () => {
      const hub = new FakeHub();
      hub.leave("lost on the way");
      const failed = () => problems.filter((problem) => problem.includes("could not hand over"));
      const { client, problems } = taking(hub, {
        onInput: () => {
          throw new Error("no view to show it in");
        },
      });
      await until(() => failed().length === 1, "the first message to be dropped with a notice");
      // The host is still broken and the viewer does not know: the next message
      // has to reach the host all the same, and be dropped with its own notice.
      hub.leave("new after the failure");
      await until(() => failed().length === 2, "the second message to reach the host");
      expect(hub.inbox).toHaveLength(0);
      await client.close();
    });

    it("hangs up on its held read when it is closed, leaving the text queued", async () => {
      const hub = new FakeHub();
      const { client } = taking(hub);
      await until(() => hub.waitingReads === 1, "the owner to be waiting");
      await client.close();
      expect(hub.waitingReads).toBe(0);
      hub.leave("after closing");
      await new Promise((resolve) => setTimeout(resolve, 60));
      // Nobody is left to read it: the hub keeps it, and the next session finds it.
      expect(hub.inbox.map((item) => item.text)).toEqual(["after closing"]);
    });

    it("does not read at all when the wait is switched off", async () => {
      const hub = new FakeHub();
      hub.leave("nobody comes to read it");
      const { client, incoming } = taking(hub, { inputWaitMs: 0 });
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(hub.requests.filter((request) => isInputRead(request.url))).toHaveLength(0);
      expect(incoming).toEqual([]);
      await client.close();
    });

    it("ignores a malformed entry instead of handing over nothing", async () => {
      const hub = new FakeHub();
      hub.answers[0] = {
        status: 200,
        body: { inputs: [{ id: "x" }, { id: "y", text: "" }, { id: "z", text: "usable", at: "t" }] },
      };
      const { client, incoming } = taking(hub);
      await until(() => incoming.length === 1, "the one usable message");
      expect(incoming).toEqual(["usable"]);
      await client.close();
    });
  });
});

describe("MirrorClient after a discard", () => {
  it("sends no reset of nothing, and no heartbeat, until the chat has a new event", async () => {
    const hub = new FakeHub();
    const { client } = clientFor(hub, { heartbeatMs: 20 });
    client.send(events(2));
    await until(() => hub.stored === 2, "the first two events");
    await client.dropped();
    const afterDelete = hub.requests.length;
    expect(hub.requests.at(-1)?.method).toBe("DELETE");
    // Several heartbeat periods: an empty `reset` here is what brought the copy
    // back, empty and untitled, on the hub.
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(hub.requests).toHaveLength(afterDelete);

    client.send(events(1));
    await until(() => hub.stored === 1, "the new copy");
    const first = hub.requests[afterDelete]!;
    expect(first.body?.reset).toBe(true);
    expect(first.body?.from).toBe(0);
    expect(first.body?.events).toHaveLength(1);
    await client.close();
  });

  it("stops reading the mailbox of a copy that went with the chat, and resumes with the next one", async () => {
    const hub = new FakeHub();
    const incoming: string[] = [];
    const { client } = clientFor(hub, {
      onInput: (items) => incoming.push(...items.map((item) => item.text)),
      inputWaitMs: 20,
      inputIdleMs: 20,
    });
    client.send(events(1));
    await until(() => hub.stored === 1, "the copy");
    await until(() => hub.requests.some((request) => isInputRead(request.url)), "a first read");
    await client.dropped();
    // A read already held may still come back once; after that, none.
    await new Promise((resolve) => setTimeout(resolve, 60));
    const reads = () => hub.requests.filter((request) => isInputRead(request.url)).length;
    const settled = reads();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(reads()).toBe(settled);

    client.send(events(1));
    hub.leave("for the new chat");
    await until(() => incoming.includes("for the new chat"), "the mailbox of the new copy");
    await client.close();
  });
});

describe("MirrorClient closing and large batches", () => {
  it("waits for a drain in flight before its last pump, so nothing queued behind it is lost", async () => {
    const hub = new FakeHub();
    let release: (() => void) | undefined;
    const slow: MirrorFetch = async (url, init) => {
      // The first batch is held on the wire until the test lets it go.
      if (hub.requests.length === 0) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return hub.fetch(url, init);
    };
    const { client } = clientFor(hub, { fetchImpl: slow, requestTimeoutMs: 5_000 });
    client.send(events(1));
    await until(() => release !== undefined, "the first batch on the wire");
    client.send(events(1, 1));
    const closing = client.close();
    release!();
    await closing;
    expect(hub.stored).toBe(2);
    expect(hub.requests.map((request) => request.body?.from)).toEqual([0, 1]);
  });

  it("halves the batch on 413 and carries on, instead of stopping", async () => {
    const hub = new FakeHub();
    // A hub whose body limit fits two events and no more.
    hub.onRequest = (index, target) => {
      const body = target.requests[index]?.body;
      if (body !== undefined && body.events.length > 2) {
        target.answers[index] = { status: 413, body: { error: "request body too large" } };
      }
    };
    const { client, problems } = clientFor(hub, { maxBatchEvents: 8 });
    client.send(events(8));
    await until(() => hub.stored === 8, "every event, in smaller batches");
    expect(client.givenUp).toBe(false);
    expect(hub.requests.map((request) => request.body?.events.length)).toEqual([8, 4, 2, 2, 2, 2]);
    expect(problems.some((problem) => problem.includes("too large"))).toBe(true);
    await client.close();
  });

  it("stops only when a single event is too large for the hub", async () => {
    const hub = new FakeHub();
    hub.onRequest = (index, target) => {
      target.answers[index] = { status: 413, body: { error: "request body too large" } };
    };
    const { client, problems } = clientFor(hub, { maxBatchEvents: 4 });
    client.send(events(4));
    await until(() => client.givenUp, "the mirror to give up");
    expect(hub.requests.map((request) => request.body?.events.length)).toEqual([4, 2, 1]);
    expect(problems.join(" ")).toContain("single event");
    await client.close();
  });

  it("retries a hub that could not write (503) and lands the same batch", async () => {
    const hub = new FakeHub();
    hub.answers[0] = { status: 503, body: { error: "the copy could not be written", code: "write_failed" } };
    const { client } = clientFor(hub);
    client.send(events(2));
    await until(() => hub.stored === 2, "the batch after the disk came back");
    expect(client.givenUp).toBe(false);
    expect(hub.requests.map((request) => request.body?.from)).toEqual([0, 0]);
    await client.close();
  });
});

describe("MirrorClient deleting a copy the hub did not let go of", () => {
  it("asks for the DELETE again on the heartbeat until it lands, and recreates nothing", async () => {
    const hub = new FakeHub();
    const { client, problems } = clientFor(hub, { heartbeatMs: 20 });
    client.send(events(2));
    await until(() => hub.stored === 2, "the copy");
    hub.offline = true;
    await client.dropped();
    expect(problems.some((problem) => problem.includes("asking again"))).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 60));
    hub.offline = false;
    await until(() => hub.stored === 0, "the DELETE to land");
    const deletes = () => hub.requests.filter((request) => request.method === "DELETE").length;
    const landed = deletes();
    await new Promise((resolve) => setTimeout(resolve, 100));
    // Landed once: no more DELETEs, and nothing else on the wire either.
    expect(deletes()).toBe(landed);
    expect(hub.requests.slice(2).every((request) => request.method === "DELETE")).toBe(true);
    await client.close();
  });

  it("stops asking once the client is closed", async () => {
    const hub = new FakeHub();
    const { client } = clientFor(hub, { heartbeatMs: 20 });
    client.send(events(1));
    await until(() => hub.stored === 1, "the copy");
    hub.answers[hub.requests.length] = { status: 503, body: { error: "busy" } };
    await client.dropped();
    await client.close();
    const count = hub.requests.length;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(hub.requests).toHaveLength(count);
  });

  it("says a 404 is a path the hub does not know, not a hub without mirrors", async () => {
    const hub = new FakeHub();
    hub.answers[0] = { status: 404, body: { error: "API route not found" } };
    const { client, problems } = clientFor(hub, { hubUrl: "https://user:secret@hub.local/prefix/" });
    client.send(events(1));
    await until(() => client.givenUp, "the mirror to give up");
    const said = problems.join(" ");
    expect(said).toContain("/prefix/api/mirror/chat-1/events");
    expect(said).toContain("path prefix");
    expect(said).not.toContain("does not accept mirrored chats");
    expect(said).not.toContain("secret");
    await client.close();
  });
});
