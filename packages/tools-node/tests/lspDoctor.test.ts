/**
 * `localharness --lsp-doctor` underneath: find, start, retire each server of
 * a profile, against the scripted LSP server and two broken ones.
 */

import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { LspConfig } from "@localharness/core";
import { findExecutable, mainLspCapabilities, probeLspServers } from "../src/lsp/doctor.js";
import { writeScriptedLspServer } from "./fixtures/scriptedLspServer.js";

let workspace: string;
let serverPath: string;
let silentPath: string;

beforeAll(async () => {
  workspace = await mkdtemp(join(tmpdir(), "localharness-lsp-doctor-"));
  serverPath = await writeScriptedLspServer(workspace);
  // Reads stdin and never answers: initialize must time out.
  silentPath = join(workspace, "silent-lsp.cjs");
  await writeFile(silentPath, 'process.stdin.on("data", () => {}); setInterval(() => {}, 1000);\n', "utf8");
});

afterAll(async () => {
  await rm(workspace, { recursive: true, force: true });
});

describe("probeLspServers", () => {
  it("reports a working server: found, started, capabilities, shutdown", async () => {
    const lsp: LspConfig = {
      servers: { scripted: { command: process.execPath, args: [serverPath, workspace, "push"], extensions: [".ts"] } },
    };
    const [result] = await probeLspServers(lsp, workspace, { timeoutMs: 10_000 });
    expect(result).toMatchObject({
      server: "scripted",
      found: true,
      executable: process.execPath,
      started: true,
      shutdown: true,
      serverInfo: "scripted-lsp 1.0.0",
      extensions: [".ts"],
    });
    expect(result!.capabilities).toEqual(["definition", "references", "hover", "documentSymbol", "workspaceSymbol"]);
    expect(result!.error).toBeUndefined();
    expect(result!.initializeMs).toBeGreaterThanOrEqual(0);
  });

  it("reports a missing executable without starting anything, and a server that never initializes", async () => {
    const lsp: LspConfig = {
      servers: {
        missing: { command: "localharness-no-such-language-server", args: ["--stdio"], extensions: [".x"] },
        silent: { command: process.execPath, args: [silentPath], extensions: [".y"] },
      },
    };
    const [missing, silent] = await probeLspServers(lsp, workspace, { timeoutMs: 500 });
    expect(missing).toMatchObject({ server: "missing", found: false, started: false, shutdown: false });
    expect(missing!.error).toMatch(/not found on PATH/u);
    expect(missing!.command).toBe("localharness-no-such-language-server --stdio");
    expect(silent).toMatchObject({ server: "silent", found: true, started: false });
    expect(silent!.error).toMatch(/LSP_TIMEOUT|initialize/u);
  });

  it("keeps SSH blocked unless the profile allows it", async () => {
    // A stand-in `ssh` on a PATH of its own: found, and refused before it runs.
    const bin = await mkdtemp(join(tmpdir(), "localharness-lsp-doctor-bin-"));
    await writeFile(join(bin, process.platform === "win32" ? "ssh.EXE" : "ssh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const lsp: LspConfig = { servers: { remote: { command: "ssh", args: ["host.example", "pylsp"], extensions: [".py"] } } };
    const [result] = await probeLspServers(lsp, workspace, { timeoutMs: 500, env: { PATH: bin, PATHEXT: ".EXE" } });
    expect(result).toMatchObject({ found: true, started: false });
    expect(result!.error).toMatch(/SSH, SCP and SFTP execution is disabled/u);
    await rm(bin, { recursive: true, force: true });
  });

  it("returns nothing for a profile without lsp", async () => {
    expect(await probeLspServers(undefined, workspace)).toEqual([]);
  });
});

describe("findExecutable", () => {
  it("looks a name up on PATH and a path against the workspace", async () => {
    expect(findExecutable(basename(process.execPath), workspace, { PATH: dirname(process.execPath) })).toBe(process.execPath);
    expect(findExecutable("localharness-no-such-binary", workspace, { PATH: dirname(process.execPath) })).toBeUndefined();
    const script = join(workspace, "bin-tool");
    await writeFile(script, "#!/bin/sh\n", "utf8");
    await chmod(script, 0o644);
    if (process.platform !== "win32") expect(findExecutable("./bin-tool", workspace, {})).toBeUndefined();
    await chmod(script, 0o755);
    expect(findExecutable("./bin-tool", workspace, {})).toBe(script);
  });

  it("tries PATHEXT on Windows", async () => {
    const cmd = join(workspace, "tool.CMD");
    await writeFile(cmd, "@echo off\n", "utf8");
    expect(findExecutable("tool", workspace, { PATH: workspace, PATHEXT: ".EXE;.CMD" }, "win32")).toBe(cmd);
  });
});

describe("mainLspCapabilities", () => {
  it("names the main capabilities declared as true or with options", () => {
    expect(
      mainLspCapabilities({ definitionProvider: true, hoverProvider: false, renameProvider: { prepareProvider: true }, diagnosticProvider: {} }),
    ).toEqual(["definition", "rename", "diagnostics"]);
  });
});
