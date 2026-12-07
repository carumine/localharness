/**
 * Mirroring a chat onto another machine, without the chat knowing.
 *
 * The tee wraps a `ChatRecorder` and forwards to a sink exactly what the
 * recorder wrote to its file — the same prefix, no more. That rule is what
 * keeps the two honest with each other: a chat held back from disk by
 * `/record off` is held back from the mirror too, a chat whose recording starts
 * mid-way backfills from its first event, and a discarded chat asks for its
 * copy to be deleted. The mirror is a copy of the transcript, not a second
 * channel around it.
 *
 * The sink is a stranger on a network. Nothing it does may reach the session:
 * `send` never throws, never blocks and never awaits — a hub that is offline,
 * slow or gone must not be able to slow down a turn or fail a tool call.
 */

import { outsideTranscriptView, type TranscriptEvent } from "@localharness/protocol";
import type { ChatRecorder } from "../storage/chatRecorder.js";

/** Where a mirrored chat lives, as the viewer needs to see it. */
export interface MirrorOrigin {
  /** The machine the chat actually runs on. */
  host: string;
  /** Its workspace path, as text: the hub never opens it. */
  workspace: string;
  /** The profile name it is running under. */
  profile: string;
}

/** What the tee hands a sink that can be switched on and off mid-chat. */
export interface MirrorSinkHooks {
  /** Hand over what the recorder wrote since the last send. Never throws. */
  pump(): void;
  /**
   * Forget what this tee already handed over: the next pump starts again from
   * the recorder's first event. A gate calls it when the mirror is switched on
   * so a chat that ran unmirrored until now sends its whole history, and when
   * it is switched off so nothing is counted as sent while nothing is sent.
   */
  restart(): void;
}

/** The one thing a recorder needs from a mirror. */
export interface MirrorSink {
  /** These events were written to this chat's transcript, in this order. */
  send(events: readonly TranscriptEvent[]): void;
  /** The chat was discarded: its copy must go with it. Best effort. */
  dropped(): Promise<void>;
  /** Stop mirroring (chat switched, host closing). Flush what is pending. */
  close(): Promise<void>;
  /**
   * False while the mirror is switched off: the tee then forwards nothing and,
   * unlike a sink that simply drops what it is given, does not count those
   * events as sent — switching on later sends them. Absent means on, which is
   * what a plain client is.
   */
  readonly active?: boolean;
  /** Called once when the tee wraps the recorder, with the way to ask for a send. */
  onReady?(hooks: MirrorSinkHooks): void;
  /**
   * The owner changed its mind about taking text back, so ask the hub now instead
   * of whenever the idle timer happens to fire. Optional: a sink that is always
   * taking text, or never takes it, has nothing to be told. Closing needs no
   * nudge — nothing is asked while the offer is off — but opening does, or the
   * first message a viewer leaves waits out a sleep nobody is watching.
   */
  inputsChanged?(): void;
}

/**
 * Opened per chat, when a host opens that chat's writer. Returning undefined
 * leaves the chat unmirrored, which is what a host does when the user did not
 * ask for a mirror, or when the chat is not being recorded.
 */
export type MirrorSinkFactory = (info: { workspaceRoot: string; transcriptPath: string }) =>
  | MirrorSink
  | undefined;

/**
 * Wrap a recorder so every event it writes is also handed to a sink.
 *
 * `written` is the recorder's own count of the events its file holds, so the
 * forwarded slice is by construction the one that reached disk, starting from
 * the chat's first event even when the chat was resumed. The counter is
 * advanced before `send`, which never throws: a sink that loses events reports
 * them itself and asks for a resynchronisation.
 */
export function withMirror(recorder: ChatRecorder, sink: MirrorSink): ChatRecorder {
  // From the first event, also for a chat that is resumed with its history on
  // disk. A client that knew only the events added after the resume would read
  // the hub's `409 {expected: N}` as "same id, another chat" and replace the
  // whole copy with the new events; knowing the whole transcript, it takes the
  // hub's N as the point to continue from, and a hub that lost the copy gets it
  // back whole. The history is sent at most once per client, and refused in one
  // round trip when the hub already holds it.
  let forwarded = 0;
  const pump = (): void => {
    // Switched off: nothing leaves and nothing counts as sent, so switching on
    // later still carries the events that gathered while the mirror was dark.
    if (sink.active === false) return;
    const upTo = recorder.written;
    if (upTo <= forwarded) return;
    // Same count, so the hub's positions stay the recorder's; the raw
    // reasoning kept for a rebuild leaves without its text.
    const batch = recorder.events.slice(forwarded, upTo).map(outsideTranscriptView);
    forwarded = upTo;
    sink.send(batch);
  };
  const wrapped: ChatRecorder = {
    get filePath() {
      return recorder.filePath;
    },
    get recording() {
      return recorder.recording;
    },
    get held() {
      return recorder.held;
    },
    get events() {
      return recorder.events;
    },
    get written() {
      return recorder.written;
    },
    get undecided() {
      return recorder.undecided;
    },
    listener(event) {
      recorder.listener(event);
      pump();
    },
    async flush() {
      await recorder.flush();
      pump();
    },
    start() {
      const written = recorder.start();
      pump();
      return written;
    },
    stop() {
      recorder.stop();
    },
    save() {
      const written = recorder.save();
      pump();
      return written;
    },
    async discard() {
      await recorder.discard();
      // The file is gone and every event is held again: the copy follows it, and
      // nothing already forwarded counts as sent any more.
      forwarded = 0;
      await sink.dropped();
    },
    async close() {
      // What reached the file goes out first; then the sink lets go of its
      // client, so a session that moves through many chats keeps one open.
      pump();
      await sink.close();
    },
  };
  // A sink that can be switched on later needs to ask for a send (a chat idle
  // when the user turns the mirror on) and to forget its progress (a copy that
  // starts from zero). A plain client ignores both.
  sink.onReady?.({
    pump,
    restart: () => {
      forwarded = 0;
    },
  });
  return wrapped;
}
