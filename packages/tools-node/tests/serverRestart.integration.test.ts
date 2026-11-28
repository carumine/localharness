/**
 * Supervisor recovery against REAL crashing child processes: the scripted
 * MCP/LSP servers in die-once mode exit mid-call on their first run and
 * behave normally after the relaunch, so these tests observe an actual
 * death, an actual restart, and the honest failures in between.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeScriptedLspServer } from "./fixtures/scriptedLspServer.js";
import { writeScriptedServer } from "./fixtures/scriptedMcpServer.js";
import { connectLspServers, type LspRuntime } from "../src/lsp/servers.js";
import { connectMcpServers, type McpRuntime } from "../src/mcp/tools.js";
import type { ServerLifecycleEvent } from "../src/restartGate.js";

let workspace: string;
let events: ServerLifecycleEvent[];

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), "localharness-restart-"));
  events = [];
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

function kinds(): string[] {
  return events.map((event) => `${event.server}:${event.kind}`);
}

describe("MCP supervisor", () => {
  let runtime: McpRuntime | undefined;

  afterEach(async () => {
    await runtime?.close();
    runtime = undefined;
  });

  async function connect(mode: string, backoff: readonly number[]) {
    const serverPath = await writeScriptedServer(workspace);
    runtime = await connectMcpServers(
      { servers: { fixture: { command: process.execPath, args: [serverPath, mode] } } },
      {
        cwd: workspace,
        onServerEvent: (event) => events.push(event),
        restartBackoffMs: backoff,
      },
    );
    expect(runtime.failures).toEqual([]);
    const adapter = runtime.adapters.find(
      (candidate) => candidate.spec.name === "mcp_fixture_echo_text",
    );
    if (!adapter) throw new Error("echo adapter missing");
    return adapter;
  }

  it("fails the dying call typed, then recovers on the next call", async () => {
    const adapter = await connect("die-once", [0, 0, 0]);

    // First call rides the crash: typed failure, never silently retried.
    const dying = await adapter.execute({ text: "boom" });
    expect(dying.error).toMatchObject({ code: "MCP_SERVER_EXITED" });

    // Next call relaunches (first backoff window is 0) and succeeds.
    const recovered = await adapter.execute({ text: "back" });
    expect(recovered.error).toBeUndefined();
    expect(recovered.observations[0]!.message).toBe("echo: back");
    expect(kinds()).toEqual(["fixture:died", "fixture:restarted"]);
  });

  it("exhausts the restart budget and stays down with honest failures", async () => {
    const adapter = await connect("die-on-call", [0]);

    const first = await adapter.execute({ text: "a" });
    expect(first.error).toMatchObject({ code: "MCP_SERVER_EXITED" });

    // Budget of one: the relaunch succeeds, the call dies again...
    const second = await adapter.execute({ text: "b" });
    expect(second.error).toMatchObject({ code: "MCP_SERVER_EXITED" });

    // ...and from now on the supervisor refuses fast, once, with gave_up.
    const third = await adapter.execute({ text: "c" });
    expect(third.error!.message).toContain("restart budget");
    expect(kinds()).toEqual([
      "fixture:died",
      "fixture:restarted",
      "fixture:died",
      "fixture:gave_up",
    ]);
  });

  it("holds the cooldown window instead of hot-looping relaunches", async () => {
    const adapter = await connect("die-on-call", [0, 60_000]);

    await adapter.execute({ text: "a" });
    await adapter.execute({ text: "b" }); // consumes the immediate restart
    const waiting = await adapter.execute({ text: "c" });
    expect(waiting.error!.message).toContain("restart is allowed in");
  });
});

describe("LSP supervisor", () => {
  let runtime: LspRuntime | undefined;

  afterEach(async () => {
    await runtime?.close();
    runtime = undefined;
  });

  it("transparently retries a readonly operation across a crash", async () => {
    await writeFile(join(workspace, "main.ts"), "const x = 1;\n", "utf8");
    const serverPath = await writeScriptedLspServer(workspace);
    runtime = await connectLspServers(
      {
        servers: {
          scripted: {
            command: process.execPath,
            args: [serverPath, workspace, "die-once"],
            extensions: [".ts"],
          },
        },
      },
      workspace,
      {
        onServerEvent: (event) => events.push(event),
        restartBackoffMs: [0, 0, 0],
      },
    );
    expect(runtime.failures).toEqual([]);
    if (!runtime.bridge) throw new Error("bridge missing");

    // The server exits mid-definition on its first run; the supervisor
    // relaunches and retries once, so the caller sees a SUCCESS.
    const result = await runtime.bridge.execute("get_definition", {
      file: "main.ts",
      line: 0,
      character: 6,
    });
    expect(result.success).toBe(true);
    if (!result.success) throw new Error("unreachable");
    expect(result.data.items.length).toBeGreaterThan(0);
    expect(kinds()).toEqual(["scripted:died", "scripted:restarted"]);
  });
});
