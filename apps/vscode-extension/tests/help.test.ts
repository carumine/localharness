/**
 * The editor's help surfaces: the chat commands of local and remote mode
 * match the help reference, and every command and setting the extension
 * contributes is registered, titled and described.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CHAT_COMMAND_REFERENCE } from "@localharness/host";
import { REMOTE_CHAT_COMMANDS } from "../src/remote/remoteChat.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = (path: string) => readFileSync(join(root, path), "utf8");
const documented = (surface: "vscode" | "remote") =>
  CHAT_COMMAND_REFERENCE.filter((entry) => entry.surfaces.includes(surface)).map((entry) => entry.name).sort();

describe("chat commands", () => {
  it("local mode offers the commands the reference gives to VS Code", () => {
    const list = /const VSCODE_CHAT_COMMANDS: readonly ChatCommandName\[\] = \[([^\]]+)\]/.exec(read("src/chat/session.ts"))![1]!;
    expect(list.match(/[a-z]+/g)!.sort()).toEqual(documented("vscode"));
  });

  it("remote mode offers the commands the reference gives to it", () => {
    expect([...REMOTE_CHAT_COMMANDS].sort()).toEqual(documented("remote"));
  });
});

describe("package.json", () => {
  const manifest = JSON.parse(read("package.json")) as {
    contributes: {
      commands: Array<{ command: string; title: string }>;
      configuration: { properties: Record<string, { markdownDescription?: string; description?: string }> };
    };
  };
  const extension = read("src/extension.ts");
  const readme = read("README.md");

  it("contributes exactly the commands the extension registers, each titled and in the README", () => {
    const registered = [...extension.matchAll(/registerCommand\(\s*"(localharness\.[A-Za-z]+)"/g)].map((m) => m[1]!);
    const contributed = manifest.contributes.commands.map((command) => command.command);
    expect([...contributed].sort()).toEqual([...new Set(registered)].sort());
    for (const command of manifest.contributes.commands) {
      expect(command.title, command.command).toMatch(/^LocalHarness: [A-Z]/);
      expect(readme, command.title).toContain(`**${command.title}**`);
    }
  });

  it("describes every setting in full and names it in the README", () => {
    for (const [key, setting] of Object.entries(manifest.contributes.configuration.properties)) {
      const text = setting.markdownDescription ?? setting.description ?? "";
      expect(text.length, key).toBeGreaterThan(200);
      expect(text, key).toMatch(/default/i);
      expect(readme, key).toContain(`\`${key}\``);
    }
  });
});
