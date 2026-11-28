/**
 * The CLI's slash-command surface, kept pure so it can be tested without a
 * terminal, a config file or a model.
 *
 * A line is a command only when it starts with `/` — everything else is a
 * message for the model, including a line that merely mentions a slash. An
 * unknown command is reported rather than sent to the model: a mistyped
 * `/profle` silently becoming a prompt is how a user ends up believing they
 * switched profile when they did not.
 */

import { CHAT_COMMAND_REFERENCE, chatHelpByGroup } from "@localharness/host";
import type { ProfileCard } from "@localharness/tools-node";
import type { SessionPermissionMode } from "./sessionPermissions.js";

/** One selectable profile, as the session knows it. */
export type ProfileChoice = ProfileCard;

export type SessionCommand =
  | { kind: "message"; text: string }
  | { kind: "exit" }
  /** `topic`: `/help <command>` asks for that command's full help. */
  | { kind: "help"; topic?: string }
  | { kind: "list_profiles" }
  | { kind: "switch_profile"; name: string }
  /** List this workspace's stored chats, most recently touched first. */
  | { kind: "list_chats"; query?: string }
  /** Reopen one stored chat by transcript id; the conversation continues. */
  | { kind: "resume_chat"; id: string }
  /** Print the redacted support report for this session, then offer to save it. */
  | { kind: "diagnostics" }
  /** Toggle raw tool observations and per-generation timing/token details. */
  | { kind: "toggle_verbose" }
  | { kind: "show_status" }
  | { kind: "new_chat" }
  | { kind: "show_diff" }
  | { kind: "undo" }
  | { kind: "show_permissions" }
  | { kind: "set_permissions"; mode: SessionPermissionMode }
  /** Control SSH access for this session: allow, deny, or restore profile default. */
  | { kind: "ssh"; mode: "allow" | "deny" | "profile" }
  /** Summarize the conversation and go on from the summary (Claude Code's /compact). */
  | { kind: "compact"; focus?: string }
  /** Show the memory index, or search memory across sessions. */
  | { kind: "memory"; query?: string }
  /** Recording of this chat: show it, turn it on or off, save it once, or delete its file. */
  | { kind: "record"; action: "status" | "on" | "off" | "save" | "discard" }
  /**
   * Watch this session from another device: report it, start the copy (optionally
   * on a hub named here), stop it, read what a viewer left here, or say whether a
   * viewer may leave text at all. The token is never an argument.
   */
  | {
      kind: "remote";
      action: "status" | "on" | "off" | "inbox" | "input";
      hub?: string;
      tokenFile?: string;
      /** `/mirror inbox clear` throws the waiting text away instead of listing it. */
      clear?: boolean;
      /** `/mirror input on|off`: whether text from a viewer is picked up here. */
      accept?: boolean;
    }
  | { kind: "unknown"; command: string };

/**
 * `/help` in the terminal: every CLI command of the shared reference, under
 * the six groups, so this list and `/help <command>` cannot disagree.
 */
export const SESSION_HELP = [
  ...chatHelpByGroup(
    CHAT_COMMAND_REFERENCE.filter((entry) => entry.surfaces.includes("cli")).map((entry) => entry.name),
  ),
  "",
  "/help <command> explains one: arguments, effects, examples. Permission and",
  "SSH modes go back to the profile with /new, /resume <id> and /profile <name>.",
  "Everything else is a message. @path attaches a file.",
].join("\n");

/** Classify one line of input; only a leading "/" makes it a command. */
export function parseSessionInput(line: string): SessionCommand {
  const trimmed = line.trim();
  if (!trimmed.startsWith("/")) return { kind: "message", text: trimmed };
  const [head, ...rest] = trimmed.slice(1).split(/\s+/);
  const argument = rest.join(" ").trim();
  switch ((head ?? "").toLowerCase()) {
    case "exit":
    case "quit":
      return { kind: "exit" };
    case "help":
    case "?":
      return argument === "" ? { kind: "help" } : { kind: "help", topic: argument };
    case "profile":
    case "profiles":
      return argument === ""
        ? { kind: "list_profiles" }
        : { kind: "switch_profile", name: argument };
    case "resume":
    case "chats":
      return argument === ""
        ? { kind: "list_chats" }
        : { kind: "resume_chat", id: argument };
    case "history":
      return argument === ""
        ? { kind: "list_chats" }
        : { kind: "list_chats", query: argument };
    case "new":
      return { kind: "new_chat" };
    case "compact":
      return argument === "" ? { kind: "compact" } : { kind: "compact", focus: argument };
    case "memory":
      return argument === "" ? { kind: "memory" } : { kind: "memory", query: argument };
    case "record": {
      if (argument === "") return { kind: "record", action: "status" };
      const action = argument.toLowerCase();
      return action === "on" || action === "off" || action === "save" || action === "discard"
        ? { kind: "record", action }
        : { kind: "unknown", command: `/record ${argument}` };
    }
    case "mirror":
    case "remote": {
      // /mirror is the name; /remote, its first one, still works. The refusals
      // quote the word that was typed.
      const typed = `/${(head ?? "").toLowerCase()}`;
      if (argument === "") return { kind: "remote", action: "status" };
      const [word, ...rest] = argument.split(/\s+/);
      const mode = (word ?? "").toLowerCase();
      if (mode === "status" || mode === "off") {
        return rest.length === 0
          ? { kind: "remote", action: mode }
          : { kind: "unknown", command: `${typed} ${argument}` };
      }
      // The two halves of what a viewer can leave: read it, or refuse it. Neither
      // takes text as an argument — a message typed at this prompt is a message,
      // and this line is not where a viewer's words should arrive.
      if (mode === "inbox") {
        if (rest.length === 0) return { kind: "remote", action: "inbox" };
        return rest.length === 1 && (rest[0] ?? "").toLowerCase() === "clear"
          ? { kind: "remote", action: "inbox", clear: true }
          : { kind: "unknown", command: `${typed} ${argument}` };
      }
      if (mode === "input") {
        const answer = rest.length === 1 ? (rest[0] ?? "").toLowerCase() : "";
        if (answer === "on") return { kind: "remote", action: "input", accept: true };
        if (answer === "off") return { kind: "remote", action: "input", accept: false };
        return { kind: "unknown", command: `${typed} ${argument}` };
      }
      if (mode !== "on") return { kind: "unknown", command: `${typed} ${argument}` };
      // At most a hub and the path of its token: a third word is a typo, and a
      // token typed here would land in the shell history instead of a file.
      if (rest.length > 2) return { kind: "unknown", command: `${typed} ${argument}` };
      const [hub, tokenFile] = rest;
      return {
        kind: "remote",
        action: "on",
        ...(hub === undefined ? {} : { hub }),
        ...(tokenFile === undefined ? {} : { tokenFile }),
      };
    }
    case "status":
      return { kind: "show_status" };
    case "diff":
      return { kind: "show_diff" };
    case "undo":
      return { kind: "undo" };
    case "permissions":
    case "permission": {
      if (argument === "") return { kind: "show_permissions" };
      const mode = argument.toLowerCase();
      return mode === "profile" || mode === "ask" || mode === "allow" || mode === "deny"
        ? { kind: "set_permissions", mode }
        : { kind: "unknown", command: `/permissions ${argument}` };
    }
    case "diagnostics":
    case "diagnostic":
      return { kind: "diagnostics" };
    case "verbose":
      return { kind: "toggle_verbose" };
    case "ssh": {
      const mode = argument.toLowerCase();
      if (mode === "allow" || mode === "deny" || mode === "profile") {
        return { kind: "ssh", mode };
      }
      // "Block" is the word the web page and VS Code show for the same choice.
      if (mode === "block") return { kind: "ssh", mode: "deny" };
      return { kind: "unknown", command: `/ssh ${argument}` };
    }
    default:
      return { kind: "unknown", command: `/${head}` };
  }
}

export type ProfileTarget =
  | { ok: true; name: string }
  | { ok: false; reason: string };

/** Resolve an explicit `/profile <name>`, exact match only. */
export function resolveNamedTarget(
  profiles: readonly ProfileChoice[],
  name: string,
  active: string,
): ProfileTarget {
  const found = profiles.find((profile) => profile.name === name);
  if (!found) {
    return {
      ok: false,
      reason: `unknown profile "${name}" — available: ${profiles
        .map((profile) => profile.name)
        .join(", ")}`,
    };
  }
  if (name === active) return { ok: false, reason: `already on profile "${name}"` };
  return { ok: true, name };
}

/** One line per profile, with the active one marked. */
export function renderProfileList(
  profiles: readonly ProfileChoice[],
  active: string,
): string {
  return profiles
    .map((profile) => {
      const marker = profile.name === active ? "*" : " ";
      return `${marker} ${profile.name}`;
    })
    .join("\n");
}
