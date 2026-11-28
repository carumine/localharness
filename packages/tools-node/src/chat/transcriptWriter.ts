/**
 * Append-only JSONL sink for transcript events. One line per event, written
 * sequentially, so a session is fully reconstructable offline — audit
 * material and benchmark fodder (coldstate flywheel).
 */

import { existsSync } from "node:fs";
import { appendFile, chmod, mkdir, open } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { TranscriptEvent } from "@localharness/protocol";
import { type LineCodec, plainCodec } from "../storage/jsonlCodec.js";

export interface TranscriptWriter {
  /** Plug this into the Transcript listener (compose with UI listeners). */
  listener: (event: TranscriptEvent) => void;
  /** Await pending writes; rethrows the first write error, if any. */
  flush: () => Promise<void>;
  filePath: string;
}

/**
 * Chats and runs carry prompts, file contents and command output: they are
 * the user's alone. Files are created 0600 and folders 0700 whatever the
 * umask says (a mode only loses bits to the umask, never gains them), and a
 * folder LocalHarness owns — a direct child of `~/.localharness` — is
 * tightened to 0700 even when an older version created it open. A folder the
 * user named elsewhere is created private and otherwise left as it is.
 */
export const PRIVATE_FILE_MODE = 0o600;
const PRIVATE_DIRECTORY_MODE = 0o700;

export async function ensurePrivateDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
  if (process.platform === "win32") return;
  if (dirname(resolve(directory)) === join(homedir(), ".localharness")) {
    await chmod(directory, PRIVATE_DIRECTORY_MODE);
  }
}

/** Shared home of every persisted chat; the chat store lists and prunes it. */
export function transcriptsDirectory(): string {
  return join(homedir(), ".localharness", "transcripts");
}

/** Default location: ~/.localharness/transcripts/<timestamp>-<workspace>.jsonl */
/**
 * Derive a collision-resistant, human-recognizable JSONL path outside the
 * workspace. Sanitizing the workspace basename keeps filenames portable while
 * the timestamp preserves natural session ordering.
 */
export function defaultTranscriptPath(workspaceRoot: string): string {
  // The stamp has millisecond resolution, so two chats opened in the same
  // millisecond (a host starting and a client asking for a new chat at once)
  // used to get the same file and write into each other. The stamp is now
  // strictly increasing within the process and skips a file that exists, with
  // the same name format, so ordering and existing chat ids are unchanged.
  for (;;) {
    const ms = Math.max(Date.now(), lastStampMs + 1);
    lastStampMs = ms;
    const stamp = new Date(ms).toISOString().replace(/[:.]/g, "-");
    const path = join(transcriptsDirectory(), `${stamp}-${basename(workspaceRoot)}.jsonl`);
    if (!existsSync(path)) return path;
  }
}

let lastStampMs = 0;

/**
 * Open an append-only transcript sink whose listener serializes one complete
 * event per line. The directory is created eagerly so the first event cannot
 * disappear merely because persistence setup was deferred until generation.
 */
export function createTranscriptWriter(
  filePath: string,
  codec: LineCodec = plainCodec,
): TranscriptWriter {
  // The listener is synchronous, while disk writes are not. Keep one bounded
  // scheduling chain and batch every event already queued when the disk gets
  // its turn; one Promise closure per event made a fast stream retain an
  // avoidable amount of memory behind a slow filesystem.
  const pending: string[] = [];
  // A codec with a header opens a new segment in this file. The header goes out
  // with the first event, never alone, so an empty chat still leaves no file.
  let header = codec.header();
  let draining = false;
  let firstError: unknown;
  let chain: Promise<void> = ensurePrivateDirectory(dirname(filePath)).then(
    () => undefined,
    (error: unknown) => {
      firstError ??= error;
    },
  );

  const schedule = (): void => {
    if (draining) return;
    draining = true;
    chain = chain
      .then(async () => {
        while (pending.length > 0) {
          if (firstError !== undefined) {
            pending.length = 0;
            return;
          }
          let batch = pending.splice(0, pending.length).join("");
          try {
            if (header !== undefined) {
              // A previous writer that died mid-line left a torn record without
              // its newline; the header must start a line of its own.
              batch = `${(await endsTorn(filePath)) ? "\n" : ""}${header}\n${batch}`;
              header = undefined;
            }
            await appendFile(filePath, batch, { encoding: "utf8", mode: PRIVATE_FILE_MODE });
          } catch (error) {
            // Once a line is lost the JSONL is incomplete. Preserve the first
            // cause and stop queueing more bytes instead of growing forever.
            firstError ??= error;
            pending.length = 0;
          }
        }
      })
      .finally(() => {
        draining = false;
        if (pending.length > 0) schedule();
      });
  };

  const listener = (event: TranscriptEvent): void => {
    if (firstError !== undefined) return;
    pending.push(`${codec.encode(JSON.stringify(event))}\n`);
    schedule();
  };

  return {
    listener,
    flush: async () => {
      if (!draining && pending.length > 0) schedule();
      while (draining) await chain;
      if (firstError !== undefined) throw firstError;
    },
    filePath,
  };
}

/** True when the file exists, is not empty and does not end with a newline. */
async function endsTorn(filePath: string): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(filePath, "r");
    const { size } = await handle.stat();
    if (size === 0) return false;
    const last = Buffer.alloc(1);
    await handle.read(last, 0, 1, size - 1);
    return last[0] !== 0x0a;
  } catch {
    return false;
  } finally {
    await handle?.close();
  }
}
