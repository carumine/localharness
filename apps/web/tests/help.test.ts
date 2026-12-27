/**
 * `localharness-web --help` and the chat commands of the web host say what
 * the host does, and only that. The lists come from the sources, so an option
 * or a chat command added without help fails here.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CHAT_COMMAND_REFERENCE } from "@localharness/host";
import { WEB_USAGE } from "../src/options.js";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const read = (path: string) => readFileSync(join(repo, path), "utf8");
const flagsIn = (text: string) => new Set([...text.matchAll(/(?<![\w-])--[a-z][a-z-]*/g)].map((m) => m[0]));
const optionsSource = read("apps/web/src/options.ts");
const parserSource =
  optionsSource.slice(0, optionsSource.indexOf("export const WEB_USAGE")) +
  optionsSource.slice(optionsSource.indexOf("export function isLoopbackAddress"));

describe("localharness-web --help", () => {
  it("documents every option the parser accepts, and no other", () => {
    const parsed = flagsIn(parserSource);
    // The retired compatibility prefilter contains the wildcard --mirror-.
    // It is not a public option; full active flag names are still checked.
    const activeParsed = new Set([...parsed].filter((flag) => flag !== "--mirror-"));
    // The examples also show other programs' flags (`tailscale serve --bg`).
    const ours = WEB_USAGE.split("\n").filter((line) => !/^\s*(tailscale|umask|openssl)\b/.test(line)).join("\n");
    const documented = flagsIn(ours);
    expect(parsed.size).toBeGreaterThan(8);
    for (const flag of activeParsed) expect(documented.has(flag), `${flag} has no help`).toBe(true);
    for (const flag of documented) expect(activeParsed.has(flag), `${flag} is documented but not parsed`).toBe(true);
  });

  it("shows a complete Tailscale start with placeholders only", () => {
    expect(WEB_USAGE).toContain("--auth-token-file ~/.localharness/web-token");
    expect(WEB_USAGE).toContain("tailscale serve --bg 4317");
    expect(WEB_USAGE).toContain("--resume-last");
    expect(WEB_USAGE).not.toMatch(/\b100\.\d+\.\d+\.\d+\b/);
  });

  it("keeps every line within 80 columns", () => {
    for (const line of WEB_USAGE.split("\n")) expect(line.length, line).toBeLessThanOrEqual(80);
  });

  it("is in the README, option by option", () => {
    const readme = read("README.md");
    for (const flag of flagsIn(WEB_USAGE)) expect(readme, flag).toContain(flag);
  });
});

describe("web chat commands", () => {
  it("are the commands the help reference gives to the web and the remote editor", () => {
    const session = read("apps/web/src/host/session.ts");
    const list = /const WEB_CHAT_COMMANDS: readonly ChatCommandName\[\] = \[([^\]]+)\]/.exec(session)![1]!;
    const offered = list.match(/[a-z]+/g)!;
    const documented = CHAT_COMMAND_REFERENCE.filter((entry) => entry.surfaces.includes("web")).map((entry) => entry.name);
    expect([...offered].sort()).toEqual([...documented].sort());
  });
});
