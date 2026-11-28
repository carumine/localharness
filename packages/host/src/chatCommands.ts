/**
 * Slash commands typed into a chat box, read the same way in the editor and
 * the web chat. The CLI keeps its own parser (it has more commands and its own
 * terminal rendering); `/record` and `/compact` keep their own parsers too,
 * because their grammar is theirs.
 *
 * What this module decides, once for every host:
 * - which messages are commands: only a box that starts with `/word`, where the
 *   word is a known command or looks like one. `/home/user/x.ts is broken` is a
 *   message, because a path has a second slash;
 * - what an unknown command does: it is refused with the list, never sent to
 *   the model as a message, and `//text` sends `/text` as a message on purpose;
 * - the catalogue the hosts show in `/help` and in the `/` menu;
 * - the full help of every chat command, the CLI's included, that
 *   `/help <command>` prints on every surface (`CHAT_COMMAND_REFERENCE`).
 */

import type { SessionMemory } from "@localharness/tools-node";

export type ChatCommandName = "help" | "status" | "memory" | "new" | "profile" | "diff" | "record" | "compact" | "mirror";

export interface ChatCommandInfo {
  name: ChatCommandName;
  /** How it is typed, with its arguments. */
  usage: string;
  /** One line: what it does. */
  summary: string;
}

/**
 * The six groups every host's `/help` lists the commands under, in this order.
 * They follow the sections of `localharness --help`, so the terminal's two
 * helps and the chat boxes' one read the same way.
 */
export const COMMAND_GROUPS = [
  "Chat",
  "Model and profile",
  "Tools and permissions",
  "Memory and context",
  "Collaboration",
  "Diagnostics",
] as const;

export type CommandGroup = (typeof COMMAND_GROUPS)[number];

/** Where a chat command is typed: the CLI, VS Code (local or remote mode), the web host's page and the desktop app. */
export type ChatCommandSurface = "cli" | "vscode" | "remote" | "web";

/**
 * The full help of one chat command, for `/help <command>` on every surface.
 *
 * One reference covers the CLI's commands and the chat box's: the CLI keeps
 * its own parser and list (`apps/cli/src/chat/commands.ts`), the editor and
 * the web host use `parseChatCommand`, and each surface has a test that its
 * commands and this reference agree, so a command added without help fails.
 */
export interface ChatCommandReference {
  /** Without the slash. */
  name: string;
  /** Other spellings the CLI accepts. */
  aliases?: readonly string[];
  /** The compact form, as `/help` and the `/` menu show it. */
  usage: string;
  /** One line: what it does. */
  summary: string;
  /** The `/help` group it is listed under. */
  group: CommandGroup;
  /** Each accepted form and its effect. */
  forms: ReadonlyArray<readonly [form: string, effect: string]>;
  /** What it changes, what it never changes, and its limits. */
  details: readonly string[];
  examples: readonly string[];
  /** Where it is accepted. */
  surfaces: readonly ChatCommandSurface[];
  /** What is different on one surface, including where it is absent. */
  notes?: Partial<Record<ChatCommandSurface, string>>;
}

const SURFACE_LABEL: Record<ChatCommandSurface, string> = {
  cli: "CLI",
  vscode: "VS Code",
  remote: "VS Code remote mode",
  web: "web and desktop",
};

const MODES_RESET =
  "Session permission and SSH modes go back to the profile (CLI and web host; on a web host, for every connected device).";

export const CHAT_COMMAND_REFERENCE: readonly ChatCommandReference[] = [
  {
    name: "help",
    aliases: ["?"],
    usage: "/help [command]",
    summary: "list the commands, or explain one",
    group: "Diagnostics",
    forms: [
      ["/help", "one line per command this chat accepts"],
      ["/help <command>", "what the command does, its arguments, where it works and examples; the slash is optional"],
    ],
    details: ["The answer is shown to you only: it is not sent to the model and not written to the chat file."],
    examples: ["/help", "/help permissions", "/help /record"],
    surfaces: ["cli", "vscode", "remote", "web"],
  },
  {
    name: "status",
    usage: "/status",
    summary: "profile, model, endpoint, context, recording, encryption and memory",
    group: "Model and profile",
    forms: [["/status", "what this chat runs on"]],
    details: [
      "Shows the profile, the model, the endpoint and whether it answers, the context size, image support, recording, encryption and memory. Changes nothing.",
    ],
    examples: ["/status"],
    surfaces: ["cli", "vscode", "remote", "web"],
    notes: {
      cli: "Also the workspace, the effective permissions with the session mode, how many chats are stored and their size, and services that did not start; /verbose adds the chat file.",
      vscode: "Also the permission mode, SSH, the chat file and the workspace.",
      remote: "The host answers: its profile, its model and endpoint, and its private artifact area.",
      web: "Also the mode: private artifact area, or the workspace the desktop app opened.",
    },
  },
  {
    name: "memory",
    usage: "/memory [text]",
    summary: "show the memory index, or search it",
    group: "Memory and context",
    forms: [
      ["/memory", "the memory index the model starts each chat from: global memories plus this workspace's"],
      ["/memory <text>", "search the memory: up to 10 matches with kind, scope, name, date and description"],
    ],
    details: [
      "Read-only. Needs the profile's memory: section; without it the answer says how to turn it on (memory: { enabled: true }). With storage.encryption: required the store opens only once the storage key is unlocked.",
    ],
    examples: ["/memory", "/memory build commands"],
    surfaces: ["cli", "vscode", "remote", "web"],
  },
  {
    name: "new",
    usage: "/new",
    summary: "start a new chat",
    group: "Chat",
    forms: [["/new", "close this chat and open an empty one on the same profile"]],
    details: [
      MODES_RESET,
      "A chat that is not recorded is gone once replaced; the CLI warns when it had unsaved events.",
    ],
    examples: ["/new"],
    surfaces: ["cli", "vscode", "remote", "web"],
    notes: {
      cli: "With a history: section (writeOnClose), the chat's history entries are written first: one short generation, at most 90 s, only for a recorded chat.",
      vscode: "The same as the + button.",
      remote: "The host opens the new chat for every device connected to it.",
      web: "Refused while a turn runs. Every device connected to the host moves to the new chat.",
    },
  },
  {
    name: "profile",
    aliases: ["profiles"],
    usage: "/profile [name]",
    summary: "list the profiles, or switch keeping the conversation",
    group: "Model and profile",
    forms: [
      ["/profile", "the profiles of the configuration file, the active one marked with *"],
      ["/profile <name>", "switch to that profile (exact name) and keep the conversation"],
    ],
    details: [
      "A switch changes the model endpoint and the profile's policies; the next message goes to the new model with the whole history behind it. Refused while a turn runs.",
      "Session permission and SSH modes go back to the new profile's settings (CLI and web host).",
    ],
    examples: ["/profile", "/profile local"],
    surfaces: ["cli", "vscode", "remote", "web"],
    notes: {
      cli: "A LOCALHARNESS_API_BASE override is dropped at the switch. MCP servers keep the startup profile's configuration.",
      vscode: "The same as the profile selector. \"Allow\" survives the switch only if the new profile allows file writes and the terminal; otherwise the chat goes to \"Ask\". Profile, Ask and Deny stay.",
    },
  },
  {
    name: "resume",
    aliases: ["chats"],
    usage: "/resume [id]",
    summary: "list the chats of this workspace, or reopen one",
    group: "Chat",
    forms: [
      ["/resume", "the stored chats of this workspace, newest first, the current one marked with *"],
      ["/resume <id>", "reopen that chat: the conversation goes on and new events are appended to its file"],
    ],
    details: [
      `The id is the one the list shows (the transcript's file name). ${MODES_RESET}`,
      "With a history: section (writeOnClose), the chat being left writes its history entries first.",
    ],
    examples: ["/resume", "/resume 2026-01-01T09-00-00-000Z-project.jsonl"],
    surfaces: ["cli"],
    notes: {
      vscode: "The chat list (☰ in the top bar).",
      remote: "Use the chat list; it shows the host's chats.",
      web: "Use the chat list in the sidebar. localharness-web --resume <id> or --resume-last reopens a chat at startup.",
    },
  },
  {
    name: "history",
    usage: "/history [text]",
    summary: "search the chats of this workspace by id and title",
    group: "Chat",
    forms: [
      ["/history", "the same list as /resume"],
      ["/history <text>", "only the chats whose id or title contains the text"],
    ],
    details: [
      "Read-only. It searches stored chats, not the shared work history of the history: section, which has no chat command.",
    ],
    examples: ["/history", "/history parser"],
    surfaces: ["cli"],
    notes: {
      vscode: "The chat list (☰ in the top bar).",
      web: "Search chats, in the sidebar.",
    },
  },
  {
    name: "compact",
    usage: "/compact [focus]",
    summary: "summarise the conversation and continue from the summary",
    group: "Chat",
    forms: [
      ["/compact", "the model summarises the conversation; the chat goes on from the summary"],
      ["/compact <focus>", "the same, telling the summary what to keep in particular"],
    ],
    details: [
      "The chat continues from the summary, the newest messages and the current text of recently touched files. It holds the chat busy like a turn: Stop (Ctrl+C in the CLI) cancels it, and a cancelled compaction changes nothing.",
    ],
    examples: ["/compact", "/compact keep the failing test names and the plan"],
    surfaces: ["cli", "vscode", "remote", "web"],
    notes: {
      cli: "With a history: section the summary's goal, results and errors also become history entries, without another generation.",
    },
  },
  {
    name: "record",
    usage: "/record [on|off|save|discard]",
    summary: "show or change whether this chat is written to disk",
    group: "Memory and context",
    forms: [
      ["/record", "whether this chat is written, and where"],
      ["/record on", "write the chat from its start and keep writing; later chats of this session are recorded too"],
      ["/record off", "stop writing: new events stay in memory, the file keeps what it had; later chats start unrecorded"],
      ["/record save", "write the chat up to here once, then stay off"],
      ["/record discard", "delete this chat's file and stay off"],
    ],
    details: [
      "Overrides storage.recording for this chat. A workspace policy that forbids recording wins, and with storage.encryption: required nothing is written while the storage key is locked.",
    ],
    examples: ["/record", "/record on", "/record discard"],
    surfaces: ["cli", "vscode", "remote", "web"],
    notes: {
      web: "With recording: ask, a chat starts unrecorded and says how to record it.",
    },
  },
  {
    name: "mirror",
    aliases: ["remote"],
    usage: "/mirror [on [url] [token-file] | off | inbox [clear] | input on|off]",
    summary: "let another device watch this session on a mirror hub, and read what it left",
    group: "Collaboration",
    forms: [
      ["/mirror", "whether a hub is receiving a copy of this session, which hub, with what label, what is waiting"],
      ["/mirror on", "start the copy on the configured hub (mirror: in config.yaml, or its override), after showing what leaves and asking"],
      ["/mirror on <url> <token-file>", "same on a hub named here; the token is read from that file, never typed"],
      ["/mirror off", "stop the copy; what the hub already holds stays there until its retention removes it"],
      ["/mirror inbox", "the text a viewer left for you, oldest first; listing it sends nothing"],
      ["/mirror inbox clear", "throw that text away without using it"],
      ["/mirror input on", "start picking up text a viewer leaves; the copy keeps running either way"],
      ["/mirror input off", "stop picking it up, without touching the copy; what was left waits on the hub"],
    ],
    details: [
      "The copy is of the chat, not of the machine: every message and every tool result of each chat of this session, from its FIRST event, plus the machine name, the workspace path and the profile name.",
      "Nothing runs from the other device: no route takes an approval, a command or a file from a viewer. The model, the tools, the files and the approvals keep running here.",
      "What comes back is text only: a viewer may leave a message, which arrives as a notice and waits under /mirror inbox. It becomes a message in this chat only if you type it yourself, and /mirror input off stops picking it up without touching the copy.",
      "The hub stores the copy with its own storage settings - encrypted only if that hub encrypts its chats - and forgets it after its retention (7 days from the owner's last event by default).",
      "Needs a hub started with --mirror-token-file, and the same token in a file readable only by its owner (chmod 600). Over a plain http hub the copy travels unencrypted: on an untrusted network use https or a tunnel.",
    ],
    examples: ["/mirror", "/mirror on", "/mirror off", "/mirror inbox", "/mirror input off"],
    surfaces: ["cli", "vscode"],
    notes: {
      cli: "Between turns only: the command comes from the prompt, and the prompt is not read while a turn runs. The answer to the confirmation decides whether credentials are masked in the copy.",
      vscode: "/mirror alone is the switch: the same as the \"Mirror this chat...\" entry of the composer's + menu and the LocalHarness: Mirror This Chat to Another Device command; it asks in editors and keeps a badge while the copy runs. It takes no arguments here: the mailbox is the \"Text from the viewer\" entry next to it, and what arrives lands in the message box as a draft instead of a notice.",
      remote: "Not available: the host already shows you this chat, and whether it mirrors anything is the host's decision.",
      web: "Not available in the chat box: a web host is the hub that receives copies, and its page lists them under \"other devices\".",
    },
  },
  {
    name: "diff",
    usage: "/diff",
    summary: "show the current Git changes of the workspace",
    group: "Tools and permissions",
    forms: [["/diff", "the tracked changes of the workspace's Git repository"]],
    details: ["Read-only. Untracked files are not shown."],
    examples: ["/diff"],
    surfaces: ["cli", "vscode"],
    notes: {
      cli: "The whole git diff, coloured.",
      vscode: "git diff --stat, then the Source Control view opens.",
      remote: "Not available: each change made on the host has its own card with View diff and Undo.",
      web: "Not available, also in the desktop app's workspace mode: use the CLI or VS Code.",
    },
  },
  {
    name: "undo",
    usage: "/undo",
    summary: "revert the last verified LocalHarness change",
    group: "Tools and permissions",
    forms: [["/undo", "restore the files of the newest verified change"]],
    details: [
      "Works on the localharness/auto branch where the CLI commits each verified change of a workspace inside a Git repository; your branch, index and HEAD are not touched.",
      "Conditional: a file changed since then is a conflict, never an overwrite. Refused when file writes are denied, by the profile or by /permissions deny. The attempt is recorded in the chat, so the model sees it.",
    ],
    examples: ["/undo"],
    surfaces: ["cli"],
    notes: {
      vscode: "Accept or Undo on each change, before the turn goes on.",
      remote: "Undo and Undo all on the cards of the host's changes.",
    },
  },
  {
    name: "permissions",
    aliases: ["permission"],
    usage: "/permissions [profile|ask|allow|deny]",
    summary: "show the effective permissions, or change them for this chat",
    group: "Tools and permissions",
    forms: [
      ["/permissions", "the session mode and the effective policies"],
      ["/permissions ask", "file writes, terminal, MCP and delegation ask before each call"],
      ["/permissions allow", "they run without asking"],
      ["/permissions deny", "all four are refused"],
      ["/permissions profile", "back to what the profile says"],
    ],
    details: [
      "A deny written in the profile holds under every mode: allow and ask loosen only what the profile asks about. tools.webPolicy and tools.sensitiveFiles never change.",
      "The mode lasts for this chat on this profile: /new, /resume <id> and /profile <name> go back to the profile.",
    ],
    examples: ["/permissions", "/permissions allow", "/permissions profile"],
    surfaces: ["cli"],
    notes: {
      vscode: "The permission selector of the composer, with the same four modes.",
      remote: "The permission selector, with the host's four modes; the host applies the choice to every device.",
      web: "The permission selector, with the same rules.",
    },
  },
  {
    name: "ssh",
    usage: "/ssh allow|deny|profile",
    summary: "admit or block SSH for this chat",
    group: "Tools and permissions",
    forms: [
      ["/ssh allow", "admit ssh, scp and sftp for this chat"],
      ["/ssh deny", "block them for this chat; /ssh block is the same"],
      ["/ssh profile", "back to the profile's tools.sshPolicy"],
    ],
    details: [
      "tools.sshPolicy is blocked or allow, and /ssh allow admits SSH even when the profile blocks it. The other policies still apply: a terminal the profile denies stays denied.",
      "The mode lasts for this chat on this profile: /new, /resume <id> and /profile <name> go back to the profile.",
      "It never reaches a worker: delegate_task and consult_expert run their workers with SSH blocked, whatever this mode or any profile says.",
    ],
    examples: ["/ssh allow", "/ssh block", "/ssh profile"],
    surfaces: ["cli"],
    notes: {
      vscode: "The SSH selector of the composer.",
      remote: "The SSH selector; the host applies it to every device.",
      web: "The SSH selector.",
    },
  },
  {
    name: "verbose",
    usage: "/verbose",
    summary: "show or hide raw tool output and generation metrics",
    group: "Diagnostics",
    forms: [["/verbose", "toggle raw tool observations and per-generation timing and token details"]],
    details: ["Display only: the model receives the same text either way. LOCALHARNESS_VERBOSE=1 starts the CLI with it on."],
    examples: ["/verbose"],
    surfaces: ["cli"],
  },
  {
    name: "diagnostics",
    aliases: ["diagnostic"],
    usage: "/diagnostics",
    summary: "show the redacted support report",
    group: "Diagnostics",
    forms: [["/diagnostics", "print the report, then ask whether to save it"]],
    details: [
      "The report covers versions, the profile, the endpoint state and the services that failed, redacted. It is printed before anything is written, and it is saved only after an explicit y.",
    ],
    examples: ["/diagnostics"],
    surfaces: ["cli"],
    notes: {
      vscode: "LocalHarness: Show Support Report.",
    },
  },
  {
    name: "exit",
    aliases: ["quit"],
    usage: "/exit",
    summary: "close the session",
    group: "Chat",
    forms: [["/exit", "close the session; Ctrl+C at the prompt does the same"]],
    details: [
      "Asks first when the chat has events that were not saved. With a history: section (writeOnClose), the chat's history entries are written before the session closes.",
    ],
    examples: ["/exit"],
    surfaces: ["cli"],
  },
];

/** The reference entry for a name or alias, with or without the slash. */
export function chatCommandReference(name: string): ChatCommandReference | undefined {
  const key = name.trim().replace(/^\//u, "").toLowerCase();
  return CHAT_COMMAND_REFERENCE.find((entry) => entry.name === key || entry.aliases?.includes(key));
}

/**
 * The `/help <command>` text. `available` is the chat box's command list:
 * a command it does not offer is still explained, with a line that says so.
 */
export function chatCommandHelpText(name: string, available?: readonly string[]): string {
  const entry = chatCommandReference(name);
  if (!entry) {
    const shown = name.trim().replace(/^\//u, "");
    return `No command /${shown}. /help lists the commands of this chat.`;
  }
  const width = Math.max(...entry.forms.map(([form]) => form.length));
  const lines = [`/${entry.name} — ${entry.summary}`, ""];
  for (const [form, effect] of entry.forms) lines.push(`  ${form.padEnd(width)}  ${effect}`);
  lines.push("", ...entry.details);
  if (entry.aliases?.length) lines.push(`Also typed as ${entry.aliases.map((alias) => `/${alias}`).join(", ")}.`);
  lines.push("", `Available in: ${entry.surfaces.map((surface) => SURFACE_LABEL[surface]).join(", ")}.`);
  for (const surface of Object.keys(SURFACE_LABEL) as ChatCommandSurface[]) {
    const note = entry.notes?.[surface];
    if (note) lines.push(`- ${SURFACE_LABEL[surface]}: ${note}`);
  }
  if (available && !available.includes(entry.name)) lines.push("", "Not offered in this chat.");
  lines.push("", `Examples: ${entry.examples.join(" · ")}`);
  return lines.join("\n");
}

/** The chat-box commands, in the order `/help` and the `/` menu list them. */
const CHAT_BOX_COMMANDS: readonly ChatCommandName[] = ["help", "status", "memory", "new", "profile", "compact", "record", "diff", "mirror"];

const CATALOGUE: readonly ChatCommandInfo[] = CHAT_BOX_COMMANDS.map((name) => {
  const entry = chatCommandReference(name)!;
  return { name, usage: entry.usage, summary: entry.summary };
});

/** The commands a host offers, in catalogue order. */
export function chatCommands(available: readonly ChatCommandName[]): ChatCommandInfo[] {
  return CATALOGUE.filter((command) => available.includes(command.name));
}

export type ChatCommand =
  /** `topic`: `/help <command>` asks for that command's full help. */
  | { kind: "help"; topic?: string }
  | { kind: "status" }
  | { kind: "memory"; query?: string }
  | { kind: "new" }
  | { kind: "profile"; name?: string }
  | { kind: "diff" }
  /** `argument`: anything typed after the word, which the chat box's switch does not take. */
  | { kind: "mirror"; argument?: string }
  /** A command this host does not offer, or no command at all. */
  | { kind: "unknown"; name: string }
  /** `//text`: send `/text` to the model as an ordinary message. */
  | { kind: "message"; text: string };

const COMMAND = /^\/([a-z][a-z0-9_-]*)(?:\s+([\s\S]*))?$/iu;

/**
 * The command in a chat box, or undefined for an ordinary message. `/record`
 * and `/compact` return undefined when offered: their own parsers run first.
 */
export function parseChatCommand(
  text: string,
  available: readonly ChatCommandName[],
): ChatCommand | undefined {
  const trimmed = text.trim();
  if (trimmed.startsWith("//")) return { kind: "message", text: trimmed.slice(1) };
  const match = COMMAND.exec(trimmed);
  if (!match) return undefined;
  const typed = match[1]!.toLowerCase();
  const rest = match[2]?.trim() || undefined;
  // An alias of the reference (/remote for /mirror, /profiles for /profile)
  // reads as its command wherever that command is offered.
  const entry = chatCommandReference(typed);
  const name = entry && (available as readonly string[]).includes(entry.name) ? entry.name : typed;
  if (!(available as readonly string[]).includes(name)) return { kind: "unknown", name: typed };
  switch (name) {
    case "help":
      return rest ? { kind: "help", topic: rest } : { kind: "help" };
    case "status":
      return { kind: "status" };
    case "memory":
      return rest ? { kind: "memory", query: rest } : { kind: "memory" };
    case "new":
      return { kind: "new" };
    case "profile":
      return rest ? { kind: "profile", name: rest } : { kind: "profile" };
    case "diff":
      return { kind: "diff" };
    case "mirror":
      return rest ? { kind: "mirror", argument: rest } : { kind: "mirror" };
    default:
      // record and compact: their own parsers own them.
      return undefined;
  }
}

/** Usage column of the grouped help: a longer usage takes a line of its own. */
const HELP_USAGE_WIDTH = 23;

/** Fold `text` into lines of at most `width` columns, breaking at spaces. */
function wrapWords(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line !== "" && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else {
      line = line === "" ? word : `${line} ${word}`;
    }
  }
  if (line !== "") lines.push(line);
  return lines;
}

/**
 * The commands of `names` (names or aliases) under the six groups, in group
 * order and, inside a group, in reference order; a group with none of them is
 * left out. Every line fits in 80 columns: the summary wraps, and a usage
 * longer than its column puts the summary on the lines below it.
 */
export function chatHelpByGroup(names: readonly string[]): string[] {
  const entries = CHAT_COMMAND_REFERENCE.filter(
    (entry) => names.includes(entry.name) || entry.aliases?.some((alias) => names.includes(alias)),
  );
  const indent = " ".repeat(2 + HELP_USAGE_WIDTH + 2);
  const lines: string[] = [];
  for (const group of COMMAND_GROUPS) {
    const inGroup = entries.filter((entry) => entry.group === group);
    if (inGroup.length === 0) continue;
    if (lines.length > 0) lines.push("");
    lines.push(group);
    for (const entry of inGroup) {
      const summary = wrapWords(entry.summary, 80 - indent.length);
      if (entry.usage.length > HELP_USAGE_WIDTH) {
        lines.push(`  ${entry.usage}`, ...summary.map((line) => `${indent}${line}`));
      } else {
        const [first = "", ...rest] = summary;
        lines.push(`  ${entry.usage.padEnd(HELP_USAGE_WIDTH)}  ${first}`, ...rest.map((line) => `${indent}${line}`));
      }
    }
  }
  return lines;
}

/** The `/help` text; with a topic, the full help of that command (`/help <command>`). */
export function chatHelpText(available: readonly ChatCommandName[], topic?: string): string {
  if (topic !== undefined && topic.trim() !== "") return chatCommandHelpText(topic, available);
  return [
    ...chatHelpByGroup(available),
    "",
    "Permissions, SSH, saved chats and the support report have their own controls here; /help <name> says where.",
    "/help <command> explains one command. Anything else is a message. Start with // to send a message that begins with /.",
  ].join("\n");
}

/** The refusal of an unknown command. */
export function unknownChatCommandText(name: string, available: readonly ChatCommandName[]): string {
  const names = chatCommands(available).map((command) => `/${command.name}`).join(", ");
  const elsewhere = chatCommandReference(name) ? ` /help ${name} says where it works.` : "";
  return `Unknown command /${name}: it was not sent to the model. Commands here: ${names}.${elsewhere} Start with // to send it as a message.`;
}

/** `/memory [text]`: the index the model starts from, or what a search finds. */
export async function memoryCommandText(
  memory: SessionMemory | undefined,
  maxIndexChars: number | undefined,
  query?: string,
  problem?: string,
): Promise<string> {
  if (!memory) return problem ?? "Memory is off for this profile: add memory: { enabled: true } to the profile.";
  if (query === undefined) {
    const block = memory.promptBlock(maxIndexChars ?? 4_000).trim();
    return block === "" ? "The memory is empty." : block;
  }
  const result = await memory.search(query, 10);
  const lines = result.records.map(
    (record) =>
      `- [${record.kind}${record.workspace === undefined ? ", global" : ""}] ${record.name} (${record.updatedAt.slice(0, 10)}): ${record.description}`,
  );
  if (lines.length === 0) return `${result.note ? `${result.note}\n` : ""}No memory matches "${query}".`;
  return `${result.note ? `${result.note}\n` : ""}${lines.join("\n")}`;
}

/** `/status`: one line per fact, the label padded so the values line up. */
export function statusCommandText(facts: ReadonlyArray<readonly [label: string, value: string | undefined]>): string {
  const shown = facts.filter((fact): fact is readonly [string, string] => fact[1] !== undefined && fact[1] !== "");
  const width = Math.max(...shown.map(([label]) => label.length));
  return shown.map(([label, value]) => `${label.padEnd(width)}  ${value}`).join("\n");
}

/**
 * What a host says when `~/.localharness/config.yaml` does not exist and the
 * built-in defaults run: without it the first thing a new user sees is
 * "server not reachable" with no hint that a file is missing.
 */
export function missingConfigText(path: string, apiBase: string): string {
  return `No configuration file at ${path}: using the built-in defaults (${apiBase}). README → Quick start has a minimal one.`;
}

/** `/profile` without a name: the profiles, the active one marked. */
export function profileListText(profiles: readonly string[], active: string): string {
  return [
    ...profiles.map((name) => `${name === active ? "*" : " "} ${name}`),
    "",
    "/profile <name> switches, keeping the conversation.",
  ].join("\n");
}
