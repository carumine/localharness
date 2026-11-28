/**
 * Recording decided by the user.
 *
 * A chat's file is always a prefix of the chat. While a chat is not being
 * recorded the recorder keeps references to its events (the Transcript holds
 * them in memory anyway, so nothing is copied) and writes nothing — not even
 * the directory. Turning recording on writes the whole chat from its first
 * event; saving writes it up to now and stays off; discarding deletes the file
 * and stays off.
 *
 * The recorder has the shape of a TranscriptWriter, so a host that only
 * needed a writer keeps its structure.
 */

import { rm } from "node:fs/promises";
import type { TranscriptEvent } from "@localharness/protocol";
import type { TranscriptWriter } from "../chat/transcriptWriter.js";

export type RecordingMode = "off" | "on" | "ask";

/** The environment variable that sets recording for one session (on, off, ask). */
export const RECORDING_ENV = "LOCALHARNESS_RECORDING";

/** Why a write the user did not ask for is refused, said the same way everywhere. */
export const NOT_RECORDING_MESSAGE =
  "this chat is not being recorded, so nothing from it is saved: memory_save and memory_forget are " +
  "available only while the chat is recorded (the user can turn it on with /record on)";

export interface RecordingPolicy {
  /** How a new chat starts: written (`on`), held (`off`), or held until the user answers (`ask`). */
  readonly mode: RecordingMode;
  /** False when the workspace policy forbids recording: /record on and save are refused. */
  readonly allowed: boolean;
  /** Where the effective mode came from, for status lines. */
  readonly source: "default" | "profile" | "session" | "workspace policy" | "locked storage";
}

/**
 * The effective recording rule of a session: the session override
 * (LOCALHARNESS_RECORDING, set by --record/--no-record) wins over the profile,
 * and the workspace policy can only tighten the result.
 */
export function resolveRecording(input: {
  storage?: { recording: RecordingMode };
  env?: NodeJS.ProcessEnv;
  workspacePolicy?: { recording?: "off" | "ask" };
}): RecordingPolicy {
  const override = input.env?.[RECORDING_ENV]?.trim().toLowerCase();
  if (override !== undefined && override !== "" && override !== "on" && override !== "off" && override !== "ask") {
    throw new Error(`${RECORDING_ENV} must be on, off or ask`);
  }
  let mode: RecordingMode = "on";
  let source: RecordingPolicy["source"] = "default";
  if (override) {
    mode = override as RecordingMode;
    source = "session";
  } else if (input.storage) {
    mode = input.storage.recording;
    source = "profile";
  }
  const restriction = input.workspacePolicy?.recording;
  if (restriction === "off") return { mode: "off", allowed: false, source: "workspace policy" };
  if (restriction === "ask" && mode === "on") return { mode: "ask", allowed: true, source: "workspace policy" };
  return { mode, allowed: true, source };
}

export interface ChatRecorder extends TranscriptWriter {
  /** True while every new event reaches the file. */
  readonly recording: boolean;
  /** Events of this chat that its file does not hold yet. */
  readonly held: number;
  /** Every event of this chat, on disk or not, in order. */
  readonly events: readonly TranscriptEvent[];
  /** How many of `events` the file holds (always a prefix). */
  readonly written: number;
  /** True for an `ask` chat whose user has not answered yet. */
  readonly undecided: boolean;
  /** Write every held event, then keep writing. Returns how many held events were written. */
  start(): number;
  /** Stop writing; the file stays as it is. */
  stop(): void;
  /** Write the chat up to here, then stay off. Returns how many events were written. */
  save(): number;
  /** Delete this chat's file and stay off; every event is held again. */
  discard(): Promise<void>;
  /**
   * The host is done with this chat (it opened another one, or it is closing):
   * release what the recorder holds beyond its file. Only a recorder wrapped by
   * a mirror has anything to release — its client, with the heartbeat and the
   * held read that come with it — so plain recorders leave it out. The file is
   * not touched; call `flush` first for that.
   */
  close?(): Promise<void>;
}

export interface ChatRecorderOptions {
  filePath: string;
  /** Opens the underlying writer; called lazily, and again after a discard. */
  open: () => TranscriptWriter;
  recording: boolean;
  undecided?: boolean;
  /** Events the chat already has (a resumed chat, or one carried across a profile switch). */
  persisted?: readonly TranscriptEvent[];
  /** How many of `persisted` are in the file; default all of them. */
  written?: number;
}

export function createChatRecorder(options: ChatRecorderOptions): ChatRecorder {
  const events: TranscriptEvent[] = [...(options.persisted ?? [])];
  let written = Math.min(options.written ?? events.length, events.length);
  let recording = options.recording;
  let undecided = options.undecided === true && !recording;
  let writer: TranscriptWriter | undefined;
  // A recorded chat opens its writer at once, as the plain writer always did.
  if (recording) writer = options.open();

  const writeHeld = (): number => {
    const count = events.length - written;
    if (count === 0) return 0;
    writer ??= options.open();
    for (let index = written; index < events.length; index++) writer.listener(events[index]!);
    written = events.length;
    return count;
  };

  return {
    filePath: options.filePath,
    get recording() {
      return recording;
    },
    get held() {
      return events.length - written;
    },
    events,
    get written() {
      return written;
    },
    get undecided() {
      return undecided;
    },
    listener(event) {
      events.push(event);
      if (recording) writeHeld();
    },
    async flush() {
      await writer?.flush();
    },
    start() {
      undecided = false;
      recording = true;
      writer ??= options.open();
      return writeHeld();
    },
    stop() {
      undecided = false;
      recording = false;
    },
    save() {
      undecided = false;
      recording = false;
      return writeHeld();
    },
    async discard() {
      undecided = false;
      recording = false;
      const previous = writer;
      writer = undefined;
      written = 0;
      await previous?.flush().catch(() => undefined);
      await rm(options.filePath, { force: true });
    },
  };
}
