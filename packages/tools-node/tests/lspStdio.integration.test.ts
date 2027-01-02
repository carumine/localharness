/** Integration: connectLspServers starts on demand, routes and reads diagnostics. */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { writeScriptedLspServer } from "./fixtures/scriptedLspServer.js";
import { connectLspServers, type LspRuntime } from "../src/lsp/servers.js";

let workspace: string;
let runtime: LspRuntime;

beforeAll(async () => {
  workspace = await mkdtemp(join(tmpdir(), "localharness-lsp-e2e-"));
  await mkdir(join(workspace, "lib"), { recursive: true });
  await writeFile(join(workspace, "main.ts"), "const g = 1;\n", "utf8");
  const serverPath = await writeScriptedLspServer(workspace);
  runtime = await connectLspServers(
    {
      servers: {
        scripted: {
          command: process.execPath,
          args: [serverPath, workspace],
          extensions: [".ts"],
        },
      },
    },
    workspace,
  );
});

afterAll(async () => {
  await runtime.close();
  await rm(workspace, { recursive: true, force: true });
});

describe("stdio LSP diagnostics", () => {
  it("connected the scripted server", () => {
    expect(runtime.failures).toEqual([]);
    expect(runtime.bridge).toBeDefined();
    expect(runtime.summaries[0]).toContain("scripted: on demand (.ts)");
  });

  it("returns the server's diagnostics through the shared bridge", async () => {
    const result = await runtime.bridge!.execute("get_diagnostics", { file: "main.ts" });
    expect(result.success).toBe(true);
    if (!result.success) throw new Error("unreachable");
    expect(result.data.items[0]).toMatchObject({ message: "scripted warning" });
    expect(result.data.providerState).toBe("available");
    expect(result.data.documentVersion).toBeGreaterThan(0);
  });

  it("degrades a dead server into a failure line, not a broken runtime", async () => {
    const broken = await connectLspServers(
      {
        servers: {
          ghost: {
            command: join(workspace, "missing-server.exe"),
            args: [],
            extensions: [".py"],
          },
        },
      },
      workspace,
    );
    expect(broken.bridge).toBeUndefined();
    expect(broken.failures).toHaveLength(1);
    expect(broken.summaries[0]).toContain("FAILED");
    await broken.close();
  });
});
