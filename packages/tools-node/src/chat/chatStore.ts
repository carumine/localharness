/**
 * Chat store over the transcripts directory. A chat IS its JSONL transcript:
 * listing chats lists files, resuming replays events, deleting removes the
 * file. No parallel index exists, so the store can never disagree with the
 * append-only audit log.
 */

import { open, readdir, readFile, rm, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import type { TranscriptEvent } from "@localharness/protocol";
import { type LineCodec, plainCodec } from "../storage/jsonlCodec.js";
import { transcriptsDirectory } from "./transcriptWriter.js";

/** Presentation metadata for one persisted chat. */
export interface ChatSummary {
  /** File basename — the only token a UI may hand back to open or delete. */
  id: string;
  filePath: string;
  /** First user message, collapsed and truncated; filename stamp otherwise. */
  title: string;
  /** ISO timestamp of the last appended event (file mtime). */
  lastModified: string;
}

/** Read granularity while walking to the end of the first event line. */
const TITLE_READ_CHUNK = 16_384;
/**
 * Hard cap on how far we read for a title. The first line can be large when the
 * message carries inline screenshots, but the human-readable text sits at its
 * head — this bounds a pathological single line instead of loading a whole
 * multi-megabyte image transcript just to name it.
 */
const TITLE_SCAN_MAX_BYTES = 4 * 1024 * 1024;
const TITLE_MAX_CHARS = 80;
/** Shown when the opening message is images only, so it is never nameless. */
const IMAGE_ONLY_TITLE = "🖼 Screenshot";

function chatFileSuffix(workspaceRoot: string): string {
  return `-${basename(workspaceRoot)}.jsonl`;
}

/**
 * Resolve an untrusted chat id (e.g. posted by a webview) to a file path.
 * Only a plain basename carrying this workspace's suffix is accepted, so a
 * compromised renderer cannot name arbitrary filesystem paths or reach the
 * transcripts of another workspace.
 */
export function resolveChatPath(
  workspaceRoot: string,
  id: string,
  directory: string = transcriptsDirectory(),
): string {
  if (id !== basename(id) || !id.endsWith(chatFileSuffix(workspaceRoot))) {
    throw new Error(`not a chat transcript of this workspace: ${id}`);
  }
  return join(directory, id);
}

/**
 * Enumerate this workspace's chats, most recently touched first. Files that
 * vanish mid-scan are skipped rather than failing the whole list; a chat
 * whose title cannot be read is still listed (by its filename stamp) so it
 * never becomes an invisible, undeletable leftover.
 */
export async function listChats(
  workspaceRoot: string,
  directory: string = transcriptsDirectory(),
  codec: LineCodec = plainCodec,
): Promise<ChatSummary[]> {
  const suffix = chatFileSuffix(workspaceRoot);
  let names: string[];
  try {
    names = await readdir(directory);
  } catch {
    return []; // no directory yet means no persisted chats, not an error
  }

  const summaries: ChatSummary[] = [];
  for (const name of names) {
    if (!name.endsWith(suffix)) continue;
    const filePath = join(directory, name);
    let modified: Date;
    try {
      modified = (await stat(filePath)).mtime;
    } catch {
      continue;
    }
    const title = await firstUserMessage(filePath, codec).catch(() => undefined);
    summaries.push({
      id: name,
      filePath,
      title: title ?? name.slice(0, name.length - suffix.length),
      lastModified: modified.toISOString(),
    });
  }
  return summaries.sort((a, b) => b.lastModified.localeCompare(a.lastModified));
}

/**
 * Parse a persisted transcript back into events. Blank or torn lines (a
 * crash can truncate the final append) are skipped instead of poisoning the
 * resume: every intact event is strictly better than refusing the file.
 * Lines pass through the codec's decoder, which throws when a file fails its
 * integrity check: a tampered chat is refused rather than resumed.
 */
export async function readChatEvents(
  filePath: string,
  codec: LineCodec = plainCodec,
): Promise<TranscriptEvent[]> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch {
    return [];
  }
  const events: TranscriptEvent[] = [];
  const decode = codec.decoder();
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const record = decode(trimmed);
    if (record === undefined) continue;
    try {
      const parsed = JSON.parse(record) as TranscriptEvent;
      if (parsed && typeof parsed.type === "string") events.push(parsed);
    } catch {
      // torn tail line: keep the events that did land
    }
  }
  return events;
}

/** Delete one chat transcript; the id passes the same gate as resolve. */
export async function deleteChat(
  workspaceRoot: string,
  id: string,
  directory: string = transcriptsDirectory(),
): Promise<void> {
  await rm(resolveChatPath(workspaceRoot, id, directory), { force: true });
}

/**
 * Extract a title from the bounded head of the file. Profile provenance now
 * precedes the first user message, while advisor chats begin with a host-owned
 * request. Scan complete JSONL lines until either kind appears; never load the
 * whole transcript merely to name it.
 */
async function firstUserMessage(
  filePath: string,
  codec: LineCodec,
): Promise<string | undefined> {
  const handle = await open(filePath, "r");
  const decode = codec.decoder();
  const title = (line: string, profile: string | undefined) => {
    const record = decode(line.trim());
    return record === undefined ? {} : titleFromLine(record, profile);
  };
  try {
    let text = "";
    let position = 0;
    let profile: string | undefined;
    const buffer = Buffer.alloc(TITLE_READ_CHUNK);
    while (position < TITLE_SCAN_MAX_BYTES) {
      const remaining = TITLE_SCAN_MAX_BYTES - position;
      const { bytesRead } = await handle.read(
        buffer,
        0,
        Math.min(buffer.length, remaining),
        position,
      );
      if (bytesRead === 0) break;
      position += bytesRead;
      text += buffer.subarray(0, bytesRead).toString("utf8");
      let newline = text.indexOf("\n");
      while (newline !== -1) {
        const found = title(text.slice(0, newline), profile);
        text = text.slice(newline + 1);
        if (found.profile) profile = found.profile;
        if (found.value) return found.value;
        newline = text.indexOf("\n");
      }
    }
    if (position < TITLE_SCAN_MAX_BYTES && text) {
      return title(text, profile).value;
    }
    return undefined;
  } finally {
    await handle.close();
  }
}

function titleFromLine(
  line: string,
  knownProfile: string | undefined,
): { value?: string; profile?: string } {
  let event: {
    type?: string;
    text?: string;
    prompt?: string;
    images?: unknown;
    profile?: string;
    kind?: string;
  };
  try {
    event = JSON.parse(line);
  } catch {
    return {};
  }
  if (event.type === "chat_profile" && typeof event.profile === "string") {
    return { profile: event.profile };
  }
  if (event.type === "host_message" && event.kind === "advisor_request") {
    return { value: `Advisor · ${knownProfile ?? "remote"}` };
  }
  // A request to the image service titles a chat the way a message does: it is
  // the first thing someone asked for here, whichever service was asked.
  const asked =
    event.type === "user_message"
      ? event.text
      : event.type === "image_request"
        ? event.prompt
        : undefined;
  if (event.type !== "user_message" && event.type !== "image_request") return {};
  const collapsed =
    typeof asked === "string" ? asked.replace(/\s+/g, " ").trim() : "";
  if (collapsed) {
    return {
      value:
        collapsed.length > TITLE_MAX_CHARS
          ? `${collapsed.slice(0, TITLE_MAX_CHARS - 1)}…`
          : collapsed,
    };
  }
  return {
    value:
      Array.isArray(event.images) && event.images.length > 0
        ? IMAGE_ONLY_TITLE
        : undefined,
  };
}
