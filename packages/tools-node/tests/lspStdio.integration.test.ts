/**
 * Integration: connectLspServers (spawn + handshake + router) feeding the
 * UNCHANGED createLspTools adapters, against a real scripted language
 * server process. This is the seam that gives the CLI the same verified
 * LSP tool surface the extension gets from VS Code providers — including
 * lspTools' strict result validators accepting the stdio bridge's output.
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { writeScriptedLspServer } from "./fixtures/scriptedLspServer.js";
import { createLspTools } from "../src/lsp/tools.js";
import { connectLspServers, type LspRuntime } from "../src/lsp/servers.js";

let workspace: string;
let runtime: LspRuntime;

const MAIN_TS = 'const g = 1;\nexport function greet(): string {\n  return "hi";\n}\n';

beforeAll(async () => {
  workspace = await mkdtemp(join(tmpdir(), "localharness-lsp-e2e-"));
  await mkdir(join(workspace, "lib"), { recursive: true });
  await writeFile(join(workspace, "main.ts"), MAIN_TS, "utf8");
  await writeFile(join(workspace, "lib", "target.ts"), MAIN_TS, "utf8");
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

describe("stdio LSP through createLspTools", () => {
  it("connected the scripted server", () => {
    expect(runtime.failures).toEqual([]);
    expect(runtime.bridge).toBeDefined();
    expect(runtime.summaries[0]).toContain("scripted: ready");
  });

  it("runs get_definition end to end with a verified outcome", async () => {
    const tools = createLspTools(workspace, runtime.bridge!);
    const definition = tools.find((tool) => tool.spec.name === "get_definition")!;
    const raw = await definition.execute({
      file: "main.ts",
      line: 1,
      character: 2,
    });
    expect(raw.error).toBeUndefined();
    const payload = JSON.parse(raw.observations[0]!.message) as {
      items: Array<{ file: string }>;
      omittedExternal: number;
    };
    expect(payload.items[0]!.file).toBe("lib/target.ts");
    expect(payload.omittedExternal).toBe(1);
    const verification = await definition.verify(
      { file: "main.ts", line: 1, character: 2 },
      raw,
    );
    expect(verification.status).toBe("success");
  });

  it("keeps rename_symbol OFF the stdio surface (no prepareRename)", () => {
    const tools = createLspTools(workspace, runtime.bridge!);
    expect(tools.some((tool) => tool.spec.name === "rename_symbol")).toBe(false);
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
