import { describe, expect, it } from "vitest";
import {
  CHAT_COMMAND_REFERENCE,
  COMMAND_GROUPS,
  chatCommandHelpText,
  chatCommandReference,
  chatCommands,
  chatHelpByGroup,
  chatHelpText,
  memoryCommandText,
  missingConfigText,
  parseChatCommand,
  profileListText,
  statusCommandText,
  unknownChatCommandText,
  type ChatCommandName,
} from "../src/chatCommands.js";

const ALL: ChatCommandName[] = ["help", "status", "memory", "new", "profile", "compact", "record", "diff", "mirror"];
const WEB: ChatCommandName[] = ["help", "status", "memory", "new", "profile", "compact", "record"];

describe("parseChatCommand", () => {
  it("reads the commands a host offers, with their arguments", () => {
    expect(parseChatCommand("/help", ALL)).toEqual({ kind: "help" });
    expect(parseChatCommand("  /STATUS  ", ALL)).toEqual({ kind: "status" });
    expect(parseChatCommand("/memory", ALL)).toEqual({ kind: "memory" });
    expect(parseChatCommand("/memory build commands", ALL)).toEqual({ kind: "memory", query: "build commands" });
    expect(parseChatCommand("/new", ALL)).toEqual({ kind: "new" });
    expect(parseChatCommand("/profile", ALL)).toEqual({ kind: "profile" });
    expect(parseChatCommand("/profile qwen3.8-flash", ALL)).toEqual({ kind: "profile", name: "qwen3.8-flash" });
    expect(parseChatCommand("/diff", ALL)).toEqual({ kind: "diff" });
  });

  it("leaves /record and /compact to their own parsers", () => {
    expect(parseChatCommand("/record on", ALL)).toBeUndefined();
    expect(parseChatCommand("/compact keep the plan", ALL)).toBeUndefined();
  });

  it("refuses an unknown command instead of sending it to the model", () => {
    expect(parseChatCommand("/undo", ALL)).toEqual({ kind: "unknown", name: "undo" });
    expect(parseChatCommand("/diff", WEB)).toEqual({ kind: "unknown", name: "diff" });
    expect(parseChatCommand("/etc", ALL)).toEqual({ kind: "unknown", name: "etc" });
  });

  it("treats paths and ordinary text as messages", () => {
    expect(parseChatCommand("/home/user/app.ts is broken", ALL)).toBeUndefined();
    expect(parseChatCommand("why does /status return 500?", ALL)).toBeUndefined();
    expect(parseChatCommand("hello", ALL)).toBeUndefined();
    expect(parseChatCommand("/", ALL)).toBeUndefined();
  });

  it("sends //text as the message /text", () => {
    expect(parseChatCommand("//etc/hosts has a typo", ALL)).toEqual({ kind: "message", text: "/etc/hosts has a typo" });
    expect(parseChatCommand("//help", ALL)).toEqual({ kind: "message", text: "/help" });
  });
});

describe("texts", () => {
  it("lists only the commands of the host, in catalogue order", () => {
    expect(chatCommands(WEB).map((command) => command.name)).toEqual(WEB);
    const help = chatHelpText(WEB);
    expect(help).toContain("/memory [text]");
    expect(help).not.toContain("/diff");
    expect(help).toContain("//");
    expect(unknownChatCommandText("undo", WEB)).toContain("/help, /status");
  });

  it("aligns status facts and drops empty ones", () => {
    expect(statusCommandText([["Profile", "local"], ["Model", undefined], ["Recording", "on"]])).toBe(
      "Profile    local\nRecording  on",
    );
  });

  it("marks the active profile", () => {
    expect(profileListText(["a", "b"], "b").split("\n").slice(0, 2)).toEqual(["  a", "* b"]);
  });

  it("explains a missing memory and searches an open one", async () => {
    expect(await memoryCommandText(undefined, 4000)).toContain("memory: { enabled: true }");
    expect(await memoryCommandText(undefined, 4000, undefined, "store locked")).toBe("store locked");
    const memory = {
      promptBlock: () => "## Memory\n- build-commands: how to build",
      search: async () => ({
        records: [
          {
            kind: "project",
            name: "build-commands",
            description: "how to build",
            updatedAt: "2026-11-19T10:00:00.000Z",
            workspace: undefined,
          },
        ],
      }),
    };
    expect(await memoryCommandText(memory as any, 4000)).toContain("build-commands");
    expect(await memoryCommandText(memory as any, 4000, "build")).toBe(
      "- [project, global] build-commands (2026-11-19): how to build",
    );
  });
});

describe("/help <command>", () => {
  it("reads the topic after /help", () => {
    expect(parseChatCommand("/help record", ALL)).toEqual({ kind: "help", topic: "record" });
    expect(parseChatCommand("/help  /profile ", ALL)).toEqual({ kind: "help", topic: "/profile" });
  });

  it("explains one command: forms, details, surfaces and examples", () => {
    const text = chatHelpText(ALL, "record");
    expect(text.split("\n")[0]).toBe("/record — show or change whether this chat is written to disk");
    for (const form of ["/record on", "/record off", "/record save", "/record discard"]) expect(text).toContain(form);
    expect(text).toContain("Available in: CLI, VS Code, VS Code remote mode, web and desktop.");
    expect(text).toContain("Examples: /record");
    expect(chatHelpText(ALL, "/record")).toBe(text);
  });

  it("explains a command this chat does not offer, and says so", () => {
    const text = chatHelpText(WEB, "diff");
    expect(text).toContain("Available in: CLI, VS Code.");
    expect(text).toContain("- web and desktop: Not available");
    expect(text).toContain("Not offered in this chat.");
    expect(chatHelpText(WEB, "permissions")).toContain("A deny written in the profile holds under every mode");
    expect(unknownChatCommandText("undo", WEB)).toContain("/help undo says where it works.");
    expect(unknownChatCommandText("etc", WEB)).not.toContain("/help etc");
  });

  it("resolves the CLI's aliases and refuses an unknown topic", () => {
    expect(chatCommandReference("?")?.name).toBe("help");
    expect(chatCommandReference("/quit")?.name).toBe("exit");
    expect(chatCommandHelpText("chats")).toContain("/resume — ");
    expect(chatHelpText(ALL, "nope")).toBe("No command /nope. /help lists the commands of this chat.");
  });

  it("states the permission rules of the session modes", () => {
    for (const name of ["permissions", "ssh"]) {
      expect(chatCommandHelpText(name)).toContain("/new, /resume <id> and /profile <name> go back to the profile");
    }
    for (const name of ["new", "resume"]) {
      expect(chatCommandHelpText(name)).toContain("Session permission and SSH modes go back to the profile");
    }
  });

  it("has complete help for every command, and the chat-box catalogue comes from it", () => {
    const names = new Set<string>();
    for (const entry of CHAT_COMMAND_REFERENCE) {
      expect(names.has(entry.name), entry.name).toBe(false);
      names.add(entry.name);
      for (const alias of entry.aliases ?? []) {
        expect(names.has(alias), alias).toBe(false);
        names.add(alias);
      }
      expect(entry.usage.startsWith(`/${entry.name}`), entry.name).toBe(true);
      expect(entry.summary.length, entry.name).toBeGreaterThan(10);
      expect(entry.forms.length, entry.name).toBeGreaterThan(0);
      for (const [form] of entry.forms) expect(form.startsWith(`/${entry.name}`), form).toBe(true);
      expect(entry.details.join(" ").length, entry.name).toBeGreaterThan(40);
      expect(entry.examples.length, entry.name).toBeGreaterThan(0);
      for (const example of entry.examples) expect(example.startsWith(`/${entry.name}`), example).toBe(true);
      expect(entry.surfaces.length, entry.name).toBeGreaterThan(0);
    }
    for (const command of chatCommands(ALL)) {
      const entry = chatCommandReference(command.name)!;
      expect(command).toEqual({ name: entry.name, usage: entry.usage, summary: entry.summary });
      expect(entry.surfaces).toContain("cli");
    }
  });
});

describe("missingConfigText", () => {
  it("names the file it looked for, the defaults in use and where to start", () => {
    const text = missingConfigText("/home/u/.localharness/config.yaml", "http://127.0.0.1:8080/v1");
    expect(text).toContain("/home/u/.localharness/config.yaml");
    expect(text).toContain("http://127.0.0.1:8080/v1");
    expect(text).toContain("Quick start");
  });
});

describe("grouped /help", () => {
  it("lists every command under one of the six groups, in group order, within 80 columns", () => {
    const names = CHAT_COMMAND_REFERENCE.map((entry) => entry.name);
    const lines = chatHelpByGroup(names);
    const headers = lines.filter((line) => line !== "" && !line.startsWith(" "));
    expect(headers).toEqual([...COMMAND_GROUPS]);
    for (const name of names) expect(lines.some((line) => line.startsWith(`  /${name}`)), name).toBe(true);
    for (const line of lines) expect(line.length, line).toBeLessThanOrEqual(80);
  });

  it("leaves out the groups a host has no command in, and says where the controls are", () => {
    const help = chatHelpText(WEB);
    expect(help).not.toContain("Collaboration");
    expect(help).toContain("Model and profile\n  /status");
    expect(help).toContain("/help <name> says where");
  });

  it("accepts an alias for its command", () => {
    expect(chatHelpByGroup(["quit"]).join("\n")).toContain("/exit");
  });
});

describe("/mirror", () => {
  it("is the name, /remote its alias, wherever /mirror is offered", () => {
    expect(parseChatCommand("/mirror", ALL)).toEqual({ kind: "mirror" });
    expect(parseChatCommand("/remote", ALL)).toEqual({ kind: "mirror" });
    expect(parseChatCommand("/mirror inbox", ALL)).toEqual({ kind: "mirror", argument: "inbox" });
    expect(parseChatCommand("/remote", WEB)).toEqual({ kind: "unknown", name: "remote" });
    expect(unknownChatCommandText("remote", WEB)).toContain("/help remote says where it works.");
    expect(chatCommandReference("remote")?.name).toBe("mirror");
    expect(chatCommandHelpText("mirror")).toContain("Also typed as /remote.");
  });
});
