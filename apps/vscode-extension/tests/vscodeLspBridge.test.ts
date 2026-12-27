import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LspListResult } from "@localharness/lsp-bridge";
import { VsCodeLspBridge } from "../src/lsp/vscodeLspBridge.js";
import {
  fakeDocument,
  fireDiagnostics,
  mock,
  Position,
  Range,
  resetMock,
  resetWindowStub,
  Uri,
  windowMock,
  type FakeTextDocument,
} from "../src/test/vscodeStub.js";

const WS = resolve("/ws");
const wsUri = (relative: string) => Uri.file(resolve(WS, relative));
const range = (line = 3) =>
  new Range(new Position(line, 0), new Position(line, 10));

function bridge(): VsCodeLspBridge {
  return new VsCodeLspBridge(WS);
}

function successData<T>(result: {
  success: boolean;
  error?: { code: string; message: string };
}): LspListResult<T> {
  expect(result.success, JSON.stringify(result)).toBe(true);
  return (result as unknown as { data: LspListResult<T> }).data;
}

beforeEach(() => {
  resetMock();
  resetWindowStub();
});

describe("VsCodeLspBridge diagnostics", () => {
  describe("diagnostics of a document nobody had open", () => {
    const fast = (): VsCodeLspBridge =>
      new VsCodeLspBridge(WS, { diagnosticsWaitMs: 120, diagnosticsQuietMs: 20 });
    const error = { message: "Cannot find module './missing'", severity: 0, range: range(0) };

    it("waits for the provider instead of reading an empty collection", async () => {
      let published: unknown[] = [];
      mock.getDiagnostics = () => published;
      const pending = fast().execute("get_diagnostics", { file: "src/new.mock.ts" });
      setTimeout(() => fireDiagnostics([wsUri("src/new.mock.ts")]), 5);
      setTimeout(() => {
        published = [error];
        fireDiagnostics([wsUri("src/new.mock.ts")]);
      }, 15);

      const data = successData<{ message: string }>(await pending);
      expect(data.providerState).toBe("available");
      expect(data.items.map((item) => item.message)).toEqual(["Cannot find module './missing'"]);
    });

    it("calls a file a provider reported on, and found nothing in, available", async () => {
      const pending = fast().execute("get_diagnostics", { file: "src/fine.ts" });
      setTimeout(() => fireDiagnostics([wsUri("src/fine.ts")]), 5);
      const data = successData(await pending);
      expect(data.providerState).toBe("available");
      expect(data.items).toEqual([]);
    });

    it("says unknown, not clean, when no provider ever reports", async () => {
      const pending = fast().execute("get_diagnostics", { file: "src/panel.component.html" });
      setTimeout(() => fireDiagnostics([wsUri("src/other.ts")]), 5);
      const data = successData(await pending);
      expect(data.providerState).toBe("unknown");
      expect(data.items).toEqual([]);
    });

    it("reads at once when the editor already holds the document", async () => {
      windowMock.textDocuments = [fakeDocument(wsUri("src/open.ts"))];
      const started = Date.now();
      const data = successData(
        await new VsCodeLspBridge(WS, { diagnosticsWaitMs: 5_000 }).execute("get_diagnostics", {
          file: "src/open.ts",
        }),
      );
      expect(data.providerState).toBe("available");
      expect(Date.now() - started).toBeLessThan(1_000);
    });
  });

  it("maps diagnostic severities, structured codes and the document version", async () => {
    mock.getDiagnostics = () => [
      { message: "boom", severity: 0, range: range(1), source: "ts", code: { value: 2304, target: null } },
      { message: "nit", severity: 3, range: range(2) },
    ];
    const result = await bridge().execute("get_diagnostics", { file: "src/a.ts" });
    const data = successData<Record<string, unknown>>(result);
    expect(data.items).toEqual([
      { message: "boom", severity: "error", range: { start: { line: 1, character: 0 }, end: { line: 1, character: 10 } }, source: "ts", code: 2304 },
      { message: "nit", severity: "hint", range: { start: { line: 2, character: 0 }, end: { line: 2, character: 10 } } },
    ]);
    expect(data.providerState).toBe("available");
    expect(data.documentVersion).toBe(1);
  });

  it("bounds results and reports truncation with the provider total", async () => {
    windowMock.textDocuments = [fakeDocument(wsUri("src/a.ts"))];
    mock.getDiagnostics = () => [
      { message: "one", severity: 0, range: range(1) },
      { message: "two", severity: 0, range: range(2) },
      { message: "three", severity: 0, range: range(3) },
    ];
    const result = await bridge().execute("get_diagnostics", {
      file: "src/a.ts",
      max_results: 2,
    });
    const data = successData<Record<string, unknown>>(result);
    expect(data.items).toHaveLength(2);
    expect(data.total).toBe(3);
    expect(data.truncated).toBe(true);
  });

  it("fails with LSP_SOURCE_CHANGED when the buffer changes mid-request", async () => {
    const document: FakeTextDocument = fakeDocument(wsUri("src/a.ts"), 7);
    windowMock.textDocuments = [document];
    mock.openTextDocument = async () => document;
    mock.getDiagnostics = () => {
      document.version += 1;
      return [];
    };
    const result = await bridge().execute("get_diagnostics", { file: "src/a.ts" });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("LSP_SOURCE_CHANGED");
      expect(result.error.message).toContain("7 -> 8");
    }
  });

  it("coalesces identical concurrent diagnostics reads", async () => {
    const document = fakeDocument(wsUri("src/a.ts"));
    windowMock.textDocuments = [document];
    mock.openTextDocument = async () => document;
    const getDiagnostics = vi.fn(() => []);
    mock.getDiagnostics = getDiagnostics;
    const shared = bridge();
    const first = shared.execute("get_diagnostics", { file: "src/a.ts" });
    const second = shared.execute("get_diagnostics", { file: "src/a.ts" });
    await Promise.all([first, second]);
    expect(getDiagnostics).toHaveBeenCalledTimes(1);
    await shared.execute("get_diagnostics", { file: "src/a.ts" });
    expect(getDiagnostics).toHaveBeenCalledTimes(2);
  });

  it("does not coalesce requests that differ in bounds", async () => {
    const document = fakeDocument(wsUri("src/a.ts"));
    windowMock.textDocuments = [document];
    mock.openTextDocument = async () => document;
    const getDiagnostics = vi.fn(() => []);
    mock.getDiagnostics = getDiagnostics;
    const shared = bridge();
    await Promise.all([
      shared.execute("get_diagnostics", { file: "src/a.ts", max_results: 5 }),
      shared.execute("get_diagnostics", { file: "src/a.ts", max_results: 6 }),
    ]);
    expect(getDiagnostics).toHaveBeenCalledTimes(2);
  });

  it("rejects a path escaping the workspace without opening a document", async () => {
    const open = vi.fn(mock.openTextDocument);
    mock.openTextDocument = open;
    const result = await bridge().execute("get_diagnostics", { file: "../outside.ts" });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("LSP_PROVIDER_ERROR");
      expect(result.error.message).toContain("escapes the workspace root");
    }
    expect(open).not.toHaveBeenCalled();
  });

  it("answers LSP_CANCELLED for an already-aborted signal", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await bridge().execute(
      "get_diagnostics",
      { file: "src/a.ts" },
      controller.signal,
    );
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe("LSP_CANCELLED");
  });
});
