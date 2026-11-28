/**
 * The owner's half of a mirrored chat: a sink that posts to a hub.
 *
 * The rule this file exists to keep is that the mirror is a copy of the
 * transcript and never a participant in the session. Everything here runs
 * detached: `send` returns before any network work starts, no failure of the
 * hub reaches the caller, and the timers are unref'd so a CLI that has finished
 * its turn can exit with a batch still queued. A hub that is offline, slow,
 * full or gone costs this host nothing but memory it already spent: the queue
 * holds references to the events the recorder holds anyway, so the mirror adds
 * a list of pointers, not a second copy of the conversation.
 *
 * Consistency is the sequence, and the client is the one that has to live with
 * a wrong guess:
 *
 *   `acked`  how many events the hub has acknowledged. Each batch says
 *            `from: acked`, so a batch that is delivered twice is refused by
 *            the hub as out of sequence rather than written twice.
 *   `409`    the hub names the index it expects. The client sets `acked` there
 *            and sends again: that is how a hub that restarted, pruned by
 *            retention or lost a batch becomes consistent without any dialogue.
 *   `reset`  sent only when the hub's copy cannot be trusted — after the chat
 *            was discarded and the DELETE did not land, or when the hub claims
 *            more events than this chat ever produced. It replaces the copy
 *            from zero instead of appending to something wrong.
 *
 * What is refused for capacity (507) or authentication (401) stops the mirror
 * for this chat with one message: retrying those forever is noise, not work. A
 * body too large for the hub (413) halves the batch and tries again, and stops
 * only when a single event does not fit. A hub that could not write (5xx) is
 * retried with a backoff: its disk may come back.
 */

import type { TranscriptEvent } from "@localharness/protocol";
import type { MirrorOrigin, MirrorSink } from "./mirrorSink.js";

/** The HTTP seam, so a test can answer without a network. */
export interface MirrorFetchInit {
  /** `GET` exists for one thing only: the held read of the viewer's mailbox. */
  method: "GET" | "POST" | "DELETE";
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

export interface MirrorFetchReply {
  status: number;
  text(): Promise<string>;
}

export type MirrorFetch = (url: string, init: MirrorFetchInit) => Promise<MirrorFetchReply>;

export interface MirrorClientOptions {
  /** Hub origin, with or without a trailing slash: `http://pi.local:8080`. */
  hubUrl: string;
  /** This chat's id on the hub. A plain token: the hub rejects anything else. */
  id: string;
  /** The token from the hub's `--mirror-token-file`. */
  token: string;
  /** Where the chat really runs; shown to the viewer as it is sent. */
  origin: MirrorOrigin;
  /** Events per request. Default 64. */
  maxBatchEvents?: number;
  /** Quiet time before a queued batch goes out. Default 250 ms. */
  flushDelayMs?: number;
  /**
   * How often to tell the hub this chat is still talking, so its badge stays
   * "live" during a long tool call. Default 30 s; 0 disables it.
   */
  heartbeatMs?: number;
  /** Per-request timeout. Default 10 s. */
  requestTimeoutMs?: number;
  /** Backoff bounds for a retryable failure. Default 500 ms and 30 s. */
  minRetryDelayMs?: number;
  maxRetryDelayMs?: number;
  /**
   * Give up after this long of failing to reach the hub. Default 0: keep
   * trying, at the backoff ceiling, for as long as the session lives.
   */
  giveUpAfterMs?: number;
  /**
   * Optional second look at each event before it leaves, applied once per event
   * and off the session's path (here, in the pump, not in `send`). Absent, the
   * events go as the transcript holds them. See `createMirrorRedactor`.
   */
  redactEvent?: (event: TranscriptEvent) => TranscriptEvent;
  /**
   * Whether this chat will show a viewer the text it leaves. Asked before every
   * batch, so the hub's answer always matches what the owner wants right now:
   * an owner that stops offering input stops being offered input, with no
   * restart and no new request.
   *
   * Absent, it follows `onInput`: a host that said what to do with the text is a
   * host that wants it. This is the dimmer, not the switch — the switch is
   * `onInput`, and without it the copy never takes text.
   */
  acceptsInput?: () => boolean;
  /**
   * Text a viewer left, handed over as the hub gave it: oldest first, already
   * removed from the hub's queue by the read that returned it. What the host
   * does with it is the host's decision — showing it as a draft to confirm is
   * the only answer that keeps the owner in charge of the chat.
   *
   * This is the opt-in: absent, no read is ever made and the hub is never told
   * the owner takes text, which is what a client that has never heard of the
   * mailbox means.
   */
  onInput?: (items: readonly MirrorIncoming[]) => void;
  /**
   * How long the hub may hold the read open (`?wait`). Default 25 s; 0 stops
   * the owner from asking at all, whatever `acceptsInput` says.
   */
  inputWaitMs?: number;
  /**
   * How often to re-check `acceptsInput` while it is off, before the first read.
   * A local check on a timer, not a request. Default 5 s.
   */
  inputIdleMs?: number;
  /** Injectable for tests; default the global `fetch`. */
  fetchImpl?: MirrorFetch;
  /** Injectable for tests; default `Date.now()`. */
  now?: () => number;
  /** One line per degradation, for the host's log. Never called with a secret. */
  onProblem?: (message: string) => void;
}

/** One message a viewer left for the owner, as the hub hands it over. */
export interface MirrorIncoming {
  /** The hub's id for it; nothing here keys off it beyond not re-clearing. */
  id: string;
  /** Exactly what the viewer typed. No meaning attached, nothing run. */
  text: string;
  /** When it reached the hub, ISO. */
  at: string;
}

/** How many events the hub has, and what this chat has produced. */
export interface MirrorProgress {
  /** Events the hub acknowledged; also the `from` of the next batch. */
  acked: number;
  /** Events produced so far, whether or not they reached the hub. */
  produced: number;
}

const globalFetch = (globalThis as { fetch?: unknown }).fetch as
  | ((url: string, init: Record<string, unknown>) => Promise<{ status: number; text(): Promise<string> }>)
  | undefined;

function defaultFetch(url: string, init: MirrorFetchInit): Promise<MirrorFetchReply> {
  const call = globalFetch;
  if (call === undefined) return Promise.reject(new Error("no fetch available in this runtime"));
  return Promise.resolve(call(url, { ...init }));
}

/**
 * A mirror sink that posts batches to a hub and keeps its own sequence.
 *
 * Nothing here is reentrant: one request at a time, one batch of the queue per
 * request, and a new event arriving mid-request simply joins the next batch.
 */
export class MirrorClient implements MirrorSink {
  private readonly hubUrl: string;
  private readonly id: string;
  private readonly token: string;
  private readonly origin: MirrorOrigin;
  /** Events per request; halved when the hub answers 413, never below 1. */
  private maxBatchEvents: number;
  private readonly flushDelayMs: number;
  private readonly heartbeatMs: number;
  private readonly requestTimeoutMs: number;
  private readonly minRetryDelayMs: number;
  private readonly maxRetryDelayMs: number;
  private readonly giveUpAfterMs: number;
  private readonly fetchImpl: MirrorFetch;
  private readonly now: () => number;
  private readonly onProblem: (message: string) => void;
  private readonly redactEvent: ((event: TranscriptEvent) => TranscriptEvent) | undefined;
  private readonly wantsInput: () => boolean;
  private readonly inputSink: ((items: readonly MirrorIncoming[]) => void) | undefined;
  private readonly inputWaitMs: number;
  private readonly inputIdleMs: number;
  /** Events already looked at, so a retry never scans or copies one twice. */
  private readonly examined = new WeakSet<object>();

  /** Every event this chat produced, in order, from index 0. */
  private readonly produced: TranscriptEvent[] = [];
  /** Events the hub has. Always `<= produced.length`. */
  private acked = 0;
  /** The next batch must replace the hub's copy instead of appending. */
  private needsReset = false;
  /**
   * True after the first `send`, so an unrecorded chat never appears. Cleared
   * again when the chat is discarded: the heartbeat of a copy that was just
   * deleted would otherwise bring it back.
   */
  private touched = false;
  /**
   * The chat was discarded and nothing new has been produced since: there is no
   * copy on the hub, so there is no mailbox to read either. Cleared by the next
   * `send`, which starts a new copy.
   */
  private copyDropped = false;
  /**
   * The DELETE of a discarded chat did not land (hub unreachable, or a 5xx). It
   * is asked again on every heartbeat until the hub answers, the chat produces a
   * new event (whose reset replaces the copy anyway) or the client is closed.
   */
  private deletePending = false;
  /** A DELETE is on the wire, so the heartbeat does not send a second one. */
  private deleting = false;
  /** Set when continuing is pointless: wrong token, full hub, malformed body. */
  private stopped = false;
  private closed = false;
  /** The pump running right now, so `close` can wait for it before the last one. */
  private pumping: Promise<void> | undefined;
  /** When the retries started failing, to honour `giveUpAfterMs`. */
  private failingSince = 0;
  private retryDelay = 0;
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  /** The in-flight request, so `close` can cut it short. */
  private inFlight: AbortController | undefined;
  /** The held input read, separate from the batch: it sleeps for tens of seconds. */
  private inputInFlight: AbortController | undefined;
  private inputTimer: ReturnType<typeof setTimeout> | undefined;
  /** True when asking this hub for input is pointless: no route, or no token. */
  private inputStopped = false;
  private inputRetryDelay = 0;

  constructor(options: MirrorClientOptions) {
    this.hubUrl = options.hubUrl.replace(/\/+$/u, "");
    this.id = options.id;
    this.token = options.token;
    this.origin = options.origin;
    this.maxBatchEvents = Math.max(1, options.maxBatchEvents ?? 64);
    this.flushDelayMs = Math.max(0, options.flushDelayMs ?? 250);
    this.heartbeatMs = Math.max(0, options.heartbeatMs ?? 30_000);
    this.requestTimeoutMs = Math.max(1_000, options.requestTimeoutMs ?? 10_000);
    this.minRetryDelayMs = Math.max(50, options.minRetryDelayMs ?? 500);
    this.maxRetryDelayMs = Math.max(this.minRetryDelayMs, options.maxRetryDelayMs ?? 30_000);
    this.giveUpAfterMs = Math.max(0, options.giveUpAfterMs ?? 0);
    this.fetchImpl = options.fetchImpl ?? defaultFetch;
    this.now = options.now ?? Date.now;
    this.onProblem = options.onProblem ?? (() => undefined);
    this.redactEvent = options.redactEvent;
    this.inputSink = options.onInput;
    // `onInput` is the opt-in and this is the dimmer over it: a host that said
    // where the text goes wants it, until it says otherwise. Read lazily, so the
    // order of the two assignments above cannot matter.
    this.wantsInput = options.acceptsInput ?? (() => this.inputSink !== undefined);
    // The hub clamps the wait at 60 s; asking for more would only make the
    // owner's read look different from what it is.
    this.inputWaitMs = Math.max(0, Math.min(options.inputWaitMs ?? 25_000, 60_000));
    this.inputIdleMs = Math.max(250, options.inputIdleMs ?? 5_000);
    if (this.heartbeatMs > 0) {
      this.heartbeatTimer = setInterval(() => this.kick(), this.heartbeatMs);
      this.heartbeatTimer.unref?.();
    }
    // The mailbox is read only by a host that said what to do with the text. An
    // owner that never offered input never sends the flag and never asks.
    if (this.inputSink !== undefined && this.inputWaitMs > 0) this.scheduleInputs(0);
  }

  /** Where the copy lives, for the host's log line. */
  get target(): string {
    return `${this.hubUrl}/api/mirror/${encodeURIComponent(this.id)}`;
  }

  /** Where batches go: the copy's own path plus `/events`. */
  get eventsUrl(): string {
    return `${this.target}/events`;
  }

  /** Where the text a viewer left is read back from. */
  get inputsUrl(): string {
    return `${this.target}/input`;
  }

  /** What the hub has, as the host may want to report it. */
  progress(): MirrorProgress {
    return { acked: this.acked, produced: this.produced.length };
  }

  /** True once the mirror gave up: the chat keeps running, unmirrored. */
  get givenUp(): boolean {
    return this.stopped;
  }

  /** True once `close` was called: nothing this client does starts new work. */
  get isClosed(): boolean {
    return this.closed;
  }

  send(events: readonly TranscriptEvent[]): void {
    if (this.stopped || this.closed || events.length === 0) return;
    this.touched = true;
    this.copyDropped = false;
    // The reset that carries this event replaces whatever the hub still holds.
    this.deletePending = false;
    for (const event of events) this.produced.push(event);
    this.schedule();
  }

  /**
   * The owner just opened the mailbox: read now, not when the idle timer fires.
   *
   * While the offer was closed the loop slept on `inputIdleMs` instead of polling
   * a link that costs, which is right until the owner changes their mind — then
   * that sleep is the reason a message someone already typed sits unanswered for
   * seconds. A read already open needs nothing: the hub wakes it when text arrives.
   */
  inputsChanged(): void {
    if (this.closed || this.stopped || this.inputStopped || this.inputSink === undefined) return;
    if (this.inputTimer !== undefined) {
      clearTimeout(this.inputTimer);
      this.inputTimer = undefined;
    }
    if (this.inputInFlight !== undefined) return;
    this.scheduleInputs(0);
  }

  async dropped(): Promise<void> {
    // The chat is gone; its copy goes with it. Whatever the answer, this chat
    // starts from nothing again, and the next one to appear must replace the
    // hub's copy rather than append to the discarded one. Until then nothing
    // goes out: no heartbeat, no reset of nothing, no read of a mailbox that
    // went with the copy — any of them would bring an empty copy back.
    this.produced.length = 0;
    this.acked = 0;
    this.needsReset = true;
    this.touched = false;
    this.copyDropped = true;
    if (this.stopped || this.closed) return;
    await this.deleteCopy();
  }

  /**
   * One DELETE of the hub's copy. A hub that could not be reached, or that
   * failed on its side (5xx), leaves `deletePending` set, and the heartbeat asks
   * again: otherwise the copy of a discarded chat would sit on the hub until
   * retention. A refusal (401, 403) is final and is said once.
   */
  private async deleteCopy(): Promise<void> {
    if (this.deleting) return;
    this.deleting = true;
    try {
      const reply = await this.request("DELETE");
      if (reply.status >= 500) {
        this.deletePending = true;
        this.problem(`hub could not delete the copy (HTTP ${reply.status}): asking again on the next heartbeat`);
      } else {
        this.deletePending = false;
        if (reply.status >= 400 && reply.status !== 404) {
          this.problem(`hub refused to delete the copy (HTTP ${reply.status})`);
        }
      }
    } catch {
      if (this.closed) return;
      this.deletePending = true;
      this.problem("hub unreachable while deleting the copy: asking again on the next heartbeat");
    } finally {
      this.deleting = false;
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    // Closed first: no send, timer or heartbeat may start new work from here on.
    this.closed = true;
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    if (this.inputTimer !== undefined) {
      clearTimeout(this.inputTimer);
      this.inputTimer = undefined;
    }
    // One last bounded attempt at what is queued. Closing a session is not the
    // moment to wait out a retry cycle on a hub that is not answering: the copy
    // is behind by whatever did not make it, and the next batch realigns it.
    // A drain already in flight is waited for first, inside the same bound:
    // the final pump would otherwise find it running, return at once, and the
    // events queued behind that request would be lost with the session.
    const last = async (): Promise<void> => {
      if (this.pumping !== undefined) await this.pumping;
      if (this.produced.length > this.acked && !this.stopped) await this.pump("final");
    };
    if (this.pumping !== undefined || this.produced.length > this.acked) {
      await Promise.race([last(), delay(this.requestTimeoutMs)]);
    }
    this.inFlight?.abort();
    // A held mailbox read is the one request that outlives everything else here
    // by design, so it is cut short rather than left to answer into a session
    // that no longer exists. What the hub was holding stays queued there, which
    // is the hub's half of the same promise.
    this.inputInFlight?.abort();
  }

  /** Debounced wake-up of the pump; several sends in a row mean one request. */
  private schedule(): void {
    if (this.closed || this.stopped || this.flushTimer !== undefined) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.pump("drain");
    }, this.flushDelayMs);
    this.flushTimer.unref?.();
  }

  /**
   * The heartbeat: a DELETE that did not land yet, else the events that queued
   * up, or a batch of nothing.
   */
  private kick(): void {
    if (this.closed || this.stopped) return;
    if (this.deletePending) {
      // Only while the chat is still empty: a new event clears the flag, and
      // its reset is what replaces the copy from then on.
      if (this.produced.length === 0 && this.pumping === undefined) void this.deleteCopy();
      return;
    }
    if (!this.touched) return;
    void this.pump("heartbeat");
  }

  /** Wake the mailbox read after `ms`. One timer, so two reads never overlap. */
  private scheduleInputs(ms: number): void {
    if (this.closed || this.inputStopped || this.inputTimer !== undefined) return;
    this.inputTimer = setTimeout(() => {
      this.inputTimer = undefined;
      void this.readInputsOnce();
    }, ms);
    this.inputTimer.unref?.();
  }

  /**
   * One held read of the hub's mailbox, then the next.
   *
   * This is what makes a phone feel live without a hub that can reach the owner:
   * the read stays open and the hub answers the moment someone leaves text, so
   * nothing is polled over a link that costs. While `acceptsInput` is off no
   * request is made at all — the flag is re-checked locally on a timer.
   */
  private async readInputsOnce(): Promise<void> {
    if (this.closed || this.inputStopped) return;
    // `stopped` is the batch pump giving up on this hub: reading its mailbox
    // would be asking a stranger, and the mirror is already off for this chat.
    // A discarded chat has no copy and so no mailbox: the hub would answer 404
    // every few seconds for as long as the session lives.
    if (this.stopped || this.copyDropped || !this.wantsInput()) {
      this.scheduleInputs(this.inputIdleMs);
      return;
    }
    const controller = new AbortController();
    this.inputInFlight = controller;
    // The wait belongs to the hub, the timeout to us: a hub that holds the read
    // and then says nothing must not hang the owner's process forever.
    const timer = setTimeout(() => controller.abort(), this.inputWaitMs + this.requestTimeoutMs);
    timer.unref?.();
    const startedAt = this.now();
    let status = 0;
    let payload = "";
    try {
      const reply = await this.fetchImpl(`${this.inputsUrl}?wait=${this.inputWaitMs}`, {
        method: "GET",
        headers: { authorization: `Bearer ${this.token}` },
        signal: controller.signal,
      });
      status = reply.status;
      payload = await reply.text();
    } catch (error) {
      clearTimeout(timer);
      if (this.inputInFlight === controller) this.inputInFlight = undefined;
      if (this.closed) return;
      this.inputRetryDelay = Math.min(
        Math.max(this.inputRetryDelay, this.minRetryDelayMs) * 2,
        this.maxRetryDelayMs,
      );
      this.problem(`hub unreachable while reading viewer text: ${messageOf(error)}`);
      this.scheduleInputs(this.inputRetryDelay);
      return;
    }
    clearTimeout(timer);
    if (this.inputInFlight === controller) this.inputInFlight = undefined;
    if (this.closed) return;

    if (status === 200) {
      this.inputRetryDelay = 0;
      const items = readIncoming(payload);
      if (items.length > 0) {
        try {
          this.inputSink?.(items);
        } catch {
          // The text is already off the hub: a host that cannot show it is not a
          // reason to stop reading, but it is a reason to say it was dropped.
          this.problem(`could not hand over ${items.length} message(s) left for this chat`);
        }
        this.scheduleInputs(0);
        return;
      }
      // An empty answer that came back at once means the hub is not holding the
      // read the way this client expects; asking again immediately would spin.
      this.scheduleInputs(this.now() - startedAt < 1_000 ? this.inputIdleMs : 0);
      return;
    }
    if (status === 401 || status === 400) {
      // Either this hub has no mailbox at all — a hub older than this feature
      // answers the path with the token it does not share — or it refuses the
      // request as shaped. Asking again cannot change either.
      this.inputStopped = true;
      this.problem(
        status === 401
          ? "this hub does not offer viewer text to the owner: watching only"
          : "this hub refused the read for viewer text: watching only",
      );
      return;
    }
    // 404 is the copy not existing yet (the first batch has not landed) and 5xx
    // is a hub having a bad minute: both are worth another read later.
    this.problem(`hub answered HTTP ${status} while reading viewer text`);
    this.scheduleInputs(this.inputIdleMs);
  }

  /**
   * Drain the queue, one request at a time. Never rejects: every failure is
   * either retried after a backoff or ends the mirror with one message.
   */
  private pump(mode: "drain" | "heartbeat" | "final" = "drain"): Promise<void> {
    if (this.pumping !== undefined) return this.pumping;
    if (this.stopped || (this.closed && mode !== "final")) return Promise.resolve();
    const run = this.drain(mode).finally(() => {
      if (this.pumping === run) this.pumping = undefined;
    });
    this.pumping = run;
    return run;
  }

  /** The body of `pump`: one request at a time until the queue is empty. */
  private async drain(mode: "drain" | "heartbeat" | "final"): Promise<void> {
    const final = mode === "final";
    try {
      for (;;) {
        if (this.stopped || (this.closed && !final)) return;
        const batch = this.nextBatch(mode === "heartbeat");
        if (batch === undefined) return;
        const outcome = await this.deliver(batch);
        if (outcome === "sent") {
          this.acked += batch.events.length;
          this.needsReset = false;
          this.retryDelay = 0;
          this.failingSince = 0;
          // A batch of nothing is the end of the queue, not a step in it: the
          // next heartbeat belongs to the timer, never to this loop.
          if (batch.events.length === 0) return;
          continue;
        }
        if (outcome === "retry") {
          const waited = this.markFailing();
          if (waited === undefined) return;
          await delay(waited);
          continue;
        }
        // A smaller batch is a different request, not the same one again: it
        // goes at once, with no backoff.
        if (outcome === "smaller") continue;
        return;
      }
    } catch (error) {
      // Unreachable by construction; kept so a bug here cannot surface as an
      // unhandled rejection in the host process.
      this.problem(`mirror failed unexpectedly: ${messageOf(error)}`);
      this.stopped = true;
    }
  }

  /**
   * The next request body, or undefined when there is nothing to say. A batch
   * of nothing — the heartbeat — is only made when the timer asked for one: a
   * drain that found the queue empty must end, not start reporting liveness
   * the hub never asked for.
   */
  private nextBatch(allowHeartbeat: boolean):
    | { from: number; events: readonly TranscriptEvent[]; reset: boolean }
    | undefined {
    if (this.needsReset) {
      // A reset of nothing would only recreate, empty, the copy a discard just
      // deleted. The reset waits for the first event of the new chat instead.
      if (this.produced.length === 0) return undefined;
      return { from: 0, events: this.take(0), reset: true };
    }
    if (this.produced.length > this.acked) {
      return { from: this.acked, events: this.take(this.acked), reset: false };
    }
    // Nothing queued: only the heartbeat keeps the copy marked live, and only
    // once there is something mirrored — an unrecorded chat must not appear.
    if (allowHeartbeat && this.produced.length > 0) {
      return { from: this.acked, events: [], reset: false };
    }
    return undefined;
  }

  /**
   * Up to a batch of events from `start`, each looked at by the redactor once.
   * The masked copy replaces the reference in `produced` — the recorder's own
   * object is never touched, and a retry sends what was already scrubbed
   * instead of scanning the same event a second time.
   */
  private take(start: number): TranscriptEvent[] {
    const redact = this.redactEvent;
    const end = Math.min(start + this.maxBatchEvents, this.produced.length);
    const events: TranscriptEvent[] = [];
    for (let index = start; index < end; index += 1) {
      const event = this.produced[index]!;
      if (redact === undefined || this.examined.has(event)) {
        events.push(event);
        continue;
      }
      const copy = redact(event);
      this.examined.add(copy);
      this.produced[index] = copy;
      events.push(copy);
    }
    return events;
  }

  /** One request, translated into what the pump has to do next. */
  private async deliver(batch: {
    from: number;
    events: readonly TranscriptEvent[];
    reset: boolean;
  }): Promise<"sent" | "retry" | "smaller" | "stop"> {
    let body: string;
    try {
      body = JSON.stringify({
        from: batch.from,
        events: batch.events,
        ...(batch.reset ? { reset: true } : {}),
        origin: this.origin,
        // Said again with every batch, so what the hub offers always matches what
        // this owner wants at that moment. A client with nowhere to put the text
        // says nothing at all, which is the same as saying no.
        ...(this.inputSink === undefined ? {} : { acceptsInput: this.wantsInput() }),
      });
    } catch (error) {
      this.problem(`could not encode a batch: ${messageOf(error)}`);
      this.stopped = true;
      return "stop";
    }
    let status = 0;
    let payload = "";
    try {
      const reply = await this.request("POST", body);
      status = reply.status;
      payload = await reply.text();
    } catch (error) {
      if (this.closed) return "stop";
      this.problem(`hub unreachable: ${messageOf(error)}`);
      return "retry";
    }
    if (status === 200) {
      const stored = readStored(payload);
      if (stored !== undefined && stored !== batch.from + batch.events.length) {
        // The hub disagrees about how much it holds. Trust it and realign.
        this.problem(`hub reports ${stored} events stored, expected ${batch.from + batch.events.length}`);
        this.acked = Math.min(stored, this.produced.length);
        if (stored > this.produced.length) this.needsReset = true;
        return "retry";
      }
      return "sent";
    }
    if (status === 409) {
      const expected = readExpected(payload);
      if (expected === undefined) return "retry";
      if (expected > this.produced.length) {
        // The hub holds more than this chat ever produced: same id, different
        // chat. Replace it rather than append to a stranger's transcript.
        this.needsReset = true;
        this.problem(`hub has ${expected} events for this id, resending from the start`);
        return "retry";
      }
      this.problem(`hub is at ${expected}, this host was at ${this.acked}: resending`);
      this.acked = expected;
      return "retry";
    }
    if (status === 401 || status === 404) {
      // A hub started without `--mirror-token-file` has no mirror routes, so it
      // answers 401 like a wrong token; a 404 is a path the hub does not know —
      // usually a hub URL with the wrong path prefix.
      this.problem(
        status === 401
          ? "hub rejected the mirror token, or does not accept mirrored chats: mirroring stopped for this chat"
          : `hub has no mirror route at ${pathOf(this.eventsUrl)} (HTTP 404; check the hub URL and its path prefix): mirroring stopped for this chat`,
      );
      this.stopped = true;
      return "stop";
    }
    if (status === 507) {
      this.problem("hub has no room for this mirror: mirroring stopped for this chat");
      this.stopped = true;
      return "stop";
    }
    if (status === 413) {
      // The request was too large for the hub, not wrong: half as many events
      // fit better. Only a single event that is still too large ends the mirror.
      if (batch.events.length > 1) {
        this.maxBatchEvents = Math.max(1, Math.floor(batch.events.length / 2));
        this.problem(`hub refused a batch as too large: sending ${this.maxBatchEvents} event(s) per request`);
        return "smaller";
      }
      this.problem("hub refused a single event as too large: mirroring stopped for this chat");
      this.stopped = true;
      return "stop";
    }
    if (status >= 400 && status < 500) {
      this.problem(`hub rejected the batch (HTTP ${status}): mirroring stopped`);
      this.stopped = true;
      return "stop";
    }
    this.problem(`hub answered HTTP ${status}`);
    return "retry";
  }

  /** The HTTP call, with the token and the per-request timeout. */
  private request(method: "POST" | "DELETE", body?: string): Promise<MirrorFetchReply> {
    const controller = new AbortController();
    this.inFlight = controller;
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    timer.unref?.();
    const clear = (): void => {
      clearTimeout(timer);
      if (this.inFlight === controller) this.inFlight = undefined;
    };
    // Two paths, not one: batches go to `/events`, the deletion to the chat.
    return this.fetchImpl(method === "POST" ? this.eventsUrl : this.target, {
      method,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.token}`,
      },
      ...(body === undefined ? {} : { body }),
      signal: controller.signal,
    })
      .then(
        (reply) => {
          clear();
          return reply;
        },
        (error: unknown) => {
          clear();
          throw error;
        },
      );
  }

  /**
   * The next backoff, or undefined when the mirror has tried long enough.
   * Returning undefined is the `giveUpAfterMs` exit: a hub that has been down
   * for an hour is not going to be reached by the next attempt either, and a
   * session should not carry a retry loop forever.
   */
  private markFailing(): number | undefined {
    const at = this.now();
    if (this.failingSince === 0) {
      this.failingSince = at;
      this.retryDelay = this.minRetryDelayMs;
    } else {
      this.retryDelay = Math.min(this.retryDelay * 2, this.maxRetryDelayMs);
    }
    if (this.giveUpAfterMs > 0 && at - this.failingSince >= this.giveUpAfterMs) {
      this.problem("hub unreachable for too long: mirroring stopped for this chat");
      this.stopped = true;
      return undefined;
    }
    return this.retryDelay;
  }

  private problem(message: string): void {
    try {
      this.onProblem(message);
    } catch {
      // A host that cannot log is not a reason to stop mirroring.
    }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/** The path of a URL, for a log line: never its credentials or its host. */
function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return "the copy's path";
  }
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/** `stored` from a successful ingest, when the hub sent one. */
function readStored(payload: string): number | undefined {
  const value = parseObject(payload);
  const stored = value?.stored;
  return typeof stored === "number" && Number.isSafeInteger(stored) ? stored : undefined;
}

/** The `inputs` of a successful read, oldest first, ignoring anything malformed. */
function readIncoming(payload: string): MirrorIncoming[] {
  const list = parseObject(payload)?.inputs;
  if (!Array.isArray(list)) return [];
  const items: MirrorIncoming[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Partial<MirrorIncoming>;
    if (typeof record.text !== "string" || record.text === "") continue;
    items.push({
      id: typeof record.id === "string" ? record.id : "",
      text: record.text,
      at: typeof record.at === "string" ? record.at : "",
    });
  }
  return items;
}

/** `expected` from a sequence refusal. */
function readExpected(payload: string): number | undefined {
  const value = parseObject(payload);
  const expected = value?.expected;
  return typeof expected === "number" && Number.isSafeInteger(expected) ? expected : undefined;
}

function parseObject(payload: string): Record<string, unknown> | undefined {
  if (payload === "") return undefined;
  try {
    const value: unknown = JSON.parse(payload);
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}
