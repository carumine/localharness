/**
 * `localharness --lsp-doctor` against a fake language server: the report, the
 * exit code, and that no session starts.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/app.js";
import { runLspDoctor } from "../src/lspDoctor.js";

/** A minimal LSP server: answers initialize and shutdown, exits on exit. */
const FAKE_LSP = String.raw`"use strict";
let buffer = Buffer.alloc(0);
function send(message) {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  process.stdout.write("Content-Length: " + body.length + "\r\n\r\n");
  process.stdout.write(body);
}
process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const end = buffer.indexOf("\r\n\r\n");
    if (end === -1) return;
    const length = Number(/content-length:\s*(\d+)/i.exec(buffer.subarray(0, end).toString("ascii"))[1]);
    if (buffer.length < end + 4 + length) return;
    const message = JSON.parse(buffer.subarray(end + 4, end + 4 + length).toString("utf8"));
    buffer = buffer.subarray(end + 4 + length);
    if (message.method === "initialize") {
      send({ jsonrpc: "2.0", id: message.id, result: {
        capabilities: { definitionProvider: true, hoverProvider: true, renameProvider: { prepareProvider: true } },
        serverInfo: { name: "fake-lsp", version: "0.1" } } });
    } else if (message.method === "shutdown") {
      send({ jsonrpc: "2.0", id: message.id, result: null });
    } else if (message.method === "exit") {
      process.exit(0);
    }
  }
});
`;

let root: string;
let fakeServer: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "lh-cli-lsp-doctor-"));
  fakeServer = join(root, "fake-lsp.cjs");
  await writeFile(fakeServer, FAKE_LSP, "utf8");
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

function sink(): { stdout: { write(text: string): boolean }; text(): string } {
  const chunks: string[] = [];
  return { stdout: { write: (text: string) => chunks.push(text) > 0 }, text: () => chunks.join("") };
}

describe("runLspDoctor", () => {
  it("prints server, command, found, started, capabilities and exits 0 when all start", async () => {
    const out = sink();
    const code = await runLspDoctor(
      {
        profile: "local",
        lsp: { servers: { fake: { command: process.execPath, args: [fakeServer], extensions: [".ts", ".tsx"] } } },
        workspaceRoot: root,
        allowSsh: false,
      },
      { stdout: out.stdout },
    );
    expect(code).toBe(0);
    const text = out.text();
    expect(text).toContain('LSP doctor: 1 server of profile "local"');
    expect(text).toContain(`fake  ${process.execPath} ${fakeServer}`);
    expect(text).toContain(`found:        yes (${process.execPath})`);
    expect(text).toMatch(/started: {6}yes, initialize in \d+ ms \(fake-lsp 0\.1\)/u);
    expect(text).toContain("shutdown:     yes");
    expect(text).toContain("capabilities: definition, hover, rename");
    expect(text).toContain("extensions:   .ts .tsx");
    expect(text).toContain("1 of 1 started.");
  });

  it("exits 1 when a server is missing, with the reason", async () => {
    const out = sink();
    const code = await runLspDoctor(
      {
        profile: "local",
        lsp: {
          servers: {
            fake: { command: process.execPath, args: [fakeServer], extensions: [".ts"] },
            gone: { command: "localharness-no-such-lsp", args: [], extensions: [".java"] },
          },
        },
        workspaceRoot: root,
        allowSsh: false,
      },
      { stdout: out.stdout },
    );
    expect(code).toBe(1);
    expect(out.text()).toContain("found:        no");
    expect(out.text()).toContain("error:        localharness-no-such-lsp not found on PATH");
    expect(out.text()).toContain("1 of 2 started.");
  });

  it("says when the profile has no server, and exits 0", async () => {
    const out = sink();
    expect(await runLspDoctor({ profile: "plain", lsp: undefined, workspaceRoot: root, allowSsh: false }, { stdout: out.stdout })).toBe(0);
    expect(out.text()).toContain('profile "plain" configures no language server');
  });
});

describe("localharness --lsp-doctor", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it("runs the doctor on the profile and exits without a session", async () => {
    const home = join(root, "home");
    const config = join(root, "config.yaml");
    await writeFile(
      config,
      [
        "defaultProfile: local",
        "profiles:",
        "  local:",
        "    model:",
        "      apiBase: http://127.0.0.1:9/v1",
        "    lsp:",
        "      servers:",
        "        fake:",
        `          command: ${JSON.stringify(process.execPath)}`,
        `          args: [${JSON.stringify(fakeServer)}]`,
        "          extensions: [.ts]",
        "",
      ].join("\n"),
      "utf8",
    );
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.LOCALHARNESS_CONFIG = config;
    process.env.LOCALHARNESS_WORKSPACE = root;
    delete process.env.LOCALHARNESS_PROFILE;
    const written: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    await runCli(["--lsp-doctor"]);
    expect(process.exitCode).toBe(0);
    const text = written.join("");
    expect(text).toContain('LSP doctor: 1 server of profile "local"');
    expect(text).toContain("1 of 1 started.");
    // No session: nothing of the chat prompt was printed.
    expect(text).not.toMatch(/›/u);
  });
});
