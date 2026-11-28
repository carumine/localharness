/**
 * The HTTP surface of a mirrored chat, split by who is calling.
 *
 * Two callers reach these paths and they are not the same caller. The owner is
 * the machine where the chat actually runs — a CLI on a laptop, an editor
 * session, another host — and it pushes copies of its events. The viewer is a
 * page open on this hub, watching one of those copies. They authenticate
 * differently and they must not be able to do each other's job:
 *
 *   owner   `Authorization: Bearer <mirror token>` — writes its copies and reads
 *           back what a viewer left. The mirror token is not the host's shared
 *           token and grants nothing else: not the page, not the session, not
 *           `/api/messages`. It is dispatched before the shared-token check
 *           because its caller has no session cookie and is not a browser, so
 *           the same-origin gate that guards every mutation of the real session
 *           does not apply to it either.
 *   viewer  the page's own cookie or the shared token — reads a copy, and may
 *           leave one thing: text for the owner. That POST is the only mirror
 *           route a browser reaches with a body, and it is answered below the
 *           same-origin and content-type checks, never above them. What comes
 *           back is text, never an action: the hub runs nothing, and the owner
 *           decides whether the text becomes a message in a chat it controls.
 *
 * A hub started without `--mirror-token-file` never builds this class, so none
 * of these paths is a route there: an owner's request falls into the hub's
 * ordinary authentication and is refused with 401, and a page asking for the
 * list gets the 405 of any path the router does not serve.
 *
 * The mirror token is one trust domain shared by every owner of a hub: whoever
 * holds it may write, replace or delete any copy on it, not only its own. Give
 * it to machines that are all yours, or run one hub per trust domain.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { bearerToken, tokenMatches } from "./authToken.js";
import type { MirrorChat, MirrorInput, MirrorStore } from "./mirrorStore.js";
import { MIRROR_INPUT_MAX_CHARS, MIRROR_LIVE_WINDOW_MS } from "./mirrorStore.js";

/** The response helpers the host already owns; passed in to avoid a cycle. */
export interface MirrorHttp {
  json(response: ServerResponse, status: number, value: unknown): void;
  text(response: ServerResponse, status: number, body: string): void;
  readJson(request: IncomingMessage): Promise<Record<string, unknown>>;
}

/** What the routes publish to the pages attached to the hub's stream. */
export interface MirrorPublisher {
  publish(message: unknown): void;
}

export interface MirrorRouteDeps {
  store: MirrorStore;
  broker: MirrorPublisher;
  /** The `--mirror-token-file` secret: what every owner presents. */
  mirrorToken: string;
  http: MirrorHttp;
  /** Injectable for tests; default `Date.now()`. */
  now?: () => number;
}

const OWNER_EVENTS = /^\/api\/mirror\/([^/]+)\/events$/;
const OWNER_CHAT = /^\/api\/mirror\/([^/]+)$/;
/** Owner: read back what a viewer left. Viewer: leave it. Same path, other verb. */
const MIRROR_INPUT = /^\/api\/mirror\/([^/]+)\/input$/;
/**
 * How long an owner may ask the hub to hold its read open. Bounded so a client
 * that sets `?wait=3600` cannot park a socket on a small hub indefinitely; a
 * value over the ceiling is clamped rather than refused, because the intent —
 * "wake me when there is something" — is legitimate and the clamp is harmless.
 */
export const MIRROR_INPUT_MAX_WAIT_MS = 60_000;

/** One entry of the list a page draws: the copy plus whether it is still talking. */
interface MirrorChatView extends MirrorChat {
  live: boolean;
  /** Messages waiting for the owner right now, so the row can say "1 waiting". */
  pending: number;
}

/** Why an owner's held read came back. */
type InputWake = "input" | "timeout" | "closed";

/** One owner read being held open: woken by text, or stopped by its own caller. */
interface HeldRead {
  wake(): void;
  stop(): void;
}

export class MirrorRoutes {
  private readonly store: MirrorStore;
  private readonly broker: MirrorPublisher;
  private readonly mirrorToken: string;
  private readonly http: MirrorHttp;
  private readonly now: () => number;
  /**
   * Owners whose read is being held, by chat. Leaving text wakes them all, and
   * each one unregisters itself the moment it returns, so a hub never keeps a
   * socket it has stopped answering.
   */
  private readonly inputWaiters = new Map<string, Set<HeldRead>>();

  constructor(deps: MirrorRouteDeps) {
    this.store = deps.store;
    this.broker = deps.broker;
    this.mirrorToken = deps.mirrorToken;
    this.http = deps.http;
    this.now = deps.now ?? Date.now;
  }

  /**
   * Owner-side routes. Returns true when the request was one of them and has
   * been answered; false means "not mine, carry on with the normal checks".
   */
  async handleOwner(
    request: IncomingMessage,
    response: ServerResponse,
    method: string,
    url: URL,
  ): Promise<boolean> {
    const eventsMatch = OWNER_EVENTS.exec(url.pathname);
    const inputMatch = eventsMatch === null ? MIRROR_INPUT.exec(url.pathname) : null;
    const chatMatch =
      eventsMatch === null && inputMatch === null ? OWNER_CHAT.exec(url.pathname) : null;
    const rawId = eventsMatch?.[1] ?? inputMatch?.[1] ?? chatMatch?.[1];
    if (rawId === undefined) return false;
    // Only the verbs that belong to an owner. A `GET` on the events path is the
    // page reading a copy, and a `POST` on the input path is the page leaving
    // text: both are left to the ordinary checks, where the session cookie and
    // the same-origin gate decide. Claiming these paths for every verb would
    // hide the viewer's route behind the owner's.
    if (eventsMatch !== null && method !== "POST") return false;
    if (chatMatch !== null && method !== "DELETE") return false;
    if (inputMatch !== null && method !== "GET") return false;
    if (!tokenMatches(bearerToken(request.headers.authorization), this.mirrorToken)) {
      this.http.json(response, 401, { error: "unauthorized" });
      return true;
    }
    const id = decodeId(rawId);
    if (id === undefined) {
      this.http.json(response, 404, { error: "no mirrored chat with that id" });
      return true;
    }

    if (inputMatch !== null) {
      await this.handOverInput(response, request, id, url);
      return true;
    }

    if (chatMatch !== null) {
      const removed = await this.store.drop(id);
      await this.publishChats();
      this.http.json(response, 200, { ok: true, removed });
      return true;
    }

    let body: Record<string, unknown>;
    try {
      body = await this.http.readJson(request);
    } catch (error) {
      const status = (error as { statusCode?: number }).statusCode ?? 400;
      this.http.json(response, status, { error: String((error as Error).message) });
      return true;
    }
    const events = Array.isArray(body.events) ? body.events : undefined;
    if (events === undefined || !Number.isSafeInteger(body.from)) {
      this.http.json(response, 400, { error: "expected { from: number, events: [...] }" });
      return true;
    }
    const result = await this.store.ingest(id, {
      from: body.from as number,
      events,
      ...(body.reset === true ? { reset: true } : {}),
      ...(isRecord(body.origin) ? { origin: body.origin } : {}),
      // Forwarded only when the owner actually said so: an older client that
      // sends neither value means "no input", which is what the store already
      // holds, and a `false` here must be able to take the offer back.
      ...(typeof body.acceptsInput === "boolean" ? { acceptsInput: body.acceptsInput } : {}),
    });
    if (!result.ok) {
      if (result.reason === "sequence") {
        this.http.json(response, 409, { error: "sequence", expected: result.expected });
      } else if (result.reason === "invalid") {
        this.http.json(response, 400, {
          error: "events must be transcript records, and a reset must start at 0",
        });
      } else if (result.reason === "write-failed") {
        // The hub's disk, not the owner's batch: 503 is what an owner retries,
        // and the same batch will land once the disk takes writes again.
        this.http.json(response, 503, { error: "the copy could not be written", code: "write_failed" });
      } else {
        this.http.json(response, 507, { error: result.reason });
      }
      return true;
    }
    if (result.chat === undefined) {
      // Nothing was stored and no copy exists now. A reset that removed one is
      // a change the pages have to hear about; a heartbeat for nothing is not.
      if (result.removed) {
        this.broker.publish({ type: "mirror_reset", id });
        await this.publishChats();
      }
      this.http.json(response, 200, { ok: true, stored: 0 });
      return true;
    }
    if (body.reset === true) this.broker.publish({ type: "mirror_reset", id: result.chat.id });
    if (events.length > 0) {
      this.broker.publish({ type: "mirror_batch", id: result.chat.id, from: result.chat.stored - events.length, events });
    }
    await this.publishChats();
    this.http.json(response, 200, { ok: true, stored: result.chat.stored });
    return true;
  }

  /**
   * Viewer-side routes, reached only after the hub's own authentication.
   * Returns true when the request was answered here.
   */
  async handleViewer(
    response: ServerResponse,
    method: string,
    url: URL,
  ): Promise<boolean> {
    if (method !== "GET") return false;
    if (url.pathname === "/api/mirror") {
      this.http.json(response, 200, { chats: await this.list() });
      return true;
    }
    const match = OWNER_EVENTS.exec(url.pathname);
    if (match === null) return false;
    const id = decodeId(match[1]!);
    const chat = id === undefined ? undefined : await this.store.get(id);
    if (chat === undefined) {
      this.http.json(response, 404, { error: "no mirrored chat with that id" });
      return true;
    }
    this.http.json(response, 200, { chat: await this.view(chat), events: await this.store.read(chat.id) });
    return true;
  }

  /**
   * The one mutation a viewer may make on a mirrored chat: leave text for the
   * owner. Called from the host's mutation section, after the same-origin and
   * content-type checks, so a foreign web page cannot fill someone's hub with
   * messages it will never see. Returns true when the request was answered here.
   */
  async handleMutation(
    response: ServerResponse,
    url: URL,
    body: Record<string, unknown>,
  ): Promise<boolean> {
    const match = MIRROR_INPUT.exec(url.pathname);
    if (match === null) return false;
    const decoded = decodeId(match[1]!);
    const chat = decoded === undefined ? undefined : await this.store.get(decoded);
    if (chat === undefined) {
      this.http.json(response, 404, { error: "no mirrored chat with that id" });
      return true;
    }
    const id = chat.id;
    if (typeof body.text !== "string") {
      this.http.json(response, 400, { error: "text must be a string" });
      return true;
    }
    const result = await this.store.queueInput(id, body.text);
    if (!result.ok) {
      // Each refusal gets the status that says who has to do something: 409 the
      // owner (it stopped offering input), 429 the viewer (it typed faster than
      // the owner reads), 503 the hub (its disk; worth trying again), 400 the
      // request as sent.
      switch (result.reason) {
        case "no-input":
          this.http.json(response, 409, {
            error: "this chat does not take text from a viewer",
            code: "input_refused",
          });
          return true;
        case "queue-full":
          this.http.json(response, 429, {
            error: "the owner has not picked up the messages already waiting",
            code: "queue_full",
          });
          return true;
        case "write-failed":
          this.http.json(response, 503, { error: "the message could not be stored", code: "write_failed" });
          return true;
        default:
          this.http.json(response, 400, {
            error: `text must be between 1 and ${MIRROR_INPUT_MAX_CHARS} characters`,
            code: "invalid",
          });
          return true;
      }
    }
    this.wakeInputWaiters(id);
    await this.publishChats();
    this.http.json(response, 202, { accepted: true, pending: result.pending });
    return true;
  }

  /** The list with the liveness the page shows, computed here rather than per client. */
  async list(): Promise<MirrorChatView[]> {
    const chats = await this.store.list();
    const views: MirrorChatView[] = [];
    for (const chat of chats) views.push(await this.view(chat));
    return views;
  }

  private async view(chat: MirrorChat): Promise<MirrorChatView> {
    return {
      ...chat,
      live: this.now() - Date.parse(chat.lastSeenAt) <= MIRROR_LIVE_WINDOW_MS,
      pending: await this.store.pendingInputs(chat.id),
    };
  }

  /**
   * Give an owner everything a viewer left, and clear the queue.
   *
   * With `?wait=<ms>` an empty queue holds the read open instead of answering
   * at once, so an idle owner is not reduced to polling a hub over a link it
   * pays for. The wait is bounded, and the part that matters: a read whose
   * owner disappears leaves the queue exactly as it was, because text is only
   * removed once there is someone to hand it to.
   */
  private async handOverInput(
    response: ServerResponse,
    request: IncomingMessage,
    id: string,
    url: URL,
  ): Promise<void> {
    const wait = inputWaitMs(url.searchParams.get("wait"));
    // Armed before the first read: a message arriving in the gap between finding
    // the queue empty and registering the waiter would otherwise sleep here
    // until the timeout with something waiting right next to it.
    const held = this.armInputWait(id, request, wait);
    let items: MirrorInput[] = await this.store.peekInputs(id);
    if (items.length === 0 && wait > 0) {
      const reason = await held.promise;
      // The owner hung up while its read was held: nothing was handed to anyone,
      // so nothing is removed. A viewer's text waits for the next read instead.
      if (reason === "closed") return;
      if (reason === "input") items = await this.store.peekInputs(id);
    }
    held.stop();
    this.http.json(response, 200, { inputs: items });
    if (items.length === 0) return;
    // The bytes go out first and the queue is emptied after, because a hub that
    // emptied first would hand the text to a socket that had already hung up.
    // What remains open is the window between writing and the peer refusing it:
    // closing that would take an acknowledgement from the owner, and this queue
    // is deliberately at-least-once — a message the owner never saw is one the
    // viewer can type again, which is a better failure than a hub that cannot
    // answer for what it delivered.
    if (!response.destroyed && !request.destroyed) {
      await this.store.clearInputs(id, items.map((item) => item.id));
      await this.publishChats();
    }
  }

  /** Register one held owner read; see `handOverInput` for why it exists. */
  private armInputWait(id: string, request: IncomingMessage, waitMs: number): {
    promise: Promise<InputWake>;
    stop: () => void;
  } {
    let settle!: (reason: InputWake) => void;
    const promise = new Promise<InputWake>((resolve) => {
      settle = resolve;
    });
    let done = false;
    const forget = (): void => {
      const waiting = this.inputWaiters.get(id);
      waiting?.delete(held);
      if (waiting !== undefined && waiting.size === 0) this.inputWaiters.delete(id);
    };
    const onClose = (): void => finish("closed");
    const finish = (reason: InputWake | "stop"): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      request.off("close", onClose);
      forget();
      // A read taken back by its own caller is not an answer to anyone: nothing
      // is settled, so the caller is free to write its own response instead.
      if (reason !== "stop") settle(reason);
    };
    const timer = setTimeout(() => finish("timeout"), waitMs);
    const held: HeldRead = { wake: () => finish("input"), stop: () => finish("stop") };
    request.once("close", onClose);
    const waiting = this.inputWaiters.get(id) ?? new Set<HeldRead>();
    this.inputWaiters.set(id, waiting);
    waiting.add(held);
    return { promise, stop: held.stop };
  }

  /** Wake every owner waiting on this chat: a viewer just left text. */
  private wakeInputWaiters(id: string): void {
    const waiting = this.inputWaiters.get(id);
    if (waiting === undefined || waiting.size === 0) return;
    for (const held of [...waiting]) held.wake();
  }

  /** Tell every page the set of mirrors changed; the list is small by design. */
  private async publishChats(): Promise<void> {
    this.broker.publish({ type: "mirror_chats", chats: await this.list() });
  }
}

/**
 * The chat id of a path, decoded, or undefined when the escapes are malformed
 * (`%E0%A4%A`): a 404 for an id that cannot exist, not a 500 from `URIError`.
 */
function decodeId(raw: string): string | undefined {
  try {
    return decodeURIComponent(raw);
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The `?wait` of an owner's read, in milliseconds and clamped. Absent, junk or
 * negative means "do not hold the read open"; a value over the ceiling is
 * clamped rather than refused, because the intent behind it is legitimate and
 * the clamp costs the owner one extra round trip and nothing else.
 */
function inputWaitMs(raw: string | null): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(Math.floor(value), MIRROR_INPUT_MAX_WAIT_MS);
}
