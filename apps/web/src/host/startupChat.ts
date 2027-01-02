/**
 * Which chat a host opens when it starts, for a host that runs as a service.
 *
 * - `--resume <id>` reopens exactly that chat. An id that names no transcript
 *   of this surface stops the start with an error and a non-zero exit: a
 *   service that quietly came up on an empty chat would look healthy while
 *   the conversation someone expected was gone.
 * - `--resume-last` reopens the chat that was active last on a host started
 *   the same way (same `--profile`), whichever client made it active — a
 *   client that opens another chat or starts a new one moves it. With nothing
 *   remembered it falls back to the newest chat of this surface, and with no
 *   chat at all it starts a new one and says so. A chat that exists but
 *   cannot be reopened (empty, unreadable) is not a reason to stop a service:
 *   it warns, tries the newest other chat, and else stays on a new one.
 * - Without either, nothing changes: a new chat, and nothing is remembered.
 *
 * The memory is one small JSON file under `~/.localharness/` with one chat id
 * per startup profile; it holds ids, never content. Only hosts started with
 * `--resume-last` read or write it, so a second host started by hand for a
 * test cannot move the chat the service will reopen.
 *
 * Every session begins with an empty chat of its own. When the startup chat
 * replaces it, that empty transcript is deleted, so restarts do not fill the
 * history with untitled chats.
 */
import { randomBytes } from "node:crypto";
import { mkdir, rename, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { deleteChat, listChats, resolveChatPath, transcriptsDirectory } from "@localharness/tools-node";

export class StartupChatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StartupChatError";
  }
}

/** The part of a `WebSession` the startup choice uses. */
export interface StartupChatSession {
  readonly chatRoot: string;
  /** Flat directory used by this session; older test doubles may omit it. */
  readonly chatDirectory?: string;
  readonly chatId: string;
  readonly untouched: boolean;
  resumeChat(id: string): Promise<boolean>;
}

export function defaultLastChatFile(): string {
  return join(homedir(), ".localharness", "web-last-chat.json");
}

/**
 * The key a startup profile is remembered under; a host without `--profile`
 * shares one. A workspace namespace keeps private and project histories apart,
 * including projects with the same basename.
 */
export function lastChatKey(profile: string | undefined, chatRoot?: string): string {
  const key = profile ?? "(default profile)";
  return chatRoot === undefined ? key : `${key} @ ${chatRoot}`;
}

/** One write chain per memory file in this process, whichever instance writes. */
const writeQueues = new Map<string, Promise<unknown>>();

/** The remembered chat per startup profile, read and written whole. */
export class LastChatMemory {
  constructor(
    private readonly key: string,
    private readonly file: string = defaultLastChatFile(),
  ) {}

  private async readAll(): Promise<Record<string, string>> {
    try {
      const parsed = JSON.parse(await readFile(this.file, "utf8")) as { chats?: unknown };
      const chats = parsed?.chats;
      if (!chats || typeof chats !== "object" || Array.isArray(chats)) return {};
      return Object.fromEntries(
        Object.entries(chats as Record<string, unknown>).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        ),
      );
    } catch {
      // Missing or damaged: nothing is remembered, which is what a first start looks like.
      return {};
    }
  }

  async read(): Promise<string | undefined> {
    await writeQueues.get(this.file)?.catch(() => undefined);
    return (await this.readAll())[this.key];
  }

  /** Remember `id`; writes are serialized and each replaces the file whole. */
  remember(id: string): Promise<void> {
    const write = async (): Promise<void> => {
      const chats = { ...(await this.readAll()), [this.key]: id };
      await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
      const temporary = `${this.file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      await writeFile(temporary, `${JSON.stringify({ version: 1, chats }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      await rename(temporary, this.file);
    };
    const run = (writeQueues.get(this.file) ?? Promise.resolve()).then(write, write);
    writeQueues.set(this.file, run.catch(() => undefined));
    return run;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

export interface StartupChatChoice {
  /** The chat to reopen; absent, the session's new chat stays. */
  id?: string;
  /** One line for the console about what was chosen and why, when it is not obvious. */
  note?: string;
}

/**
 * Decide the startup chat before the session exists, so a wrong `--resume`
 * fails before anything is started or written.
 */
export async function chooseStartupChat(
  chatRoot: string,
  options: { resume?: string; resumeLast?: boolean },
  memory: LastChatMemory | undefined,
  directory: string = transcriptsDirectory(),
): Promise<StartupChatChoice> {
  if (options.resume !== undefined) {
    let path: string;
    try {
      path = resolveChatPath(chatRoot, options.resume, directory);
    } catch {
      throw new StartupChatError(
        `--resume ${options.resume} is not a chat of this host: its id must be a transcript file name of the selected private area or workspace`,
      );
    }
    if (!(await exists(path))) {
      throw new StartupChatError(`--resume ${options.resume}: no such chat in ${directory}`);
    }
    return { id: options.resume };
  }
  if (!options.resumeLast) return {};
  const remembered = await memory?.read();
  if (remembered !== undefined) {
    try {
      if (await exists(resolveChatPath(chatRoot, remembered, directory))) return { id: remembered };
    } catch {
      // A remembered id that is not ours is as good as none.
    }
  }
  const newest = (await listChats(chatRoot, directory))[0];
  if (newest) {
    return {
      id: newest.id,
      note: remembered === undefined
        ? `No chat remembered yet: reopening the newest one, ${newest.id}.`
        : `The last chat (${remembered}) is gone: reopening the newest one, ${newest.id}.`,
    };
  }
  return { note: "No earlier chat: starting a new one." };
}

/**
 * Make the chosen chat the session's active one, and delete the empty chat
 * the session started with. Throws `StartupChatError` when it cannot be
 * reopened — an empty or unreadable transcript — after deleting that empty
 * chat too, since the caller is about to stop.
 */
export async function openStartupChat(
  session: StartupChatSession,
  id: string,
  directory?: string,
  options: { keepFreshOnFailure?: boolean } = {},
): Promise<void> {
  const chatDirectory = directory ?? session.chatDirectory ?? transcriptsDirectory();
  const fresh = session.chatId;
  const untouched = session.untouched;
  let reopened = false;
  let reason = "it is empty or cannot be read";
  try {
    reopened = await session.resumeChat(id);
  } catch (cause) {
    reason = (cause as Error).message;
  }
  // On failure the empty chat goes only when the caller is about to stop; a
  // caller that falls back may still need it as the chat it stays on.
  if (untouched && (reopened ? session.chatId !== fresh : options.keepFreshOnFailure !== true)) {
    await deleteChat(session.chatRoot, fresh, chatDirectory).catch(() => undefined);
  }
  if (!reopened) throw new StartupChatError(`chat ${id} could not be reopened: ${reason}`);
}

/** Chats tried after the remembered one before settling on a new chat. */
const FALLBACK_ATTEMPTS = 3;

/**
 * `--resume-last`: open the chosen chat, and when it cannot be reopened, warn
 * and try the newest other chats of this surface, else stay on the session's
 * new chat. Never throws for a chat that will not open: a service must come
 * up. Returns the console note for what happened, when there is one.
 */
export async function openLastChat(
  session: StartupChatSession,
  id: string,
  warn: (line: string) => void,
  directory?: string,
): Promise<string | undefined> {
  const chatDirectory = directory ?? session.chatDirectory ?? transcriptsDirectory();
  const tried = new Set<string>();
  let current: string | undefined = id;
  let note: string | undefined;
  while (current !== undefined) {
    tried.add(current);
    try {
      await openStartupChat(session, current, chatDirectory, { keepFreshOnFailure: true });
      return note;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      let next: string | undefined;
      if (tried.size <= FALLBACK_ATTEMPTS) {
        try {
          next = (await listChats(session.chatRoot, chatDirectory)).find(
            (chat) => !tried.has(chat.id) && chat.id !== session.chatId,
          )?.id;
        } catch {
          next = undefined;
        }
      }
      note = `${reason}: ${next ? `reopening the newest other chat, ${next}` : "starting a new one"}.`;
      warn(note);
      current = next;
    }
  }
  return note;
}
