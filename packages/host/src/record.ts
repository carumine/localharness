/**
 * `/record` typed into a chat box, and what it does — the same in every host.
 *
 * The CLI parses its own commands, the web page and the editor send free text;
 * all three hand the action to `applyRecordCommand`, so the rule "the file is
 * always a prefix of the chat" and the wording of every answer exist once.
 */

import type { ChatRecorder, ChatStorage } from "@localharness/tools-node";

export type RecordAction = "status" | "on" | "off" | "save" | "discard";

const RECORD = /^\/record(?:\s+(\S+))?\s*$/iu;
const ACTIONS: readonly RecordAction[] = ["on", "off", "save", "discard"];

/** The action, an error for a wrong argument, or undefined for any other message. */
export function parseRecordCommand(
  text: string,
): { action: RecordAction } | { error: string } | undefined {
  const trimmed = text.trim();
  if (!/^\/record(?:\s|$)/iu.test(trimmed)) return undefined;
  const match = RECORD.exec(trimmed);
  const word = match?.[1]?.toLowerCase();
  if (match && word === undefined) return { action: "status" };
  if (match && (ACTIONS as readonly string[]).includes(word!)) return { action: word as RecordAction };
  return { error: "usage: /record [on|off|save|discard]" };
}

export interface RecordOutcome {
  level: "info" | "warning";
  text: string;
}

const FORBIDDEN =
  "The workspace policy (localharness.policy.yaml) forbids recording chats here: nothing is written.";
const LOCKED =
  "Encryption is required and the storage key is not unlocked: nothing is written (restart and give the passphrase).";

function refusal(storage: ChatStorage): string {
  return storage.locked ? LOCKED : FORBIDDEN;
}

/** One line describing whether this chat is being written, and where. */
export function recordingStatus(chat: ChatRecorder, storage: ChatStorage): string {
  const where = storage.encrypted ? `${chat.filePath} (encrypted)` : chat.filePath;
  if (chat.recording) return `Recording on · ${where}`;
  const held = chat.held;
  const policy = storage.recording.allowed
    ? ""
    : storage.locked
      ? " · storage locked (no key)"
      : " · forbidden by the workspace policy";
  return held === 0
    ? `Recording off${policy}`
    : `Recording off · ${held} event${held === 1 ? "" : "s"} not saved (/record on or /record save writes the chat from its start)${policy}`;
}

/** Apply one action to the active chat and say what happened. */
export async function applyRecordCommand(
  action: RecordAction,
  chat: ChatRecorder,
  storage: ChatStorage,
): Promise<RecordOutcome> {
  switch (action) {
    case "status":
      return { level: "info", text: recordingStatus(chat, storage) };
    case "on": {
      if (!storage.recording.allowed) return { level: "warning", text: refusal(storage) };
      const earlier = chat.start();
      storage.recordsNewChats = true;
      return {
        level: "info",
        text:
          earlier === 0
            ? `Recording on · ${chat.filePath}`
            : `Recording on: the ${earlier} earlier event${earlier === 1 ? " was" : "s were"} written too, so the file holds the whole chat · ${chat.filePath}`,
      };
    }
    case "off":
      chat.stop();
      storage.recordsNewChats = false;
      return {
        level: "info",
        text: "Recording off: new events stay in memory only; the file keeps what it had.",
      };
    case "save": {
      if (!storage.recording.allowed) return { level: "warning", text: refusal(storage) };
      const count = chat.save();
      await chat.flush();
      return {
        level: "info",
        text: `Saved ${count} event${count === 1 ? "" : "s"} to ${chat.filePath}; recording stays off.`,
      };
    }
    case "discard":
      await chat.discard();
      return { level: "info", text: "Deleted this chat's file; recording is off." };
  }
}

/** What a host says when a chat with unsaved events is about to be lost. */
export function unsavedWarning(chat: ChatRecorder): string | undefined {
  if (chat.recording || chat.held === 0) return undefined;
  return `This chat is not recorded: ${chat.held} event${chat.held === 1 ? "" : "s"} will be lost (/record save keeps them).`;
}
