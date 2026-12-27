/** Client, diagnostics bridge and router against a real scripted server. */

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
let serverPath: string;
const clients = new Set<LspStdioClient>();

async function connect(mode = "normal"): Promise<{
  client: LspStdioClient;
  bridge: LspStdioBridge;
}> {
  const client = await LspStdioClient.connect(
    "scripted",
    { command: process.execPath, args: [serverPath, workspace, mode] },
    pathToFileURL(workspace).toString(),
    workspace,
  );
  clients.add(client);
  return { client, bridge: new LspStdioBridge(workspace, client) };
}

beforeAll(async () => {
  workspace = await mkdtemp(join(tmpdir(), "localharness-lsp-"));
  await mkdir(join(workspace, "lib"), { recursive: true });
  await writeFile(join(workspace, "main.ts"), "const g = 1;\n", "utf8");
  await writeFile(join(workspace, "slow.ts"), "const slow = 1;\n", "utf8");
  await writeFile(join(workspace, "README.md"), "# fixture\n", "utf8");
  serverPath = await writeScriptedLspServer(workspace);
  await connect();
});

afterAll(async () => {
  await Promise.all([...clients].map((client) => client.close()));
  clients.clear();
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

describe("LspStdioBridge diagnostics", () => {
  it("reads pull diagnostics and anchors them to the document version", async () => {
    const { bridge } = await connect();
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
    expect(result.data.documentVersion).toBeGreaterThan(0);
  });

  it("reopens a changed file and returns a new document version", async () => {
    const { bridge } = await connect();
    const first = await bridge.execute("get_diagnostics", { file: "main.ts" });
    expect(first.success).toBe(true);
    await writeFile(join(workspace, "main.ts"), "const changed = 2;\n", "utf8");
    const second = await bridge.execute("get_diagnostics", { file: "main.ts" });
    expect(second.success).toBe(true);
    if (!first.success || !second.success) throw new Error("unreachable");
    expect(second.data.documentVersion).toBeGreaterThan(first.data.documentVersion!);
  });

  it("uses published diagnostics when the server has no pull capability", async () => {
    const { bridge } = await connect("push");
    const result = await bridge.execute("get_diagnostics", { file: "main.ts" });
    expect(result.success).toBe(true);
    if (!result.success) throw new Error("unreachable");
    expect(result.data.providerState).toBe("available");
    expect(result.data.items).toHaveLength(1);
  });

  it("reports unknown when a push server never publishes", async () => {
    const { bridge } = await connect("silent");
    const result = await bridge.execute("get_diagnostics", { file: "main.ts" });
    expect(result.success).toBe(true);
    if (!result.success) throw new Error("unreachable");
    expect(result.data.providerState).toBe("unknown");
    expect(result.data.items).toEqual([]);
  });

  it("times out typed on a server that answers too slowly", async () => {
    const { client } = await connect();
    const impatient = new LspStdioBridge(workspace, client, { timeoutMs: 100 });
    const result = await impatient.execute("get_diagnostics", { file: "slow.ts" });
    expect(result.success).toBe(false);
    if (result.success) throw new Error("unreachable");
    expect(result.error.code).toBe("LSP_TIMEOUT");
  });

  it("cancels a pending diagnostics request promptly", async () => {
    const { bridge } = await connect();
    const controller = new AbortController();
    const pending = bridge.execute(
      "get_diagnostics",
      { file: "slow.ts" },
      controller.signal,
    );
    setTimeout(() => controller.abort(), 50);
    const result = await pending;
    expect(result.success).toBe(false);
    if (result.success) throw new Error("unreachable");
    expect(result.error.code).toBe("LSP_CANCELLED");
  });

  it("rejects a path escaping the workspace", async () => {
    const { bridge } = await connect();
    const result = await bridge.execute("get_diagnostics", { file: "../outside.ts" });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.message).toContain("escapes the workspace root");
    }
  });
});

describe("LspRouterBridge", () => {
  it("routes diagnostics by extension and fails typed for unclaimed files", async () => {
    const { bridge } = await connect();
    const router = new LspRouterBridge([
      { name: "scripted", extensions: [".ts"], bridge },
    ]);
    const routed = await router.execute("get_diagnostics", { file: "main.ts" });
    expect(routed.success).toBe(true);
    const unclaimed = await router.execute("get_diagnostics", { file: "README.md" });
    expect(unclaimed.success).toBe(false);
    if (!unclaimed.success) {
      expect(unclaimed.error.code).toBe("LSP_NO_SERVER");
      expect(unclaimed.error.message).toContain(".md");
    }
  });
});
