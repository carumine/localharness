/**
 * `/mirror` — let another device watch this session, switched on mid-session.
 *
 * The CLI's half of the mirror: the hub and its routes live in `localharness-web`,
 * the tee, the gate and the inbox in `@localharness/tools-node`. What is decided
 * here is only what a terminal asks and shows, so the flow is testable without a
 * model, a hub or a TTY.
 *
 * Asking here is safe in a way it is not in the webview: the CLI's prompt line is
 * not the chat, so a hub URL or a token path typed at `You ›` is never written to
 * the transcript and therefore never copied. The token itself is still read from a
 * file, never typed — `ps` and the shell history would keep it.
 *
 * The confirmation is the point of this file, and it says the same thing the VS
 * Code dialog says: switching on sends the whole conversation from its first
 * event, tool output included, to another machine. What comes back is text and
 * nothing else — a viewer may leave a message, which arrives here as a notice and
 * in `/mirror inbox`, and becomes a message in the chat only if the person at this
 * keyboard types it. Nothing on a hub runs here, approves here or touches a file
 * here, and the lines that say so here, in `composerMenuModel.ts` and in
 * `mirrorControl.ts` have to stay true together.
 */

import { hostname } from "node:os";
import {
  MirrorConfigError,
  MIRROR_HOST_ENV,
  MIRROR_REDACT_ENV,
  MIRROR_TOKEN_FILE_ENV,
  MIRROR_URL_ENV,
  normalizeMirrorUrl,
  readMirrorTokenFile,
  type MirrorGate,
  type MirrorInbox,
} from "@localharness/tools-node";

/** What `/mirror` was asked to do, as the parser classified it. */
export type RemoteAction = "status" | "on" | "off" | "inbox" | "input";

/** The hub and token path given on the command line; either may be absent. */
export interface RemoteRequest {
  action: RemoteAction;
  hub?: string;
  tokenFile?: string;
  /** `/mirror inbox clear`: throw the waiting text away instead of listing it. */
  clear?: boolean;
  /** `/mirror input on|off`. */
  accept?: boolean;
}

/** What this session was started with. Read once: the env does not change. */
export interface RemoteConfig {
  /** `LOCALHARNESS_MIRROR_URL`; "" when unset. */
  hubUrl: string;
  /** `LOCALHARNESS_MIRROR_TOKEN_FILE`; "" when unset. Never the token itself. */
  tokenFile: string;
  /** `LOCALHARNESS_MIRROR_HOST`; "" falls back to the machine name. */
  host: string;
  /** `LOCALHARNESS_MIRROR_REDACT=on`. The confirmation still asks, and wins. */
  redact: boolean;
  /** Profile name shown on the hub. */
  profile?: string;
}

/** What the gate reports, without a token or a path in it. */
export interface RemoteState {
  enabled: boolean;
  hubUrl: string;
  host: string;
  redact: boolean;
  /** Chats this session has opened: what switching on covers. */
  chats: number;
  /** Whether text a viewer leaves is picked up here. */
  acceptsInput: boolean;
  /** Messages waiting to be read, whether or not the copy is running now. */
  pending: number;
}

/** The text a viewer leaves, and the owner's say over whether it is picked up. */
export interface RemoteInputHandle {
  /** Where what arrives is parked until the owner reads it. */
  readonly inbox: MirrorInbox;
  acceptsInput(): boolean;
  /** `/mirror input on|off`: takes the offer back without touching the copy. */
  setAcceptsInput(on: boolean): void;
}

export interface RemoteOutcome {
  level: "info" | "warning" | "error";
  text: string;
}

export interface RemoteCommandDeps {
  gate: MirrorGate;
  /** What the session was started with (the four LOCALHARNESS_MIRROR_* variables). */
  configured: RemoteConfig;
  /** One line at the terminal prompt; undefined means the reader pressed Ctrl+D. */
  ask(question: string): Promise<string | undefined>;
  /** A block of text shown as it is written (the confirmation, the status). */
  write(text: string): void;
  /** The viewer's side of the link: the waiting list and the switch over it. */
  input: RemoteInputHandle;
  /** One line per mirror event, for whoever redirects the session's log. */
  log?(message: string): void;
}

/** The hub as a terminal shows it: no scheme, no trailing slash. */
export function shortHub(hubUrl: string): string {
  return hubUrl.replace(/^https?:\/\//u, "").replace(/\/+$/u, "");
}

/** The state of the mirror, in one or two lines the reader can act on. */
export function remoteStatusText(state: RemoteState): string {
  const where = `${state.chats === 1 ? "chat" : `${state.chats} chats`} copied to ${shortHub(state.hubUrl)} as "${state.host}"`;
  if (state.enabled) {
    const waiting =
      state.pending === 0
        ? "nothing is waiting from a viewer"
        : `${state.pending} ${state.pending === 1 ? "message is" : "messages are"} waiting: /mirror inbox`;
    return [
      `Mirroring on · ${where} · ${state.redact ? "credentials masked in the copy" : "copy as recorded"}`,
      "Nothing runs from the other device: the model, the tools, the files and the approvals stay here.",
      state.acceptsInput
        ? `It may leave you text, and ${waiting}.`
        : `It cannot leave you text (/mirror input on lets it)${state.pending > 0 ? `, ${state.pending} still here` : ""}.`,
      `/mirror off stops the copy; the part already on the hub stays there until its retention removes it.`,
    ].join("\n");
  }
  if (state.hubUrl === "") {
    return [
      "Mirroring off · nothing has left this machine.",
      `Start it with /mirror on <url> <token-file>, or with ${MIRROR_URL_ENV} and`,
      `${MIRROR_TOKEN_FILE_ENV} set before the session began, or with url and tokenFile in`,
      "the mirror: section of config.yaml. The copy starts from this session's first event,",
      "so nothing said before the switch is lost.",
    ].join("\n");
  }
  return [
    `Mirroring off · last hub ${shortHub(state.hubUrl)}.`,
    "Nothing more leaves this machine; the copy there stays until its retention removes it, or",
    "until a chat with the same name is deleted here, which asks the hub to drop it too.",
    `/mirror on starts it again from this session's first event.`,
  ].join("\n");
}

/**
 * What switching on sends, said in full before anything leaves. The same facts
 * the VS Code dialog gives, in the terminal's narrower width.
 */
export function remoteStartDetail(hubUrl: string, host: string, chats: number): string {
  return [
    `Copy this session's ${chats === 1 ? "chat" : `${chats} chats`} to ${shortHub(hubUrl)},`,
    `shown there as "${host}".`,
    "",
    "What leaves this machine, and keeps going while the chats run:",
    "  - every message and every tool result of each chat, from its FIRST event,",
    "    including the turns made before this switch and the content of files they read",
    "  - the machine name, the workspace path and the model profile name",
    "",
    "What does not leave:",
    "  - the model, the tools, the files and the approvals: everything keeps running here",
    "  - nothing on the hub can run here: a viewer cannot approve a tool, steer this",
    "    chat, or reach this machine's files, keys or settings",
    "",
    "What comes back is text, and only text: a viewer may leave a message, which shows",
    "up here as a notice and under /mirror inbox. It becomes a message in this chat",
    "only if you type it yourself. /mirror input off stops picking it up at any moment.",
    "",
    "The hub keeps the copy with its own storage settings - encrypted only if that hub",
    "encrypts its chats - until its retention removes it. Over a plain http hub the copy",
    "travels unencrypted across the network: on an untrusted network use https or a tunnel.",
  ].join("\n");
}

/**
 * The question that decides, in one answer, what goes and whether it goes. No
 * answer is a no: sending is never the default. When the session was started with
 * LOCALHARNESS_MIRROR_REDACT=on that is what the question recommends, because it
 * is what the launch flags would have done.
 */
export function remoteConfirmQuestion(preferMasked: boolean): string {
  return preferMasked
    ? "Send it? [m] masked credentials (as this session was started), [p] as recorded, or [N]o (default N): "
    : "Send it? [m] masked credentials, [p] as recorded, or [N]o (default N): ";
}

/** The answer to that question; anything else is a no. */
export function parseRemoteAnswer(answer: string | undefined): "masked" | "plain" | "no" {
  const trimmed = (answer ?? "").trim().toLowerCase();
  if (trimmed === "m" || trimmed === "masked") return "masked";
  if (trimmed === "p" || trimmed === "plain") return "plain";
  return "no";
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Where the mirror's hub came from, as `/status` names it: the flag, the
 * variable or config.yaml, in that order of precedence. Undefined when none of
 * them names a hub.
 */
export function mirrorOriginLabel(sources: {
  /** `--mirror-to`, when given. */
  flag?: string;
  /** The environment before config.yaml was put under it. */
  env: NodeJS.ProcessEnv;
  /** `mirror.url` of config.yaml. */
  configUrl?: string;
}): string | undefined {
  if ((sources.flag ?? "").trim() !== "") return "--mirror-to";
  if ((sources.env[MIRROR_URL_ENV] ?? "").trim() !== "") return MIRROR_URL_ENV;
  if ((sources.configUrl ?? "").trim() !== "") return "config.yaml";
  return undefined;
}

/** The four LOCALHARNESS_MIRROR_* variables, as the session sees them. */
export function remoteConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  profile?: string,
): RemoteConfig {
  return {
    hubUrl: (env[MIRROR_URL_ENV] ?? "").trim(),
    tokenFile: (env[MIRROR_TOKEN_FILE_ENV] ?? "").trim(),
    host: (env[MIRROR_HOST_ENV] ?? "").trim(),
    redact: (env[MIRROR_REDACT_ENV] ?? "").trim().toLowerCase() === "on",
    ...(profile ? { profile } : {}),
  };
}

/** What the gate reports now, with nothing secret in it. */
export function remoteStateOf(gate: MirrorGate, input: RemoteInputHandle): RemoteState {
  return {
    enabled: gate.enabled,
    hubUrl: gate.hubUrl,
    host: gate.hostLabel,
    redact: gate.redact,
    chats: gate.chats,
    acceptsInput: input.acceptsInput(),
    pending: input.inbox.count,
  };
}

/**
 * A viewer's words, made safe to print: escape sequences and control characters
 * are gone, the words are not. This text arrived from another machine, and a raw
 * ESC would let it redraw the terminal the owner is reading — the one way a
 * message could do something the owner never asked for.
 */
export function safeTerminalText(text: string, maxChars = 240): string {
  const stripped = text
    // biome-ignore-start lint/suspicious/noControlCharactersInRegex: the control characters are
    // the point. This text arrived from another machine, so the escape sequences and the control
    // characters are matched by their code points and dropped before anything is printed.
    .replace(/\u001B\][\s\S]*?(?:\u0007|\u001B\\)/gu, "")
    .replace(/\u001B\[[0-9;?]*[ -/]*[@-~]/gu, "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu, "")
    // biome-ignore-end lint/suspicious/noControlCharactersInRegex: deliberate stripping
    .replace(/\s+/gu, " ")
    .trim();
  if (stripped.length <= maxChars) return stripped;
  return `${stripped.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/** The hour and minute the hub received a message, as the hub wrote them (UTC). */
function clockOf(iso: string): string {
  const match = /^\d{4}-\d{2}-\d{2}T(\d{2}:\d{2})/u.exec(iso);
  return match?.[1] === undefined ? "" : `${match[1]} UTC`;
}

/** What a viewer left, listed the way a terminal reads a list. */
export function remoteInboxText(
  items: readonly { text: string; at: string; chatId: string }[],
  dropped: number,
): string {
  if (items.length === 0) {
    return [
      "Nothing waiting from a viewer.",
      ...(dropped > 0
        ? [`${dropped} earlier message(s) were dropped unread because this list was full.`]
        : []),
    ].join("\n");
  }
  // The copy's id is a file name, and noise in the common case of one chat: it is
  // worth showing only when the messages come from more than one.
  const severalChats = new Set(items.map((item) => item.chatId)).size > 1;
  const lines = items.map((item, index) => {
    const when = clockOf(item.at);
    const from = severalChats && item.chatId !== "" ? ` [${item.chatId}]` : "";
    return `  ${index + 1}. [${when}]${from} ${safeTerminalText(item.text)}`;
  });
  return [
    `${items.length} ${items.length === 1 ? "message" : "messages"} a viewer left for this session, oldest first:`,
    ...lines,
    "",
    "Nothing has been sent and nothing has run: these are words from another device.",
    "Type them yourself if you want them in the chat; /mirror inbox clear throws them away.",
    ...(dropped > 0 ? [`${dropped} earlier message(s) were dropped unread because this list was full.`] : []),
  ].join("\n");
}

/**
 * The notice printed the moment text arrives, without the owner having asked.
 * Short by intent: it lands in the middle of whatever the terminal is doing.
 */
export function remoteArrivalText(texts: readonly string[], pending: number): string {
  const first = texts[0] ?? "";
  const more = texts.length > 1 ? ` (and ${texts.length - 1} more)` : "";
  return (
    `a viewer left text: "${safeTerminalText(first, 120)}"${more} · ` +
    `${pending} waiting · nothing was sent · /mirror inbox`
  );
}

/**
 * Run one `/mirror` command. Never throws: a hub that is not a URL, a token file
 * the reader cannot read and a reader who backs out are all answers, not errors
 * to crash on.
 */
export async function applyRemoteCommand(
  request: RemoteRequest,
  deps: RemoteCommandDeps,
): Promise<RemoteOutcome> {
  const { gate, configured, ask, write, input } = deps;

  if (request.action === "status") {
    write(remoteStatusText(remoteStateOf(gate, input)));
    return { level: "info", text: gate.enabled ? "watching this session from another device" : "not mirroring" };
  }

  // What a viewer left is text, and here it stays text: listing it sends nothing
  // and runs nothing. Clearing it is the owner's way of saying "not this".
  if (request.action === "inbox") {
    if (request.clear === true) {
      const gone = input.inbox.clear();
      return {
        level: "info",
        text: gone === 0 ? "nothing was waiting from a viewer" : `threw away ${gone} message(s) from a viewer`,
      };
    }
    write(remoteInboxText(input.inbox.pending(), input.inbox.dropped));
    return {
      level: "info",
      text:
        input.inbox.count === 0
          ? "no text waiting from a viewer"
          : `${input.inbox.count} message(s) waiting · nothing was sent and nothing ran`,
    };
  }

  if (request.action === "input") {
    const on = request.accept === true;
    // Remembered even while the copy is dark: the wish outlives this enabling, and
    // the next `/mirror on` starts with it.
    input.setAcceptsInput(on);
    if (!gate.enabled) {
      return {
        level: "info",
        text: on
          ? "text from a viewer will be picked up once the copy runs (/mirror on)"
          : "text from a viewer will not be picked up",
      };
    }
    return {
      level: "info",
      text: on
        ? "picking up text a viewer leaves · it arrives as a notice here, and nothing runs by itself"
        : `stopped picking up text from a viewer · ${
            input.inbox.count === 0 ? "nothing was waiting" : `${input.inbox.count} still here: /mirror inbox`
          }`,
    };
  }

  if (request.action === "off") {
    if (!gate.enabled) {
      return {
        level: "info",
        text:
          gate.hubUrl === ""
            ? "not mirroring · nothing has left this machine (/mirror on starts it)"
            : `not mirroring · the copy on ${shortHub(gate.hubUrl)} stays there until its retention removes it`,
      };
    }
    const hubUrl = gate.hubUrl;
    await gate.disable();
    return {
      level: "info",
      text: `stopped copying to ${shortHub(hubUrl)} · the copy there stays until its retention removes it`,
    };
  }

  // `/mirror on` with the mirror already lit is a no, not a second enabling:
  // enabling again would resend the whole session for nothing.
  if (gate.enabled) {
    return {
      level: "info",
      text: `already copying to ${shortHub(gate.hubUrl)} as "${gate.hostLabel}" · /mirror off stops it`,
    };
  }

  // The prompt line is not the chat, so asking here does not put a hub URL into
  // the transcript the way asking in a webview would.
  let rawHubUrl = (request.hub ?? "").trim() || configured.hubUrl;
  let rawTokenFile = (request.tokenFile ?? "").trim() || configured.tokenFile;
  if (rawHubUrl === "") {
    const typed = await ask(`hub URL (not in ${MIRROR_URL_ENV} nor in config.yaml) - e.g. https://pi.local: `);
    if (typed === undefined) return { level: "info", text: "cancelled" };
    rawHubUrl = typed.trim();
  }
  if (rawTokenFile === "") {
    const typed = await ask(
      `path of the file holding the hub's token (not in ${MIRROR_TOKEN_FILE_ENV} nor in config.yaml): `,
    );
    if (typed === undefined) return { level: "info", text: "cancelled" };
    rawTokenFile = typed.trim();
  }
  if (rawHubUrl === "" || rawTokenFile === "") {
    return {
      level: "warning",
      text: `a hub needs both halves: /mirror on <url> <token-file> · the hub admits no owner without its token`,
    };
  }

  let hubUrl: string;
  try {
    hubUrl = normalizeMirrorUrl(rawHubUrl, "hub URL");
  } catch (error) {
    return { level: "error", text: messageOf(error) };
  }
  let token: string;
  try {
    // The message names the file and what is wrong with it (permissions, length);
    // it never contains the token, so it is safe to print.
    token = await readMirrorTokenFile(rawTokenFile);
  } catch (error) {
    return { level: "error", text: messageOf(error) };
  }

  const host = configured.host || hostname() || "unknown";
  write(remoteStartDetail(hubUrl, host, gate.chats));
  const answer = parseRemoteAnswer(await ask(remoteConfirmQuestion(configured.redact)));
  if (answer === "no") {
    return { level: "info", text: `not sent · nothing left this machine (${shortHub(hubUrl)} was not contacted)` };
  }
  try {
    gate.enable({
      hubUrl,
      token,
      host,
      // The answer wins over the env: this is the moment the decision is made.
      redact: answer === "masked",
      // What a viewer leaves lands in the session's inbox and waits there: the
      // switch over it is the session's, not this command's, so it is read back
      // from there with every batch rather than fixed here.
      onInput: (items, chatId) => input.inbox.collect(items, chatId),
      acceptsInput: () => input.acceptsInput(),
      ...(configured.profile ? { profile: configured.profile } : {}),
      ...(deps.log ? { log: deps.log } : {}),
    });
  } catch (error) {
    return {
      level: "error",
      text: error instanceof MirrorConfigError ? messageOf(error) : `could not start the mirror: ${messageOf(error)}`,
    };
  }
  return {
    level: "info",
    text:
      `copying this session's ${gate.chats === 1 ? "chat" : `${gate.chats} chats`} to ${shortHub(hubUrl)}` +
      ` as "${host}"${answer === "masked" ? " · credentials masked" : ""}` +
      ` · nothing runs from there${input.acceptsInput() ? " · a viewer may leave text: /mirror inbox" : ""}`,
  };
}
