import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LspBridge } from "@localharness/lsp-bridge";
import { MockLspBridge } from "@localharness/lsp-bridge/testing";
import { describe, expect, it, vi } from "vitest";
import {
  createLspTools as createLspToolsFactory,
  type LspToolOptions,
} from "../src/lsp/tools.js";

function createLspTools(
  workspace: string,
  bridge: LspBridge,
  options: LspToolOptions = {},
) {
  return createLspToolsFactory(workspace, bridge, {
    ...options,
    extended: true,
  });
}

async function fixture(): Promise<{ workspace: string; file: string }> {
  const workspace = await mkdtemp(join(tmpdir(), "localharness-lsp-"));
  const file = "sample.ts";
  await writeFile(join(workspace, file), "export const answer = 42;\n", "utf8");
  return { workspace, file };
}

describe("LSP tool adapters", () => {
  it("keeps the default model surface to four core tools", async () => {
    const { workspace } = await fixture();
    const tools = createLspToolsFactory(workspace, new MockLspBridge());
    expect(tools.map((tool) => tool.spec.name)).toEqual([
      "get_definition",
      "get_references",
      "get_diagnostics",
      "rename_symbol",
    ]);
  });

  it("exposes readonly intelligence, provider rename and impact tools when extended", async () => {
    const { workspace } = await fixture();
    const tools = createLspTools(workspace, new MockLspBridge());
    expect(tools.map((tool) => tool.spec.name)).toEqual([
      "get_definition",
      "get_references",
      "get_symbols",
      "get_diagnostics",
      "get_hover",
      "get_implementations",
      "get_type_definition",
      "get_workspace_symbols",
      "rename_symbol",
      "analyze_change",
    ]);
    expect(tools.every((tool) => typeof tool.execute === "function")).toBe(true);
    expect(tools.every((tool) => typeof tool.verify === "function")).toBe(true);
  });

  it("treats an empty diagnostics snapshot as a verified success", async () => {
    const { workspace, file } = await fixture();
    const tool = createLspTools(workspace, new MockLspBridge()).find(
      (candidate) => candidate.spec.name === "get_diagnostics",
    )!;
    const args = { file };
    const raw = await tool.execute(args);
    expect(raw.error).toBeUndefined();
    expect(JSON.parse(raw.observations[0]!.message)).toMatchObject({
      items: [],
      total: 0,
      truncated: false,
    });
    expect((await tool.verify(args, raw)).status).toBe("success");
  });

  it("passes operation identity and bounded result count to the bridge", async () => {
    const { workspace, file } = await fixture();
    const execute = vi.fn<LspBridge["execute"]>(async (operation, _args) => ({
      success: true,
      operation,
      data: { items: [], total: 0, omittedExternal: 0, truncated: false },
    }));
    const tool = createLspTools(workspace, { execute }).find(
      (candidate) => candidate.spec.name === "get_definition",
    )!;
    await tool.execute({ file, line: 0, character: 7, max_results: 999 });
    expect(execute).toHaveBeenCalledWith(
      "get_definition",
      { file, line: 0, character: 7, max_results: 200 },
      expect.any(AbortSignal),
    );
  });

  it.each([
    "get_hover",
    "get_implementations",
    "get_type_definition",
  ] as const)("dispatches %s with a source position", async (operation) => {
    const { workspace, file } = await fixture();
    const execute = vi.fn<LspBridge["execute"]>(async (requested) => ({
      success: true,
      operation: requested,
      data: { items: [], total: 0, omittedExternal: 0, truncated: false },
    }));
    const tool = createLspTools(workspace, { execute }).find(
      (candidate) => candidate.spec.name === operation,
    )!;
    const raw = await tool.execute({ file, line: 0, character: 7 });
    expect(raw.error).toBeUndefined();
    expect(execute).toHaveBeenCalledWith(
      operation,
      { file, line: 0, character: 7, max_results: 50 },
      expect.any(AbortSignal),
    );
  });

  it("searches workspace symbols without inventing a file anchor", async () => {
    const { workspace } = await fixture();
    const execute = vi.fn<LspBridge["execute"]>(async (operation) => ({
      success: true,
      operation,
      data: { items: [], total: 0, omittedExternal: 0, truncated: false },
    }));
    const tool = createLspTools(workspace, { execute }).find(
      (candidate) => candidate.spec.name === "get_workspace_symbols",
    )!;
    const args = { query: "  Greeter  ", max_results: 999 };
    const raw = await tool.execute(args);
    expect(raw.error).toBeUndefined();
    expect(execute).toHaveBeenCalledWith(
      "get_workspace_symbols",
      { query: "Greeter", max_results: 200 },
      expect.any(AbortSignal),
    );
    expect((await tool.verify(args, raw)).status).toBe("success");
  });

  it("rejects an empty workspace-symbol query before calling the bridge", async () => {
    const { workspace } = await fixture();
    const execute: LspBridge["execute"] = vi.fn();
    const tool = createLspTools(workspace, { execute }).find(
      (candidate) => candidate.spec.name === "get_workspace_symbols",
    )!;
    const raw = await tool.execute({ query: "   " });
    expect(raw.error?.code).toBe("INVALID_ARGS");
    expect(execute).not.toHaveBeenCalled();
  });

  it("preserves a structured bridge failure", async () => {
    const { workspace, file } = await fixture();
    const bridge = new MockLspBridge((operation) => ({
      success: false,
      operation,
      error: { code: "LSP_UNAVAILABLE", message: "no provider" },
    }));
    const tool = createLspTools(workspace, bridge)[0]!;
    const raw = await tool.execute({ file, line: 0, character: 0 });
    expect(raw.error).toEqual({
      code: "LSP_UNAVAILABLE",
      message: "no provider",
    });
  });

  it("rejects a path outside the workspace before calling the bridge", async () => {
    const { workspace } = await fixture();
    const execute: LspBridge["execute"] = vi.fn();
    const tool = createLspTools(workspace, { execute })[0]!;
    const raw = await tool.execute({
      file: "../outside.ts",
      line: 0,
      character: 0,
    });
    expect(raw.error?.code).toBe("PATH_OUTSIDE_WORKSPACE");
    expect(execute).not.toHaveBeenCalled();
  });

  it("times out even when the bridge ignores the AbortSignal", async () => {
    const { workspace, file } = await fixture();
    // A bridge that neither observes the signal nor ever settles.
    const bridge: LspBridge = { execute: () => new Promise(() => {}) };
    const tool = createLspTools(workspace, bridge, { timeoutMs: 50 })[0]!;
    const raw = await tool.execute({ file, line: 0, character: 0 });
    expect(raw.error?.code).toBe("LSP_TIMEOUT");
    expect(raw.error?.message).toContain("exceeded 50ms");
  });

  it("reports LSP_TIMEOUT, not LSP_CANCELLED, when its own deadline fired", async () => {
    const { workspace, file } = await fixture();
    // A cooperative bridge that translates the abort into a cancelled result:
    // the host deadline still owns the outcome.
    const bridge: LspBridge = {
      execute: (operation, _args, signal) =>
        new Promise((resolve) => {
          signal?.addEventListener("abort", () =>
            resolve({
              success: false,
              operation,
              error: { code: "LSP_CANCELLED", message: "provider cancelled" },
            }),
          );
        }),
    };
    const tool = createLspTools(workspace, bridge, { timeoutMs: 50 })[0]!;
    const raw = await tool.execute({ file, line: 0, character: 0 });
    expect(raw.error?.code).toBe("LSP_TIMEOUT");
  });

  it("rejects a malformed bridge response as a protocol error", async () => {
    const { workspace, file } = await fixture();
    const wrongOperation = new MockLspBridge(() => ({
      success: true,
      operation: "get_references",
      data: { items: [], total: 0, omittedExternal: 0, truncated: false },
    }));
    const definition = createLspTools(workspace, wrongOperation).find(
      (candidate) => candidate.spec.name === "get_definition",
    )!;
    const mismatched = await definition.execute({ file, line: 0, character: 0 });
    expect(mismatched.error?.code).toBe("LSP_PROTOCOL_ERROR");

    const missingItems = new MockLspBridge((operation) => ({
      success: true,
      operation,
      data: { total: 0 } as never,
    }));
    const symbols = createLspTools(workspace, missingItems).find(
      (candidate) => candidate.spec.name === "get_symbols",
    )!;
    const malformed = await symbols.execute({ file });
    expect(malformed.error?.code).toBe("LSP_PROTOCOL_ERROR");
  });

  it("rejects the forged review payload instead of verifying it", async () => {
    // Regression gate: this exact fabricated result used to be classified
    // as a verified success because only the envelope was checked.
    const { workspace, file } = await fixture();
    const bridge = new MockLspBridge((operation) => ({
      success: true,
      operation,
      data: {
        items: [{ not: "a location" }],
        total: -7,
        omittedExternal: -2,
        truncated: false,
      } as never,
    }));
    const tool = createLspTools(workspace, bridge).find(
      (candidate) => candidate.spec.name === "get_definition",
    )!;
    const args = { file, line: 0, character: 0 };
    const raw = await tool.execute(args);
    expect(raw.error?.code).toBe("LSP_PROTOCOL_ERROR");
    expect((await tool.verify(args, raw)).status).toBe("failure");
  });

  it.each([
    {
      label: "absolute location path",
      operation: "get_definition" as const,
      item: {
        file: "C:/outside/leak.ts",
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      },
    },
    {
      label: "escaping location path",
      operation: "get_references" as const,
      item: {
        file: "../outside.ts",
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      },
    },
    {
      label: "reversed range",
      operation: "get_definition" as const,
      item: {
        file: "src/a.ts",
        range: { start: { line: 5, character: 0 }, end: { line: 2, character: 0 } },
      },
    },
    {
      label: "negative position",
      operation: "get_implementations" as const,
      item: {
        file: "src/a.ts",
        range: { start: { line: -1, character: 0 }, end: { line: 0, character: 0 } },
      },
    },
    {
      label: "nameless symbol",
      operation: "get_symbols" as const,
      item: {
        name: "",
        kind: "Function",
        location: {
          file: "src/a.ts",
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
        },
      },
    },
    {
      label: "unknown diagnostic severity",
      operation: "get_diagnostics" as const,
      item: {
        message: "boom",
        severity: "catastrophic",
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      },
    },
    {
      label: "non-string hover contents",
      operation: "get_hover" as const,
      item: { contents: { html: "<b>x</b>" } },
    },
  ])("rejects a $label as a protocol error", async ({ operation, item }) => {
    const { workspace, file } = await fixture();
    const bridge = new MockLspBridge((requested) => ({
      success: true,
      operation: requested,
      data: { items: [item], total: 1, omittedExternal: 0, truncated: false } as never,
    }));
    const tool = createLspTools(workspace, bridge).find(
      (candidate) => candidate.spec.name === operation,
    )!;
    const raw = await tool.execute({ file, line: 0, character: 0 });
    expect(raw.error?.code).toBe("LSP_PROTOCOL_ERROR");
  });

  it("accepts a valid location payload and carries provider evidence", async () => {
    const { workspace, file } = await fixture();
    const bridge = new MockLspBridge((operation) => ({
      success: true,
      operation,
      data: {
        items: [
          {
            file: "src/answer.ts",
            range: { start: { line: 3, character: 4 }, end: { line: 3, character: 10 } },
          },
        ],
        total: 1,
        omittedExternal: 0,
        truncated: false,
        providerState: "available",
        documentVersion: 12,
      },
    }));
    const tool = createLspTools(workspace, bridge).find(
      (candidate) => candidate.spec.name === "get_definition",
    )!;
    const args = { file, line: 0, character: 0 };
    const raw = await tool.execute(args);
    expect(raw.error).toBeUndefined();
    expect(JSON.parse(raw.observations[0]!.message)).toMatchObject({
      providerState: "available",
      documentVersion: 12,
    });
    expect(raw.verificationHint).toMatchObject({
      operation: "get_definition",
      bridgeSuccess: true,
      itemCount: 1,
      providerState: "available",
      documentVersion: 12,
    });
    expect((await tool.verify(args, raw)).status).toBe("success");
  });

  it("flags an unknown provider so emptiness is not read as absence", async () => {
    const { workspace, file } = await fixture();
    const bridge = new MockLspBridge((operation) => ({
      success: true,
      operation,
      data: {
        items: [],
        total: 0,
        omittedExternal: 0,
        truncated: false,
        providerState: "unknown",
      },
    }));
    const tool = createLspTools(workspace, bridge).find(
      (candidate) => candidate.spec.name === "get_definition",
    )!;
    const args = { file, line: 0, character: 0 };
    const raw = await tool.execute(args);
    expect(raw.error).toBeUndefined();
    const verification = await tool.verify(args, raw);
    expect(verification.status).toBe("success");
    expect(verification.details).toContain("NOT proof of absence");
  });

  it("bounds oversized payloads by bytes and reports the truncation", async () => {
    const { workspace, file } = await fixture();
    // 300 diagnostics of ~4KB each: far beyond the 128KiB JSON budget, with
    // each message also exceeding the per-string cap.
    const bridge = new MockLspBridge((operation) => ({
      success: true,
      operation,
      data: {
        items: Array.from({ length: 300 }, (_, index) => ({
          message: `d${index} ${"x".repeat(4_000)}`,
          severity: "error",
          range: {
            start: { line: index, character: 0 },
            end: { line: index, character: 1 },
          },
        })),
        total: 300,
        omittedExternal: 0,
        truncated: false,
      },
    }));
    const tool = createLspTools(workspace, bridge).find(
      (candidate) => candidate.spec.name === "get_diagnostics",
    )!;
    const raw = await tool.execute({ file });
    expect(raw.error).toBeUndefined();
    const payload = raw.observations[0]!.message;
    expect(Buffer.byteLength(payload, "utf8")).toBeLessThan(192 * 1024);
    const result = JSON.parse(payload);
    expect(result.truncated).toBe(true);
    expect(result.items.length).toBeLessThan(300);
    expect(result.items.length).toBeGreaterThan(0);
    // Individual strings are trimmed before whole items are dropped.
    expect(result.items[0].message.length).toBeLessThanOrEqual(2_001);
    expect(result.total).toBe(300);
  });

  it("rejects a symlink that physically escapes the workspace", async () => {
    const { mkdir, symlink, writeFile: write } = await import("node:fs/promises");
    const base = await mkdtemp(join(tmpdir(), "localharness-lsp-escape-"));
    const workspace = join(base, "ws");
    const outside = join(base, "outside");
    await mkdir(workspace, { recursive: true });
    await mkdir(outside, { recursive: true });
    await write(join(outside, "leak.ts"), "export {};\n", "utf8");
    await symlink(outside, join(workspace, "vault"), "junction");
    const execute: LspBridge["execute"] = vi.fn();
    const tool = createLspTools(workspace, { execute })[0]!;
    const raw = await tool.execute({ file: "vault/leak.ts", line: 0, character: 0 });
    expect(raw.error?.code).toBe("PATH_OUTSIDE_WORKSPACE");
    expect(execute).not.toHaveBeenCalled();
  });
});
