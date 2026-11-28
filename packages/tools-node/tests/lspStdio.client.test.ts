/**
 * Client + bridge + router against a REAL scripted language server process:
 * real pipes, real Content-Length framing, real workspace files. Asserts
 * the normalization contract the VS Code bridge established — bounded
 * lists, workspace-relative paths, omittedExternal, providerState — so
 * createLspTools' validators accept either host unchanged.
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LspStdioBridge } from "../src/lsp/stdio/bridge.js";
import { LspStdioClient } from "../src/lsp/stdio/client.js";
import { LspRouterBridge } from "../src/lsp/stdio/router.js";
import { writeScriptedLspServer } from "./fixtures/scriptedLspServer.js";
import { LspStdioError } from "../src/lsp/stdio/types.js";

let workspace: string;
let client: LspStdioClient;
let bridge: LspStdioBridge;

const MAIN_TS = 'const g = 1;\nexport function greet(): string {\n  return "hi";\n}\n';

beforeAll(async () => {
  workspace = await mkdtemp(join(tmpdir(), "localharness-lsp-"));
  await mkdir(join(workspace, "lib"), { recursive: true });
  await writeFile(join(workspace, "main.ts"), MAIN_TS, "utf8");
  await writeFile(join(workspace, "lib", "target.ts"), MAIN_TS, "utf8");
  await writeFile(join(workspace, "slow.ts"), MAIN_TS, "utf8");
  const serverPath = await writeScriptedLspServer(workspace);
  client = await LspStdioClient.connect(
    "scripted",
    { command: process.execPath, args: [serverPath, workspace] },
    pathToFileURL(workspace).toString(),
    workspace,
  );
  bridge = new LspStdioBridge(workspace, client);
});

afterAll(async () => {
  await client.close();
  await rm(workspace, { recursive: true, force: true });
});

describe("LspStdioClient", () => {
  it("rejects an SSH executable before spawning a server", async () => {
    await expect(
      LspStdioClient.connect(
        "ssh",
        { command: "ssh", args: ["example.test"] },
        pathToFileURL(workspace).toString(),
        workspace,
      ),
    ).rejects.toMatchObject({ code: "LSP_SPAWN_FAILED" });
  });

  it("honors an explicit SSH opt-in at the launch boundary", async () => {
    await expect(
      LspStdioClient.connect(
        "ssh",
        { command: "ssh", args: ["example.test"] },
        pathToFileURL(workspace).toString(),
        workspace,
        { allowSsh: true, initTimeoutMs: 50 },
      ),
    ).rejects.not.toMatchObject({
      code: "LSP_SPAWN_FAILED",
      message: expect.stringContaining("disabled by LocalHarness policy"),
    });
  });

  it("negotiated capabilities during the handshake", () => {
    expect(client.hasCapability("definitionProvider")).toBe(true);
    expect(client.hasCapability("implementationProvider")).toBe(false);
    expect(client.hasCapability("diagnosticProvider")).toBe(false);
  });

  it("fails spawn loudly for a missing executable", async () => {
    await expect(
      LspStdioClient.connect(
        "ghost",
        { command: join(workspace, "missing.exe") },
        pathToFileURL(workspace).toString(),
        workspace,
      ),
    ).rejects.toBeInstanceOf(LspStdioError);
  });
});

describe("LspStdioBridge", () => {
  it("normalizes LocationLinks and counts external results", async () => {
    const result = await bridge.execute("get_definition", {
      file: "main.ts",
      line: 1,
      character: 2,
    });
    expect(result.success).toBe(true);
    if (!result.success) throw new Error("unreachable");
    expect(result.data.items).toEqual([
      {
        file: "lib/target.ts",
        range: {
          start: { line: 3, character: 9 },
          end: { line: 3, character: 15 },
        },
      },
    ]);
    expect(result.data.omittedExternal).toBe(1);
    expect(result.data.total).toBe(2);
    expect(result.data.providerState).toBe("available");
    expect(result.data.documentVersion).toBeGreaterThan(0);
  });

  it("returns references as plain Locations", async () => {
    const result = await bridge.execute("get_references", {
      file: "main.ts",
      line: 1,
      character: 2,
    });
    expect(result.success).toBe(true);
    if (!result.success) throw new Error("unreachable");
    expect(result.data.items.map((item) => item.file)).toEqual([
      "main.ts",
      "lib/target.ts",
    ]);
  });

  it("flattens markdown hover content", async () => {
    const result = await bridge.execute("get_hover", {
      file: "main.ts",
      line: 1,
      character: 2,
    });
    expect(result.success).toBe(true);
    if (!result.success) throw new Error("unreachable");
    expect(result.data.items[0]!.contents).toBe("**greet** — scripted docs");
  });

  it("flattens hierarchical document symbols with children", async () => {
    const result = await bridge.execute("get_symbols", { file: "main.ts" });
    expect(result.success).toBe(true);
    if (!result.success) throw new Error("unreachable");
    expect(
      result.data.items.map((item) => `${item.kind} ${item.name}`),
    ).toEqual(["Class Greeter", "Method greet"]);
    expect(result.data.items[1]!.detail).toBe("(name: string) => string");
  });

  it("maps workspace symbols with container detail", async () => {
    const result = await bridge.execute("get_workspace_symbols", {
      query: "Greet",
    });
    expect(result.success).toBe(true);
    if (!result.success) throw new Error("unreachable");
    expect(result.data.items[0]).toMatchObject({
      name: "Greeter",
      kind: "Class",
      detail: "greeter",
    });
  });

  it("reports a missing capability as an unknown provider, not an empty truth", async () => {
    const result = await bridge.execute("get_implementations", {
      file: "main.ts",
      line: 1,
      character: 2,
    });
    expect(result.success).toBe(true);
    if (!result.success) throw new Error("unreachable");
    expect(result.data.items).toEqual([]);
    expect(result.data.providerState).toBe("unknown");
  });

  it("collects push-model diagnostics published after didOpen", async () => {
    const result = await bridge.execute("get_diagnostics", { file: "main.ts" });
    expect(result.success).toBe(true);
    if (!result.success) throw new Error("unreachable");
    expect(result.data.providerState).toBe("available");
    expect(result.data.items[0]).toMatchObject({
      message: "scripted warning",
      severity: "warning",
      source: "scripted-lsp",
      code: "W001",
    });
  });

  it("times out typed on a server that answers too slowly", async () => {
    const impatient = new LspStdioBridge(workspace, client, { timeoutMs: 1_000 });
    const result = await impatient.execute("get_references", {
      file: "slow.ts",
      line: 1,
      character: 2,
    });
    expect(result.success).toBe(false);
    if (result.success) throw new Error("unreachable");
    expect(result.error.code).toBe("LSP_TIMEOUT");
  });

  it("cancels a pending request promptly when the host aborts", async () => {
    const controller = new AbortController();
    const startedAt = Date.now();
    const pending = bridge.execute(
      "get_references",
      { file: "slow.ts", line: 1, character: 2 },
      controller.signal,
    );
    setTimeout(() => controller.abort(), 100);
    const result = await pending;
    expect(result.success).toBe(false);
    if (result.success) throw new Error("unreachable");
    expect(result.error.code).toBe("LSP_CANCELLED");
    // The abort must settle the call, not the 5s scripted delay or the 8s
    // request deadline.
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });

  it("surfaces a JSON-RPC error response as LSP_RPC_ERROR", async () => {
    const result = await bridge.execute("get_workspace_symbols", {
      query: "explode",
    });
    expect(result.success).toBe(false);
    if (result.success) throw new Error("unreachable");
    expect(result.error.code).toBe("LSP_RPC_ERROR");
  });

  it("rejects positions outside the real document", async () => {
    const result = await bridge.execute("get_definition", {
      file: "main.ts",
      line: 999,
      character: 0,
    });
    expect(result.success).toBe(false);
    if (result.success) throw new Error("unreachable");
    expect(result.error.message).toContain("outside document");
  });
});

describe("LspRouterBridge", () => {
  it("routes by extension and fails typed for unclaimed ones", async () => {
    const router = new LspRouterBridge([
      { name: "scripted", extensions: [".ts"], bridge },
    ]);
    const routed = await router.execute("get_hover", {
      file: "main.ts",
      line: 1,
      character: 2,
    });
    expect(routed.success).toBe(true);

    const unclaimed = await router.execute("get_hover", {
      file: "README.md",
      line: 0,
      character: 0,
    });
    expect(unclaimed.success).toBe(false);
    if (unclaimed.success) throw new Error("unreachable");
    expect(unclaimed.error.code).toBe("LSP_NO_SERVER");
    expect(unclaimed.error.message).toContain(".md");
  });

  it("fans workspace-symbol queries out and merges bounded", async () => {
    const router = new LspRouterBridge([
      { name: "scripted", extensions: [".ts"], bridge },
    ]);
    const result = await router.execute("get_workspace_symbols", {
      query: "Greet",
    });
    expect(result.success).toBe(true);
    if (!result.success) throw new Error("unreachable");
    expect(result.data.items[0]!.name).toBe("Greeter");
    expect(result.data.providerState).toBe("available");
  });
});
