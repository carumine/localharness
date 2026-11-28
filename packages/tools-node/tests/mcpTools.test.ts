/**
 * Unit tests for the MCP → ToolAdapter mapping: naming, schema handling,
 * result bounding and the honest exchange-level verification. The caller is
 * faked here; the real client and a real server process are covered by
 * mcpFullLoop.integration.test.ts and the mcp-client suite.
 */

import { describe, expect, it } from "vitest";
import type { McpCallToolResult } from "../src/mcp/client/types.js";
import { McpError } from "../src/mcp/client/types.js";
import {
  createMcpToolAdapters,
  mcpToolName,
  type McpToolCaller,
} from "../src/mcp/tools.js";

function fakeCaller(
  handler: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<McpCallToolResult>,
): McpToolCaller {
  return { callTool: (name, args) => handler(name, args) };
}

const okCaller = fakeCaller(async () => ({
  content: [{ type: "text", text: "ok" }],
  isError: false,
}));

describe("mcpToolName", () => {
  it("prefixes and sanitizes tool names", () => {
    expect(mcpToolName("srv", "read_file")).toBe("mcp_srv_read_file");
    expect(mcpToolName("srv", "weird name!")).toBe("mcp_srv_weird_name_");
  });

  it("caps long names at 64 chars with a stable distinguishing hash", () => {
    const a = mcpToolName("srv", `${"a".repeat(80)}_one`);
    const b = mcpToolName("srv", `${"a".repeat(80)}_two`);
    expect(a.length).toBeLessThanOrEqual(64);
    expect(b.length).toBeLessThanOrEqual(64);
    expect(a).not.toBe(b);
    expect(a).toBe(mcpToolName("srv", `${"a".repeat(80)}_one`));
  });
});

describe("createMcpToolAdapters", () => {
  it("builds specs with category mcp, never readonly, bounded description", () => {
    const { adapters, skipped } = createMcpToolAdapters("srv", okCaller, [
      { name: "echo", description: "d".repeat(5_000) },
    ]);
    expect(skipped).toEqual([]);
    const spec = adapters[0]!.spec;
    expect(spec.name).toBe("mcp_srv_echo");
    expect(spec.category).toBe("mcp");
    expect(spec.readonly).toBe(false);
    expect(spec.description.startsWith('[MCP server "srv"]')).toBe(true);
    expect(spec.description.length).toBeLessThan(1_200);
    // No schema advertised: a permissive object schema is synthesized.
    expect(spec.parameters).toMatchObject({ type: "object" });
  });

  it("carries a server's read-only claim apart from readonly", () => {
    const { adapters } = createMcpToolAdapters("srv", okCaller, [
      { name: "search", readOnlyHint: true },
      { name: "reindex" },
    ]);
    expect(adapters.map((adapter) => [adapter.spec.readonly, adapter.spec.readOnlyHint])).toEqual([
      [false, true],
      [false, undefined],
    ]);
  });

  it("normalizes a typeless schema and skips a non-object one", () => {
    const { adapters, skipped } = createMcpToolAdapters("srv", okCaller, [
      { name: "a", inputSchema: { properties: { x: { type: "string" } } } },
      { name: "b", inputSchema: { type: "string" } },
    ]);
    expect(adapters.map((adapter) => adapter.spec.name)).toEqual(["mcp_srv_a"]);
    expect(adapters[0]!.spec.parameters).toMatchObject({
      type: "object",
      properties: { x: { type: "string" } },
    });
    expect(skipped).toEqual([
      { tool: "b", reason: expect.stringContaining('"string"') },
    ]);
  });

  it("skips a tool whose schema exceeds the serialized budget", () => {
    const { adapters, skipped } = createMcpToolAdapters("srv", okCaller, [
      {
        name: "bloated",
        inputSchema: {
          type: "object",
          properties: { x: { description: "d".repeat(20_000) } },
        },
      },
      { name: "sane", inputSchema: { type: "object", properties: {} } },
    ]);
    // The oversized schema cannot be truncated (a partial schema is a
    // different contract), so the tool is skipped and the rest survive.
    expect(adapters.map((adapter) => adapter.spec.name)).toEqual([
      "mcp_srv_sane",
    ]);
    expect(skipped).toEqual([
      { tool: "bloated", reason: expect.stringContaining("cap 16384") },
    ]);
  });

  it("skips colliding names fail-closed, including across servers", () => {
    const taken = new Set<string>();
    const first = createMcpToolAdapters(
      "srv",
      okCaller,
      [{ name: "do it" }, { name: "do_it" }],
      { takenNames: taken },
    );
    expect(first.adapters.map((adapter) => adapter.spec.name)).toEqual([
      "mcp_srv_do_it",
    ]);
    expect(first.skipped).toHaveLength(1);
    // A second server whose sanitized name would collide is skipped too.
    const second = createMcpToolAdapters("srv_do", okCaller, [{ name: "it" }], {
      takenNames: taken,
    });
    expect(second.adapters).toEqual([]);
    expect(second.skipped[0]!.reason).toContain("collides");
  });

  it("verifies the exchange honestly on success", async () => {
    const { adapters } = createMcpToolAdapters("srv", okCaller, [
      { name: "echo" },
    ]);
    const adapter = adapters[0]!;
    const raw = await adapter.execute({ text: "hi" });
    expect(raw.error).toBeUndefined();
    expect(raw.observations[0]!.message).toBe("ok");
    const verification = await adapter.verify({ text: "hi" }, raw);
    expect(verification.status).toBe("success");
    expect(verification.details).toContain("NOT independently verified");
  });

  it("rejects verification without matching exchange evidence", async () => {
    const { adapters } = createMcpToolAdapters("srv", okCaller, [
      { name: "echo" },
    ]);
    const verification = await adapters[0]!.verify(
      {},
      { observations: [], changedPaths: [] },
    );
    expect(verification.status).toBe("failure");
  });

  it("maps isError to a failed execution with the payload preserved", async () => {
    const failing = fakeCaller(async () => ({
      content: [{ type: "text", text: "quota exceeded" }],
      isError: true,
    }));
    const { adapters } = createMcpToolAdapters("srv", failing, [
      { name: "echo" },
    ]);
    const raw = await adapters[0]!.execute({});
    expect(raw.error).toMatchObject({ code: "MCP_TOOL_ERROR" });
    expect(raw.error!.message).toContain("quota exceeded");
    expect(raw.observations[0]!.message).toBe("quota exceeded");
  });

  it("preserves typed McpError codes from the transport", async () => {
    const dead = fakeCaller(async () => {
      throw new McpError("MCP_TIMEOUT", "tools/call exceeded 30000ms");
    });
    const { adapters } = createMcpToolAdapters("srv", dead, [{ name: "echo" }]);
    const raw = await adapters[0]!.execute({});
    expect(raw.error).toMatchObject({ code: "MCP_TIMEOUT" });
  });

  it("bounds oversized results and flattens non-text parts", async () => {
    const big = fakeCaller(async () => ({
      content: [
        { type: "text", text: "y".repeat(100_000) },
        { type: "image", data: "AAAA", mimeType: "image/png" },
      ],
      isError: false,
    }));
    const { adapters } = createMcpToolAdapters("srv", big, [{ name: "echo" }]);
    const raw = await adapters[0]!.execute({});
    const message = raw.observations[0]!.message;
    expect(message.length).toBeLessThan(66_000);
    expect(message).toContain("…[truncated by the host:");
    // The non-text part never leaks raw payload into the model context.
    expect(message).not.toContain("AAAA");
  });

  it("never leaves a lone surrogate at the truncation boundary", async () => {
    // 64 KiB of padding puts the truncation cut right between the two UTF-16
    // units of the emoji; a naive slice would emit an ill-formed string.
    const straddling = fakeCaller(async () => ({
      content: [{ type: "text", text: `${"y".repeat(64 * 1024 - 1)}😀tail` }],
      isError: false,
    }));
    const { adapters } = createMcpToolAdapters("srv", straddling, [
      { name: "echo" },
    ]);
    const raw = await adapters[0]!.execute({});
    const message = raw.observations[0]!.message;
    expect(message).toContain("…[truncated by the host:");
    const kept = message.slice(0, message.indexOf("\n…[truncated"));
    const last = kept.charCodeAt(kept.length - 1);
    expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
  });

  it("forwards throttled, bounded progress updates with the tool name", async () => {
    const progressing: McpToolCaller = {
      async callTool(_name, _args, _timeout, onProgress) {
        // Two synchronous updates: the throttle forwards only the first.
        onProgress?.({ progress: 1, total: 3, message: "m".repeat(500) });
        onProgress?.({ progress: 2, total: 3 });
        return { content: [{ type: "text", text: "done" }], isError: false };
      },
    };
    const events: Array<[string, Record<string, unknown>]> = [];
    const { adapters } = createMcpToolAdapters(
      "srv",
      progressing,
      [{ name: "long_task" }],
      { onProgress: (tool, update) => events.push([tool, { ...update }]) },
    );
    const raw = await adapters[0]!.execute({});
    expect(raw.error).toBeUndefined();
    expect(events).toHaveLength(1);
    expect(events[0]![0]).toBe("long_task");
    expect(events[0]![1].progress).toBe(1);
    expect((events[0]![1].message as string).length).toBe(160);
  });

  it("renders an empty content list as an explicit empty result", async () => {
    const empty = fakeCaller(async () => ({ content: [], isError: false }));
    const { adapters } = createMcpToolAdapters("srv", empty, [{ name: "echo" }]);
    const raw = await adapters[0]!.execute({});
    expect(raw.observations[0]!.message).toBe("(empty result)");
  });
});
