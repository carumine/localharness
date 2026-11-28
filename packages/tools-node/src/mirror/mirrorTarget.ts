/**
 * Turning "mirror this chat to that hub" into a sink factory a host can pass on.
 *
 * The owner needs two things and only two: where the hub is, and the token the
 * hub was started with. The token comes from a file and never from the command
 * line, where `ps` and the shell history would keep it — the same rule the hub
 * follows for its own token, and the file must be private to its owner for the
 * same reason.
 *
 * The copy's id is the chat's own file name. That is what makes the mapping
 * stable: resuming the same chat tomorrow continues the same copy instead of
 * starting a second one, and two chats of the same workspace never share one.
 *
 * Everything here is opt-in. With no URL, or no token file, `mirrorFromEnv`
 * answers undefined and the host opens its storage exactly as it always did.
 */

import { readFile, stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { homedir, hostname } from "node:os";
import type { MirrorConfig } from "@localharness/core";
import { MirrorClient, type MirrorFetch, type MirrorIncoming } from "./mirrorClient.js";
import { createMirrorRedactor } from "./mirrorRedact.js";
import type { MirrorSinkFactory } from "./mirrorSink.js";

/** Environment the host reads, the same way it reads LOCALHARNESS_RECORDING. */
export const MIRROR_URL_ENV = "LOCALHARNESS_MIRROR_URL";
export const MIRROR_TOKEN_FILE_ENV = "LOCALHARNESS_MIRROR_TOKEN_FILE";
export const MIRROR_HOST_ENV = "LOCALHARNESS_MIRROR_HOST";
export const MIRROR_REDACT_ENV = "LOCALHARNESS_MIRROR_REDACT";

/**
 * A path as a user writes it in config.yaml or a setting, with `~` and `~/`
 * resolved to the home folder. The shell does this for a flag; nothing does it
 * for a value read from a file, so every reader of such a path goes through here.
 */
export function expandHomePath(path: string, home: string = homedir()): string {
  if (path === "~") return home;
  if (path.startsWith("~/") || path.startsWith("~\\")) return join(home, path.slice(2));
  return path;
}

/**
 * The environment with the `mirror:` section of config.yaml under it.
 *
 * The file is the default and everything else overrides it: a variable that is
 * already set — exported, or put there by a CLI flag or a VS Code setting —
 * keeps its value, and only an unset one takes the file's. So the precedence
 * is flag or setting > environment > config.yaml > off, and every host that
 * reads the mirror from the environment gets the file for free.
 */
export function mirrorEnvWithConfig(
  env: NodeJS.ProcessEnv,
  config: MirrorConfig | undefined,
): NodeJS.ProcessEnv {
  if (config === undefined) return env;
  const unset = (name: string): boolean => (env[name] ?? "").trim() === "";
  return {
    ...env,
    ...(config.url !== undefined && unset(MIRROR_URL_ENV) ? { [MIRROR_URL_ENV]: config.url } : {}),
    ...(config.tokenFile !== undefined && unset(MIRROR_TOKEN_FILE_ENV)
      ? { [MIRROR_TOKEN_FILE_ENV]: config.tokenFile }
      : {}),
    ...(config.host !== undefined && unset(MIRROR_HOST_ENV) ? { [MIRROR_HOST_ENV]: config.host } : {}),
    ...(config.redact !== undefined && unset(MIRROR_REDACT_ENV)
      ? { [MIRROR_REDACT_ENV]: config.redact ? "on" : "off" }
      : {}),
  };
}

/** The hub's own rule for a copy id; a name that fails it is rewritten, not refused. */
const MIRROR_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

/** Same floor as the hub's token: short enough to type, long enough not to guess. */
const MIN_TOKEN_CHARS = 24;

export class MirrorConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MirrorConfigError";
  }
}

export interface MirrorSettings {
  /** Hub origin, optionally with a path prefix: `http://pi.local:8080`. */
  hubUrl: string;
  /** The token, already read from its file. */
  token: string;
  /** The label the viewer sees for this machine. Default the host name. */
  host?: string;
  /** Profile name to show. Default none. */
  profile?: string;
  /** Mask credentials before sending. Off unless asked. */
  redact?: boolean;
  /** Exact values to mask, for `redact`. */
  secretValues?: readonly string[];
  /** Quiet time before a queued batch goes out. Default the client's 250 ms. */
  flushDelayMs?: number;
  /**
   * Text a viewer left on the hub, handed over as the hub gave it, with the
   * copy's id so a session with several chats knows which one it belongs to.
   * Absent, the mailbox is never read and the hub is never told this owner
   * takes text: showing it as a draft to confirm is the host's job, not the
   * mirror's, because the chat stays on this machine.
   */
  onInput?: (items: readonly MirrorIncoming[], chatId: string) => void;
  /**
   * Whether text is wanted right now. Asked before every batch and before every
   * read, so taking the offer back needs no restart. Absent together with
   * `onInput`, the host accepts what arrives: it said what to do with the text,
   * which is the same as saying it wants it.
   */
  acceptsInput?: () => boolean;
  /** How long the hub may hold the read open. Default the client's 25 s. */
  inputWaitMs?: number;
  /** Injectable for tests and for a host with its own transport; default global `fetch`. */
  fetchImpl?: MirrorFetch;
  /** One line per mirror event, for the host's log. */
  log?: (message: string) => void;
}

/** A hub URL, checked and without its trailing slash. */
export function normalizeMirrorUrl(value: string, flag = MIRROR_URL_ENV): string {
  const trimmed = value.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new MirrorConfigError(`${flag} is not a URL: ${trimmed} (expected http://host:8080 or https://host)`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new MirrorConfigError(`${flag} must be an http or https URL, found ${parsed.protocol}`);
  }
  return trimmed.replace(/\/+$/u, "");
}

/**
 * The copy's id for one transcript: its file name, kept inside what the hub
 * accepts. A workspace whose directory name is odd still gets a stable id,
 * because the id is derived and not asked.
 */
export function mirrorIdForTranscript(transcriptPath: string): string {
  const name = basename(transcriptPath, extname(transcriptPath));
  const cleaned = name.replace(/[^A-Za-z0-9._-]/gu, "-").replace(/^[^A-Za-z0-9]+/u, "");
  const bounded = cleaned.slice(0, 80);
  return MIRROR_ID.test(bounded) ? bounded : "chat";
}

/**
 * Read and check the owner's token file. The content never appears in a message,
 * and neither does an argument that names no file: the likeliest reason for a
 * "path" that does not exist is a token pasted where its path should be, and the
 * message ends up on a terminal, in a log or in an editor dialog.
 */
export async function readMirrorTokenFile(written: string): Promise<string> {
  // `~/…` is how the setting's own example and config.yaml write it.
  const path = expandHomePath(written);
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(path);
  } catch {
    throw new MirrorConfigError(
      `${MIRROR_TOKEN_FILE_ENV}: no readable file at the path given (${path.length} characters, not shown). ` +
        "Expected the path of a file holding the token, never the token itself",
    );
  }
  if (!info.isFile()) throw new MirrorConfigError(`${MIRROR_TOKEN_FILE_ENV} ${path} is not a regular file`);
  if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
    throw new MirrorConfigError(`${MIRROR_TOKEN_FILE_ENV} ${path} is accessible to other users; run chmod 600 on it`);
  }
  const token = (await readFile(path, "utf8")).trim();
  if (token.length < MIN_TOKEN_CHARS) {
    throw new MirrorConfigError(
      `${MIRROR_TOKEN_FILE_ENV} ${path} must hold at least ${MIN_TOKEN_CHARS} characters (the hub's own token, for example: openssl rand -base64 32)`,
    );
  }
  if (!/^[\x21-\x7e]+$/u.test(token)) {
    throw new MirrorConfigError(`${MIRROR_TOKEN_FILE_ENV} ${path} must hold one line of printable characters, without spaces`);
  }
  return token;
}

/**
 * The mirror the environment asks for, or undefined when it asked for none.
 *
 * Both halves are needed: a URL without a token would push to a hub that
 * answers 401 on every batch, and a token without a URL has nowhere to go. A
 * half-set configuration is an error rather than a silent "off", because the
 * user who typed one of them believes they typed both.
 */
export async function mirrorSettingsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  profile?: string,
): Promise<MirrorSettings | undefined> {
  const rawUrl = env[MIRROR_URL_ENV]?.trim() ?? "";
  const rawTokenFile = env[MIRROR_TOKEN_FILE_ENV]?.trim() ?? "";
  if (rawUrl === "" && rawTokenFile === "") return undefined;
  if (rawUrl === "") {
    throw new MirrorConfigError(`${MIRROR_TOKEN_FILE_ENV} is set but ${MIRROR_URL_ENV} is not: a token needs a hub to show it to`);
  }
  if (rawTokenFile === "") {
    throw new MirrorConfigError(`${MIRROR_URL_ENV} is set but ${MIRROR_TOKEN_FILE_ENV} is not: the hub admits no owner without its token`);
  }
  const hubUrl = normalizeMirrorUrl(rawUrl);
  const token = await readMirrorTokenFile(rawTokenFile);
  const host = (env[MIRROR_HOST_ENV]?.trim() || hostname() || "unknown").slice(0, 60);
  const redact = (env[MIRROR_REDACT_ENV]?.trim() ?? "").toLowerCase() === "on";
  return { hubUrl, token, host, redact, ...(profile ? { profile } : {}) };
}

export async function mirrorFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  profile?: string,
): Promise<(MirrorHostHandle & { hubUrl: string; host: string; redact: boolean }) | undefined> {
  const settings = await mirrorSettingsFromEnv(env, profile);
  if (settings === undefined) return undefined;
  const { hubUrl, host, redact } = settings;
  return { ...createMirrorHandle(settings), hubUrl, host: host ?? "", redact: redact === true };
}

/**
 * A factory plus the way to drain it.
 *
 * A client's timers are unref'd, so a mirror never keeps a process alive; the
 * price is that a batch still queued when the host exits is simply gone, and
 * the copy on the hub would stay behind by its last few events until the chat
 * produced another one. `closeAll` is how a host pays that debt on the way out.
 */
export interface MirrorHostHandle {
  /** What a host passes to `ChatStorageOptions.mirror`. */
  factory: MirrorSinkFactory;
  /**
   * Delete the hub's copy of one chat without mirroring it: one DELETE, and no
   * client left behind (no heartbeat, no mailbox read, no log line saying the
   * chat is mirrored). For a chat discarded while the mirror is off.
   */
  dropCopy(info: { workspaceRoot: string; transcriptPath: string }): Promise<void>;
  /** The clients opened so far and not yet closed, oldest first. */
  readonly sinks: readonly MirrorClient[];
  /** Flush every mirror this host opened. Safe to call twice. */
  closeAll(): Promise<void>;
}

export function createMirrorHandle(settings: MirrorSettings): MirrorHostHandle {
  const hubUrl = normalizeMirrorUrl(settings.hubUrl);
  const host = settings.host?.trim() || hostname() || "unknown";
  const redactor =
    settings.redact === true ? createMirrorRedactor({ secretValues: settings.secretValues }) : undefined;
  const sinks: MirrorClient[] = [];
  // A closed client is let go: a session that opens many chats must not keep
  // every client it ever made, with its closures, until it exits.
  const prune = (): void => {
    for (let index = sinks.length - 1; index >= 0; index -= 1) {
      if (sinks[index]!.isClosed) sinks.splice(index, 1);
    }
  };
  const handle: MirrorHostHandle = {
    factory: (info) => {
      const id = mirrorIdForTranscript(info.transcriptPath);
      const client = new MirrorClient({
        hubUrl,
        id,
        token: settings.token,
        origin: { host, workspace: info.workspaceRoot, profile: settings.profile ?? "" },
        ...(redactor === undefined ? {} : { redactEvent: (event) => redactor.redact(event) }),
        ...(settings.flushDelayMs === undefined ? {} : { flushDelayMs: settings.flushDelayMs }),
        ...(settings.fetchImpl === undefined ? {} : { fetchImpl: settings.fetchImpl }),
        // Only a host with somewhere to put the text ever reads the mailbox; the
        // id travels with it because one session mirrors several chats.
        ...(settings.onInput === undefined
          ? {}
          : { onInput: (items: readonly MirrorIncoming[]) => settings.onInput?.(items, id) }),
        ...(settings.acceptsInput === undefined ? {} : { acceptsInput: settings.acceptsInput }),
        ...(settings.inputWaitMs === undefined ? {} : { inputWaitMs: settings.inputWaitMs }),
        onProblem: settings.log,
      });
      prune();
      sinks.push(client);
      settings.log?.(
        `chat mirrored to ${hubUrl} as ${id}${redactor === undefined ? "" : " (credentials masked)"}${
          settings.onInput === undefined ? "" : ", viewer text accepted"
        }`,
      );
      return client;
    },
    async dropCopy(info) {
      const client = new MirrorClient({
        hubUrl,
        id: mirrorIdForTranscript(info.transcriptPath),
        token: settings.token,
        origin: { host, workspace: info.workspaceRoot, profile: settings.profile ?? "" },
        heartbeatMs: 0,
        ...(settings.fetchImpl === undefined ? {} : { fetchImpl: settings.fetchImpl }),
        onProblem: settings.log,
      });
      try {
        await client.dropped();
      } finally {
        await client.close();
      }
    },
    get sinks() {
      prune();
      return sinks;
    },
    async closeAll() {
      // One at a time: each client bounds its own attempt, and a hub that is
      // down must not make the host's exit wait for every chat in turn.
      for (const client of sinks) {
        await client.close().catch(() => undefined);
      }
    },
  };
  return handle;
}

/** The factory alone, for a host that has no exit hook to drain it with. */
export function createMirrorSinkFactory(settings: MirrorSettings): MirrorSinkFactory {
  return createMirrorHandle(settings).factory;
}
