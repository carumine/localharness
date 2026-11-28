/**
 * McpStdioClient against a REAL child process: the scripted server is
 * written to a temp directory and spawned with process.execPath, so the
 * handshake, framing, correlation, timeout and exit paths all run over real
 * pipes rather than an in-memory fake.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { McpStdioClient } from "../src/mcp/client/client.js";
import { writeScriptedServer } from "./fixtures/scriptedMcpServer.js";
import { McpError, type McpServerLaunch } from "../src/mcp/client/types.js";

let directory: string;
let serverPath: string;

function launch(mode?: string): McpServerLaunch {
  return {
    command: process.execPath,
    args: mode === undefined ? [serverPath] : [serverPath, mode],
  };
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "localharness-mcp-"));
  serverPath = await writeScriptedServer(directory);
});

afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe("McpStdioClient", () => {
  it("rejects an SSH executable before spawning a server", async () => {
    await expect(
      McpStdioClient.connect("ssh", { command: "ssh", args: ["example.test"] }),
    ).rejects.toMatchObject({ code: "MCP_SPAWN_FAILED" });
  });

  it("honors an explicit SSH opt-in at the launch boundary", async () => {
    await expect(
      McpStdioClient.connect(
        "ssh",
        { command: "ssh", args: ["example.test"] },
        { allowSsh: true, handshakeTimeoutMs: 50 },
      ),
    ).rejects.not.toMatchObject({
      code: "MCP_SPAWN_FAILED",
      message: expect.stringContaining("disabled by LocalHarness policy"),
    });
  });

  it("completes the handshake and reports server identity", async () => {
    const client = await McpStdioClient.connect("fixture", launch());
    try {
      expect(client.identity.name).toBe("scripted-fixture");
      expect(client.identity.version).toBe("1.0.0");
      expect(client.identity.protocolVersion).toBe("2025-06-18");
    } finally {
      await client.close();
    }
  });

  it("lists tools across pagination cursors", async () => {
    const client = await McpStdioClient.connect("fixture", launch());
    try {
      const list = await client.listTools();
      expect(list.truncated).toBe(false);
      expect(list.tools.map((tool) => tool.name)).toEqual([
        "echo_text",
        "always_fails",
        "slow_wait",
        "big_output",
      ]);
      expect(list.tools[0]!.inputSchema).toMatchObject({ type: "object" });
      // annotations.readOnlyHint: true is carried; an absent hint is not.
      expect(list.tools.map((tool) => tool.readOnlyHint)).toEqual([true, undefined, undefined, undefined]);
    } finally {
      await client.close();
    }
  });

  it("calls a tool and returns its text content", async () => {
    const client = await McpStdioClient.connect("fixture", launch());
    try {
      const result = await client.callTool("echo_text", { text: "hello" });
      expect(result.isError).toBe(false);
      expect(result.content).toEqual([{ type: "text", text: "echo: hello" }]);
    } finally {
      await client.close();
    }
  });

  it("keeps isError as data, not as a transport failure", async () => {
    const client = await McpStdioClient.connect("fixture", launch());
    try {
      const result = await client.callTool("always_fails", {});
      expect(result.isError).toBe(true);
      expect(result.content[0]).toMatchObject({ type: "text" });
    } finally {
      await client.close();
    }
  });

  it("surfaces a JSON-RPC error response as MCP_RPC_ERROR", async () => {
    const client = await McpStdioClient.connect("fixture", launch());
    try {
      await expect(client.callTool("no_such_tool", {})).rejects.toMatchObject({
        code: "MCP_RPC_ERROR",
      });
    } finally {
      await client.close();
    }
  });

  it("times out a call the server never answers in budget", async () => {
    const client = await McpStdioClient.connect("fixture", launch());
    try {
      await expect(
        client.callTool("slow_wait", { ms: 5_000 }, 250),
      ).rejects.toMatchObject({ code: "MCP_TIMEOUT" });
      // The connection survives a single timed-out call.
      const ok = await client.callTool("echo_text", { text: "still alive" });
      expect(ok.content).toEqual([{ type: "text", text: "echo: still alive" }]);
    } finally {
      await client.close();
    }
  });

  it("routes progress notifications to the requesting call by token", async () => {
    const client = await McpStdioClient.connect("fixture", launch("normal"));
    try {
      const updates: Array<Record<string, unknown>> = [];
      const result = await client.callTool(
        "echo_text",
        { text: "p" },
        5_000,
        (update) => updates.push({ ...update }),
      );
      expect(result.content).toEqual([{ type: "text", text: "echo: p" }]);
      // Only the update correlated to OUR token arrives; the fixture's
      // unrequested token "t" notification is dropped.
      expect(updates).toEqual([{ progress: 1, total: 2, message: "halfway" }]);
    } finally {
      await client.close();
    }
  });

  it("lists and reads resources, rendering binary parts as placeholders", async () => {
    const client = await McpStdioClient.connect("fixture", launch("normal"));
    try {
      expect(client.hasCapability("resources")).toBe(true);
      expect(client.hasCapability("prompts")).toBe(false);
      const list = await client.listResources();
      expect(list.truncated).toBe(false);
      expect(list.resources.map((resource) => resource.uri)).toEqual([
        "mem://notes/alpha",
        "mem://notes/binary",
      ]);
      const alpha = await client.readResource("mem://notes/alpha");
      expect(alpha).toEqual({
        uri: "mem://notes/alpha",
        text: "alpha resource text",
        truncated: false,
      });
      const binary = await client.readResource("mem://notes/binary");
      expect(binary.text).toBe(
        "[non-text application/octet-stream content omitted]",
      );
      await expect(client.readResource("mem://missing")).rejects.toMatchObject({
        code: "MCP_RPC_ERROR",
      });
    } finally {
      await client.close();
    }
  });

  it("correlates responses whose id a non-conformant server stringified", async () => {
    const client = await McpStdioClient.connect("fixture", launch("string-ids"));
    try {
      const result = await client.callTool("echo_text", { text: "ids" });
      expect(result.content).toEqual([{ type: "text", text: "echo: ids" }]);
    } finally {
      await client.close();
    }
  });

  it("stops a pagination loop on a repeated cursor with an honest truncation", async () => {
    const client = await McpStdioClient.connect("fixture", launch("cursor-loop"));
    try {
      const list = await client.listTools();
      expect(list.truncated).toBe(true);
      // Both pages arrived once; the repeated "page-2" cursor stopped page 3.
      expect(list.tools.map((tool) => tool.name)).toEqual([
        "echo_text",
        "always_fails",
        "slow_wait",
        "big_output",
      ]);
    } finally {
      await client.close();
    }
  });

  it("stays functional after answering a server-initiated request", async () => {
    const client = await McpStdioClient.connect("fixture", launch("server-request"));
    try {
      // The fixture sent sampling/createMessage right after initialize; the
      // client must have answered method-not-found without desynchronizing.
      const list = await client.listTools();
      expect(list.tools.length).toBeGreaterThan(0);
    } finally {
      await client.close();
    }
  });

  it("fails the handshake closed on an unsupported protocol version", async () => {
    await expect(
      McpStdioClient.connect("fixture", launch("bad-protocol")),
    ).rejects.toMatchObject({ code: "MCP_UNSUPPORTED_PROTOCOL" });
  });

  it("fails the handshake on a server that never answers", async () => {
    await expect(
      McpStdioClient.connect("fixture", launch("silent-init"), {
        handshakeTimeoutMs: 300,
      }),
    ).rejects.toMatchObject({ code: "MCP_TIMEOUT" });
  });

  it("treats broken framing as fatal", async () => {
    await expect(
      McpStdioClient.connect("fixture", launch("garbage")),
    ).rejects.toMatchObject({ code: "MCP_PROTOCOL_ERROR" });
  });

  it("rejects in-flight and later calls when the server exits", async () => {
    const client = await McpStdioClient.connect("fixture", launch("die-after-init"));
    try {
      await expect(client.listTools()).rejects.toMatchObject({
        code: "MCP_SERVER_EXITED",
      });
      await expect(client.callTool("echo_text", { text: "x" })).rejects.toBeInstanceOf(
        McpError,
      );
    } finally {
      await client.close();
    }
  });

  it("fails spawn loudly for a missing executable", async () => {
    await expect(
      McpStdioClient.connect("fixture", {
        command: join(directory, "does-not-exist.exe"),
      }),
    ).rejects.toBeInstanceOf(McpError);
  });

  it("close() is idempotent and rejects further calls", async () => {
    const client = await McpStdioClient.connect("fixture", launch());
    await client.close();
    await client.close();
    await expect(client.callTool("echo_text", { text: "x" })).rejects.toMatchObject({
      code: "MCP_CLIENT_CLOSED",
    });
  });
});
