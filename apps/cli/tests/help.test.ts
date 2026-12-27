/**
 * The help says what the CLI does, and only that.
 *
 * Each list here is read from the parser's source rather than repeated by
 * hand: a flag, a subcommand, a chat command or an environment variable added
 * without help fails, and so does help for one that does not exist.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CHAT_COMMAND_REFERENCE, chatCommandHelpText } from "@localharness/host";
import { parseSessionInput, SESSION_HELP } from "../src/chat/commands.js";
import {
  CLI_USAGE,
  CliUsageError,
  cliUsage,
  MEMORY_USAGE,
  parseCliOptions,
  RUN_USAGE,
  STORAGE_USAGE,
  TRANSCRIPT_USAGE,
} from "../src/options.js";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const read = (path: string) => readFileSync(join(repo, path), "utf8");
const optionsSource = read("apps/cli/src/options.ts");
/** The parser's code, without the help texts it carries. */
const parserSource =
  optionsSource.slice(0, optionsSource.indexOf("export const CLI_USAGE")) +
  optionsSource.slice(optionsSource.indexOf("export function cliUsage"));
const ALL_HELP = [CLI_USAGE, RUN_USAGE, TRANSCRIPT_USAGE, STORAGE_USAGE, MEMORY_USAGE];
const flagsIn = (text: string) => new Set([...text.matchAll(/(?<![\w-])--[a-z][a-z-]*/g)].map((m) => m[0]));

/**
 * Retired sender flags stay out of the help. They remain accepted only for
 * compatibility and are reported by one startup notice.
 */
const RETIRED_PARSED_FLAGS = new Set<string>([
  "--mirror-to",
  "--mirror-token-file",
  "--mirror-host",
  "--mirror-redact",
  "--no-mirror",
]);

describe("CLI help", () => {
  it("documents every flag the parser accepts, and no other", () => {
    const parsed = flagsIn(parserSource);
    const documented = new Set(ALL_HELP.flatMap((text) => [...flagsIn(text)]));
    for (const flag of parsed) {
      if (RETIRED_PARSED_FLAGS.has(flag)) expect(documented.has(flag), flag).toBe(false);
      else expect(documented.has(flag), `${flag} has no help`).toBe(true);
    }
    for (const flag of documented) expect(parsed.has(flag), `${flag} is documented but not parsed`).toBe(true);
  });

  it("documents each subcommand in its command's help", () => {
    const storage = /STORAGE_SUBCOMMANDS = \[([^\]]+)\]/.exec(parserSource)![1]!.match(/[a-z-]+/g)!;
    expect(storage.length).toBe(7);
    for (const sub of storage) expect(STORAGE_USAGE, sub).toMatch(new RegExp(`\\n  ${sub} `));
    for (const sub of ["import", "list"]) expect(MEMORY_USAGE, sub).toMatch(new RegExp(`\\n  ${sub} `));
    for (const sub of ["validate", "replay", "export"]) expect(TRANSCRIPT_USAGE, sub).toMatch(new RegExp(`\\n  ${sub} `));
  });

  it("prints a command's help for <command> --help, anywhere after it", () => {
    expect(parseCliOptions(["storage", "--help"])).toEqual({ help: true, helpTopic: "storage" });
    expect(parseCliOptions(["storage", "migrate", "-h"])).toEqual({ help: true, helpTopic: "storage" });
    expect(parseCliOptions(["memory", "import", "--help"])).toEqual({ help: true, helpTopic: "memory" });
    expect(parseCliOptions(["transcript", "-h"])).toEqual({ help: true, helpTopic: "transcript" });
    expect(parseCliOptions(["run", "--help"])).toEqual({ help: true, helpTopic: "run" });
    expect(parseCliOptions(["--help"])).toEqual({ help: true });
    expect(cliUsage("memory")).toBe(MEMORY_USAGE);
    expect(cliUsage()).toBe(CLI_USAGE);
  });

  it("documents mention expansion in a run input prompt", () => {
    expect(RUN_USAGE).toContain("@path attaches files and images");
  });

  it("follows a wrong invocation of a command with that command's help", () => {
    const topicOf = (args: string[]) => {
      try {
        parseCliOptions(args);
      } catch (error) {
        expect(error).toBeInstanceOf(CliUsageError);
        return (error as CliUsageError).topic;
      }
      throw new Error(`${args.join(" ")} parsed`);
    };
    expect(topicOf(["storage", "bogus"])).toBe("storage");
    expect(topicOf(["memory", "import"])).toBe("memory");
    expect(topicOf(["transcript", "replay"])).toBe("transcript");
    expect(topicOf(["run", "--input", "a.txt"])).toBe("run");
    expect(topicOf(["--bogus"])).toBeUndefined();
  });

  it("keeps every line within 80 columns", () => {
    for (const text of ALL_HELP) {
      for (const line of text.split("\n")) expect(line.length, line).toBeLessThanOrEqual(80);
    }
  });

  it("lists exactly the LOCALHARNESS_ variables the code reads", () => {
    const read = new Set<string>();
    const scan = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) scan(path);
        else if (path.endsWith(".ts")) {
          const text = readFileSync(path, "utf8");
          for (const m of text.matchAll(/env(?:\?\.|\.|\["|\?\.\[")(LOCALHARNESS_[A-Z_]+)/g)) read.add(m[1]!);
          for (const m of text.matchAll(/_ENV = "(LOCALHARNESS_[A-Z_]+)"/g)) read.add(m[1]!);
        }
      }
    };
    for (const dir of ["apps/cli/src", "packages/core/src", "packages/host/src", "packages/tools-node/src"]) scan(join(repo, dir));
    const environment = CLI_USAGE.slice(CLI_USAGE.indexOf("\nEnvironment\n"), CLI_USAGE.indexOf("\nEvery tool process"));
    const documented = new Set(environment.match(/LOCALHARNESS_[A-Z_]+/g));
    expect([...documented].sort()).toEqual([...read].sort());
  });
});

describe("CLI chat commands", () => {
  const cliCommands = CHAT_COMMAND_REFERENCE.filter((entry) => entry.surfaces.includes("cli"));

  it("has full help for every word the CLI parser takes", () => {
    const commandsSource = read("apps/cli/src/chat/commands.ts");
    const parser = commandsSource.slice(commandsSource.indexOf("export function parseSessionInput"));
    const words = [...parser.slice(0, parser.indexOf("default:")).matchAll(/case "([^"]+)":/g)].map((m) => m[1]!);
    expect(words.length).toBeGreaterThan(15);
    for (const word of words) {
      const entry = cliCommands.find((e) => e.name === word || e.aliases?.includes(word));
      expect(entry, `/${word} has no help`).toBeDefined();
    }
    for (const entry of cliCommands) {
      expect(words, entry.name).toContain(entry.name);
      for (const alias of entry.aliases ?? []) expect(words, alias).toContain(alias);
    }
  });

  it("parses every example of the help, lists each command and refuses the others", () => {
    for (const entry of cliCommands) {
      expect(SESSION_HELP, entry.name).toContain(`/${entry.name}`);
      for (const example of entry.examples) expect(parseSessionInput(example).kind, example).not.toBe("unknown");
      for (const [form] of entry.forms) {
        if (!form.includes("<")) expect(parseSessionInput(form).kind, form).not.toBe("unknown");
      }
    }
    for (const entry of CHAT_COMMAND_REFERENCE.filter((e) => !e.surfaces.includes("cli"))) {
      expect(parseSessionInput(`/${entry.name}`).kind, entry.name).toBe("unknown");
    }
  });

  it("groups /help like the reference, within 80 columns", () => {
    expect(SESSION_HELP.startsWith("Chat\n")).toBe(true);
    for (const line of SESSION_HELP.split("\n")) expect(line.length, line).toBeLessThanOrEqual(80);
  });

  it("reads /help <command>", () => {
    expect(parseSessionInput("/help")).toEqual({ kind: "help" });
    expect(parseSessionInput("/help permissions")).toEqual({ kind: "help", topic: "permissions" });
    expect(parseSessionInput("/? ssh")).toEqual({ kind: "help", topic: "ssh" });
    expect(chatCommandHelpText("undo")).toContain("Refused when file writes are denied");
  });
});

describe("README", () => {
  const readme = read("README.md");

  it("lists every chat command and every CLI flag", () => {
    for (const entry of CHAT_COMMAND_REFERENCE) expect(readme, entry.name).toContain(`\`/${entry.name}`);
    for (const flag of new Set(ALL_HELP.flatMap((text) => [...flagsIn(text)]))) expect(readme, flag).toContain(flag);
    // The web receiver still uses some of these flag names; check only the
    // CLI command-reference section, not the web option table.
    const cliReadme = readme.slice(
      readme.indexOf("## Command reference"),
      readme.indexOf("### localharness-web"),
    );
    const readmeFlags = flagsIn(cliReadme);
    for (const flag of RETIRED_PARSED_FLAGS) expect(readmeFlags.has(flag), flag).toBe(false);
  });

  it("documents the environment variables of the help", () => {
    for (const name of new Set(CLI_USAGE.match(/LOCALHARNESS_[A-Z_]+/g))) expect(readme, name).toContain(`\`${name}`);
  });
});
