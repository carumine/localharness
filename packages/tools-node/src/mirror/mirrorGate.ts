/**
 * The mirror switched on and off while a session is already running.
 *
 * A host installs one gate at startup and hands its `factory` to `createChatStorage`,
 * whether or not the user ever turns the mirror on: every chat's recorder is then
 * wrapped by a tee whose sink reports `active: false`, which costs one boolean per
 * event and keeps nothing — an off mirror neither sends nor holds chat text in
 * memory. `enable` is what the `+` menu or `/remote on` calls, and it works on the
 * chat that is already open: each tee is asked to forget what it had forwarded and
 * to send again, so the copy on the hub starts from the chat's first event rather
 * than from the next one. A hub that already holds part of that copy answers with
 * the index it expects and the client resynchronises, which is the same path a
 * network drop takes.
 *
 * The token never passes through here as text the UI typed: `enable` takes the
 * same `MirrorSettings` a flag does, whose token came from a file. A token typed
 * into a chat box would be recorded, and then mirrored — the opposite of the point.
 */

import { hostname } from "node:os";
import type { MirrorSettings } from "./mirrorTarget.js";
import { createMirrorHandle, type MirrorHostHandle } from "./mirrorTarget.js";
import type { MirrorSink, MirrorSinkFactory, MirrorSinkHooks } from "./mirrorSink.js";

/** One chat this session has opened a sink for, mirrored or not yet. */
interface GatedChat {
  /** The tee's way to send on demand, handed over when the chat was wrapped. */
  hooks?: MirrorSinkHooks;
  /** The client for the current enabling, absent while the mirror is dark. */
  inner?: MirrorSink;
  /**
   * The host moved on to another chat (or closed): this one is no longer in the
   * gate, enabling does not wake it again and nothing it is handed leaves.
   */
  closed?: boolean;
}

/** What a host can ask of the mirror at any moment of the session. */
export interface MirrorGate {
  /** What a host passes to `ChatStorageOptions.mirror`. Always safe to pass. */
  readonly factory: MirrorSinkFactory;
  /**
   * Start mirroring every chat of this session, from each one's first event.
   * Throws `MirrorConfigError` on a hub that is not an http(s) URL, leaving the
   * gate exactly as it was: a half-accepted switch-on is worse than a refusal.
   */
  enable(settings: MirrorSettings): void;
  /** Stop mirroring, flushing what is in flight. Safe to call when already off. */
  disable(): Promise<void>;
  /**
   * The host changed its mind about taking text a viewer leaves (`/remote input
   * on`, the `+` menu). Every chat with a client is told to ask the hub again at
   * once, so opening the mailbox does not wait out the loop's idle sleep. Closing
   * needs nothing: the flag is read before every request, so nothing is asked and
   * the hub refuses whatever a viewer has already typed.
   */
  inputsChanged(): void;
  readonly enabled: boolean;
  /** The hub of the current or most recent enabling; empty when there was none. */
  readonly hubUrl: string;
  /** The label the hub shows for this machine, once enabled. */
  readonly hostLabel: string;
  /** Whether credentials are masked in the copy. */
  readonly redact: boolean;
  /**
   * Chats this session has open, mirrored or not: what enabling would cover. A
   * chat leaves the count when the host closes its writer (another chat opened,
   * the session ended), and with it its heartbeat and its held read.
   */
  readonly chats: number;
  /** On the way out: the same as `disable`, named the way a host's exit hook wants. */
  closeAll(): Promise<void>;
}

export function createMirrorGate(): MirrorGate {
  const gated = new Set<GatedChat>();
  let handle: MirrorHostHandle | undefined;
  // Kept after switching off: a chat discarded in the dark still has a copy on
  // the hub from when the mirror was lit, and deleting it needs the hub of the
  // last enabling. The handle is only a factory here, nothing runs on it.
  let lastHandle: MirrorHostHandle | undefined;
  let last: { hubUrl: string; host: string; redact: boolean } = { hubUrl: "", host: "", redact: false };

  const gate: MirrorGate = {
    factory: (info) => {
      const chat: GatedChat = {};
      gated.add(chat);
      // The client for this chat is made the first time something actually has
      // to leave: a session that never turns the mirror on must not open one
      // client per chat it browsed.
      const client = (): MirrorSink | undefined => {
        if (chat.closed === true) return undefined;
        chat.inner ??= handle?.factory(info);
        return chat.inner;
      };
      const sink: MirrorSink = {
        get active() {
          return handle !== undefined && chat.closed !== true;
        },
        send(events) {
          client()?.send(events);
        },
        async dropped() {
          if (chat.inner !== undefined) {
            await chat.inner.dropped();
            return;
          }
          // A chat discarded while the mirror was dark may still have a copy
          // from when it was lit, so the deletion is asked for either way: one
          // DELETE on the hub of the last enabling, and nothing left running
          // after it — no heartbeat, no read of a mailbox, no "mirrored" line.
          await (handle ?? lastHandle)?.dropCopy(info);
        },
        async close() {
          // Out of the gate first: an enabling that arrives while the flush
          // below is on its way must not start this chat again.
          chat.closed = true;
          gated.delete(chat);
          const inner = chat.inner;
          chat.inner = undefined;
          await inner?.close();
        },
        onReady(hooks) {
          chat.hooks = hooks;
        },
        inputsChanged() {
          // Only a chat with a client can be told: while the mirror is dark there
          // is no read to wake and nobody is being refused anything.
          chat.inner?.inputsChanged?.();
        },
      };
      return sink;
    },
    enable(settings) {
      // Throws before anything changes when the hub is not a usable URL.
      const next = createMirrorHandle(settings);
      // Enabled twice without a disable in between (a new hub, a new token):
      // the clients of the previous enabling are closed, not just forgotten —
      // a forgotten client keeps its heartbeat and its held read for good.
      for (const chat of gated) {
        const previous = chat.inner;
        chat.inner = undefined;
        void previous?.close().catch(() => undefined);
      }
      handle = next;
      lastHandle = next;
      last = {
        hubUrl: settings.hubUrl,
        // The same rule the handle uses, so what the UI reports is what the hub shows.
        host: settings.host?.trim() || hostname() || "unknown",
        redact: settings.redact === true,
      };
      for (const chat of gated) {
        // A fresh client per chat, the tee's progress forgotten, then the whole
        // chat sent: the hub's copy covers the turns made before the switch. A
        // hub that already holds part of it refuses that batch and names the
        // index it wants, and the client comes back with only what was missing —
        // one refused round trip when the mirror is switched on twice, never a
        // second copy. Same hub and same token as before, so nothing new leaves.
        chat.hooks?.restart();
        chat.hooks?.pump();
      }
    },
    async disable() {
      const closing = [...gated];
      handle = undefined;
      for (const chat of closing) {
        const inner = chat.inner;
        chat.inner = undefined;
        // Nothing counts as sent while dark, so a later enabling sends it again.
        chat.hooks?.restart();
        await inner?.close().catch(() => undefined);
      }
    },
    inputsChanged() {
      for (const chat of gated) chat.inner?.inputsChanged?.();
    },
    get enabled() {
      return handle !== undefined;
    },
    get hubUrl() {
      return last.hubUrl;
    },
    get hostLabel() {
      return last.host;
    },
    get redact() {
      return last.redact;
    },
    get chats() {
      return gated.size;
    },
    closeAll: () => gate.disable(),
  };
  return gate;
}
