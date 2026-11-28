import { describe, expect, it, vi } from "vitest";
import type { LspBridge } from "@localharness/lsp-bridge";
import { readErrorDiagnostics } from "@localharness/lsp-bridge";

const range = {
  start: { line: 0, character: 0 },
  end: { line: 0, character: 1 },
};

describe("readErrorDiagnostics", () => {
  it("keeps errors and excludes warnings from the bounded bridge result", async () => {
    const bridge: LspBridge = {
      execute: vi.fn(async () => ({
        success: true,
        operation: "get_diagnostics" as const,
        data: {
          items: [
            { message: "bad", severity: "error" as const, range, code: 1 },
            { message: "warn", severity: "warning" as const, range },
          ],
          total: 2,
          omittedExternal: 0,
          truncated: false,
          providerState: "available" as const,
        },
      })) as LspBridge["execute"],
    };
    const result = await readErrorDiagnostics(bridge, "src/a.ts", 100);
    expect(result).toEqual({
      state: "available",
      diagnostics: [{ message: "bad", range, code: 1 }],
    });
    expect(bridge.execute).toHaveBeenCalledWith(
      "get_diagnostics",
      { file: "src/a.ts", max_results: 200 },
      expect.any(AbortSignal),
    );
  });

  it("preserves an unknown provider state instead of treating empty as clean", async () => {
    const bridge = {
      execute: vi.fn(async () => ({
        success: true,
        operation: "get_diagnostics",
        data: {
          items: [], total: 0, omittedExternal: 0, truncated: false,
          providerState: "unknown",
        },
      })),
    } as unknown as LspBridge;
    await expect(readErrorDiagnostics(bridge, "a.ts", 100)).resolves.toEqual({
      state: "unknown",
      diagnostics: [],
    });
  });

  it("maps bridge failures to unavailable snapshots", async () => {
    const bridge = {
      execute: vi.fn(async () => ({
        success: false,
        operation: "get_diagnostics",
        error: { code: "LSP_PROVIDER_ERROR", message: "offline" },
      })),
    } as unknown as LspBridge;
    await expect(readErrorDiagnostics(bridge, "a.ts", 100)).resolves.toEqual({
      state: "unavailable",
      diagnostics: [],
      detail: "LSP_PROVIDER_ERROR: offline",
    });
  });

  it("owns a deadline even when the bridge ignores cancellation", async () => {
    vi.useFakeTimers();
    try {
      const bridge = {
        execute: vi.fn(() => new Promise(() => {})),
      } as unknown as LspBridge;
      const pending = readErrorDiagnostics(bridge, "a.ts", 25);
      await vi.advanceTimersByTimeAsync(25);
      await expect(pending).resolves.toMatchObject({
        state: "unavailable",
        diagnostics: [],
        detail: expect.stringContaining("timed out after 25 ms"),
      });
      const signal = (bridge.execute as ReturnType<typeof vi.fn>).mock.calls[0]![2];
      expect(signal.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks truncation in detail without changing provider availability", async () => {
    const bridge = {
      execute: vi.fn(async () => ({
        success: true,
        operation: "get_diagnostics",
        data: {
          items: [{ message: "bad", severity: "error", range }],
          total: 500,
          omittedExternal: 0,
          truncated: true,
          providerState: "available",
        },
      })),
    } as unknown as LspBridge;
    await expect(readErrorDiagnostics(bridge, "a.ts", 100)).resolves.toMatchObject({
      state: "available",
      detail: "diagnostics truncated at 1/500",
    });
  });
});
