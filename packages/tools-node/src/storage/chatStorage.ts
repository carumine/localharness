/**
 * The single place hosts open, read and list persisted chats and run contracts.
 *
 * Every host (CLI, headless, VS Code, web, desktop) used to call the writer,
 * the run sink and the chat store directly, each with its own default path.
 * They now ask one `ChatStorage`, which picks the on-disk format for them: the
 * plain codec when the profile has no `storage:` section, so files stay
 * byte-identical to what they always were.
 */

import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { TranscriptEvent } from "@localharness/protocol";
import { type ChatSummary, listChats, readChatEvents } from "../chat/chatStore.js";
import {
  createRunEventSink,
  defaultRunEventPath,
  type RunEventSink,
  runsDirectory,
} from "../chat/runEventSink.js";
import {
  createTranscriptWriter,
  defaultTranscriptPath,
  transcriptsDirectory,
} from "../chat/transcriptWriter.js";
import {
  type ChatRecorder,
  createChatRecorder,
  type RecordingPolicy,
} from "./chatRecorder.js";
import {
  type LineCodec,
  plainCodec,
  StorageIntegrityError,
  type StoragePurpose,
} from "./jsonlCodec.js";
import type { StorageKeys } from "./keyring.js";
import { encryptedCodec } from "./lineCipher.js";
import type { MirrorSinkFactory } from "../mirror/mirrorSink.js";
import { withMirror } from "../mirror/mirrorSink.js";

export interface ChatStorage {
  /** True when records are written through an encrypting codec. */
  readonly encrypted: boolean;
  /**
   * True when encryption is required and no key is unlocked: nothing is
   * written (never a plain fallback) and stored chats cannot be read.
   */
  readonly locked: boolean;
  /** The session's recording rule. */
  readonly recording: RecordingPolicy;
  /** Whether chats opened from now on start recorded (changed by /record on|off). */
  recordsNewChats: boolean;
  /** The recorder of a new chat of this workspace, or of the chat described by `resume`. */
  openWriter(workspaceRoot: string, resume?: ChatResume): ChatRecorder;
  /**
   * The run-contract sink for one turn, at `path` or under `runs/`. Throws when
   * the path is taken or cannot be opened, exactly like `createRunEventSink`.
   * Without an explicit path, a turn of a chat that is not recorded (`record`
   * false) gets no sink at all.
   */
  openRunSink(runId: string, path?: string, record?: boolean): Promise<RunEventSink | undefined>;
  /** The events of a stored chat; empty when the file cannot be read. */
  readEvents(path: string): Promise<TranscriptEvent[]>;
  /** A stored run contract as plain JSONL text; throws when unreadable. */
  readRunText(path: string): Promise<string>;
  /** This workspace's chats, newest first. */
  list(workspaceRoot: string): Promise<ChatSummary[]>;
  /**
   * A fresh codec for another append-only log of this storage (the audit of
   * external consultations): encrypted when the chats are, and refusing to
   * write when the store is locked.
   */
  codec(purpose: StoragePurpose): LineCodec;
}

/** A chat that already exists: stored on disk, or carried over from another session. */
export interface ChatResume {
  /** Its transcript file. */
  path: string;
  /** Its events so far. */
  events?: readonly TranscriptEvent[];
  /** How many of `events` the file holds; default all of them. */
  written?: number;
  /** Whether it keeps recording; default the session's rule for new chats. */
  recording?: boolean;
}

export interface ChatStorageOptions {
  /** A fresh codec (one segment) per writer; plain when absent. */
  codec?: (purpose: StoragePurpose) => LineCodec;
  /** The session's recording rule; absent, every chat is recorded (today). */
  recording?: RecordingPolicy;
  /** `storage.encryption`; `required` encrypts with `keys`, or locks the store without them. */
  encryption?: "off" | "required";
  /** The unlocked keyring, for `encryption: required`. */
  keys?: StorageKeys;
  /** Overrides for tests; default ~/.localharness/{transcripts,runs}. */
  transcriptsDirectory?: string;
  runsDirectory?: string;
  /**
   * Optional mirror: asked once per chat the storage opens, and the recorder is
   * wrapped only when it answers with a sink. Returning undefined — what a host
   * does when the user asked for no mirror — leaves the writer exactly as it
   * was. The mirror sees what the recorder writes and nothing else, so
   * `/record off` and a discarded chat carry over to the copy on their own.
   */
  mirror?: MirrorSinkFactory;
  /**
   * Optional hand-over to a memory service (`storage.consolidate`): asked once
   * per chat like the mirror, and wrapped around it, so it sees the same
   * events the file got — `/record off` and a discarded chat included.
   */
  consolidate?: MirrorSinkFactory;
}

/** A store that may neither write nor read: encryption is required and no key is unlocked. */
const LOCKED_MESSAGE =
  "storage.encryption is required and the storage key is not unlocked: nothing is written, and stored chats cannot be read";

const lockedCodec: LineCodec = {
  header: () => {
    throw new StorageIntegrityError(LOCKED_MESSAGE);
  },
  encode: () => {
    throw new StorageIntegrityError(LOCKED_MESSAGE);
  },
  decoder: () => () => {
    throw new StorageIntegrityError(LOCKED_MESSAGE);
  },
};

export function createChatStorage(options: ChatStorageOptions = {}): ChatStorage {
  const required = options.encryption === "required";
  const locked = required && options.keys === undefined && options.codec === undefined;
  const keys = options.keys;
  const codecFor: (purpose: StoragePurpose) => LineCodec =
    options.codec ??
    (locked ? () => lockedCodec : required && keys ? (purpose) => encryptedCodec(keys, purpose) : () => plainCodec);
  const encrypted = options.codec !== undefined || (required && !locked);
  const chats = () => options.transcriptsDirectory ?? transcriptsDirectory();
  const runs = () => options.runsDirectory ?? runsDirectory();
  const recording: RecordingPolicy = locked
    ? { mode: "off", allowed: false, source: "locked storage" }
    : (options.recording ?? { mode: "on", allowed: true, source: "default" });
  // Set once the user has said yes or no for this session (/record on|off).
  let decided = false;
  let recordsNewChats = recording.mode === "on";
  return {
    encrypted,
    locked,
    recording,
    get recordsNewChats() {
      return recordsNewChats;
    },
    set recordsNewChats(value: boolean) {
      decided = true;
      recordsNewChats = value && recording.allowed;
    },
    openWriter(workspaceRoot, resume) {
      const path =
        resume?.path ??
        (options.transcriptsDirectory === undefined
          ? defaultTranscriptPath(workspaceRoot)
          : join(chats(), basename(defaultTranscriptPath(workspaceRoot))));
      const recorder = createChatRecorder({
        filePath: path,
        open: () => createTranscriptWriter(path, codecFor("transcript")),
        recording: (resume?.recording ?? recordsNewChats) && recording.allowed,
        undecided: resume?.recording === undefined && recording.mode === "ask" && !decided,
        ...(resume?.events === undefined ? {} : { persisted: resume.events }),
        ...(resume?.written === undefined ? {} : { written: resume.written }),
      });
      const sink = options.mirror?.({ workspaceRoot, transcriptPath: path });
      const mirrored = sink === undefined ? recorder : withMirror(recorder, sink);
      const consolidation = options.consolidate?.({ workspaceRoot, transcriptPath: path });
      return consolidation === undefined ? mirrored : withMirror(mirrored, consolidation);
    },
    async openRunSink(runId, path, record = true) {
      if (path === undefined && (!record || locked)) return undefined;
      if (locked) throw new StorageIntegrityError(LOCKED_MESSAGE, path);
      const target =
        path ??
        (options.runsDirectory === undefined
          ? defaultRunEventPath(runId)
          : join(runs(), `${runId}.jsonl`));
      return createRunEventSink(target, codecFor("run"));
    },
    readEvents: (path) => readChatEvents(path, codecFor("transcript")),
    async readRunText(path) {
      const text = await readFile(path, "utf8");
      if (!encrypted && !locked) return text;
      const decode = codecFor("run").decoder();
      const lines: string[] = [];
      for (const line of text.split("\n")) {
        const trimmed = line.trim();
        if (trimmed === "") continue;
        const record = decode(trimmed);
        if (record !== undefined) lines.push(record);
      }
      return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
    },
    list: (workspaceRoot) => listChats(workspaceRoot, chats(), codecFor("transcript")),
    codec: (purpose) => codecFor(purpose),
  };
}
