import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LspListResult, LspLocation, LspSymbol } from "@localharness/lsp-bridge";
import { VsCodeLspBridge } from "../src/lsp/vscodeLspBridge.js";
import {
  DocumentSymbol,
  fakeDocument,
  fireDiagnostics,
  Location,
  MarkdownString,
  mock,
  Position,
  Range,
  resetMock,
  resetWindowStub,
  SymbolInformation,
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

describe("VsCodeLspBridge", () => {
  it("prepares a confined multi-file rename from clean provider documents", async () => {
    const sourceUri = wsUri("src/a.ts");
    const targetUri = wsUri("src/b.ts");
    const source = fakeDocument(sourceUri, 4, "const café = 1;\n");
    const target = fakeDocument(targetUri, 7, "export { café };\n");
    mock.openTextDocument = async (uri) =>
      uri.fsPath === targetUri.fsPath ? target : source;
    mock.executeCommand = vi.fn(async () => ({
      size: 2,
      entries: () => [
        [sourceUri, [{ range: new Range(new Position(0, 6), new Position(0, 10)), newText: "drink" }]],
        [targetUri, [{ range: new Range(new Position(0, 9), new Position(0, 13)), newText: "drink" }]],
      ],
    }));

    const result = await bridge().prepareRename({
      file: "src/a.ts",
      line: 0,
      character: 7,
      new_name: "drink",
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toMatchObject({
        totalEdits: 2,
        files: [
          {
            file: "src/a.ts",
            documentVersion: 4,
            beforeSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
          },
          {
            file: "src/b.ts",
            documentVersion: 7,
            beforeSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
          },
        ],
      });
    }
    expect(mock.executeCommand).toHaveBeenCalledTimes(1);
    const [command, uri, calledPosition, newName] = vi.mocked(
      mock.executeCommand,
    ).mock.calls[0]!;
    expect(command).toBe("vscode.executeDocumentRenameProvider");
    expect(uri).toMatchObject({ scheme: "file", fsPath: sourceUri.fsPath });
    expect(calledPosition).toMatchObject({ line: 0, character: 7 });
    expect(newName).toBe("drink");
  });

  it("refuses rename when a provider target buffer is dirty", async () => {
    const sourceUri = wsUri("src/a.ts");
    const targetUri = wsUri("src/b.ts");
    const source = fakeDocument(sourceUri, 1, "const a = 1;\n");
    const target = fakeDocument(targetUri, 1, "export { a };\n");
    target.isDirty = true;
    mock.openTextDocument = async (uri) =>
      uri.fsPath === targetUri.fsPath ? target : source;
    mock.executeCommand = vi.fn(async () => ({
      size: 1,
      entries: () => [
        [targetUri, [{ range: new Range(new Position(0, 9), new Position(0, 10)), newText: "b" }]],
      ],
    }));

    const result = await bridge().prepareRename({
      file: "src/a.ts",
      line: 0,
      character: 6,
      new_name: "b",
    });
    expect(result).toMatchObject({
      success: false,
      error: { code: "LSP_RENAME_DIRTY_BUFFER" },
    });
  });

  it("rejects external and resource-operation rename plans", async () => {
    const source = fakeDocument(wsUri("src/a.ts"), 1, "const a = 1;\n");
    mock.openTextDocument = async () => source;
    mock.executeCommand = vi.fn(async () => ({
      size: 1,
      entries: () => [
        [Uri.file(resolve("/outside/a.ts")), [{ range: range(0), newText: "b" }]],
      ],
    }));
    const external = await bridge().prepareRename({
      file: "src/a.ts",
      line: 0,
      character: 6,
      new_name: "b",
    });
    expect(external).toMatchObject({
      success: false,
      error: { code: "LSP_RENAME_OUTSIDE_WORKSPACE" },
    });

    mock.executeCommand = vi.fn(async () => ({ size: 2, entries: () => [] }));
    const resource = await bridge().prepareRename({
      file: "src/a.ts",
      line: 0,
      character: 6,
      new_name: "b",
    });
    expect(resource).toMatchObject({
      success: false,
      error: { code: "LSP_RENAME_RESOURCE_OPERATION" },
    });
  });

  it("normalizes Location and LocationLink and omits external results", async () => {
    mock.executeCommand = vi.fn(async () => [
      new Location(wsUri("src/target.ts"), range(3)),
      {
        targetUri: wsUri("lib/linked.ts"),
        targetRange: range(0),
        // LocationLink must prefer the selection range over the full extent.
        targetSelectionRange: range(7),
      },
      new Location(Uri.file(resolve("/elsewhere/out.ts")), range(1)),
    ]);
    const result = await bridge().execute("get_definition", {
      file: "src/a.ts",
      line: 1,
      character: 2,
    });
    const data = successData<LspLocation>(result);
    expect(data.items).toEqual([
      { file: "src/target.ts", range: { start: { line: 3, character: 0 }, end: { line: 3, character: 10 } } },
      { file: "lib/linked.ts", range: { start: { line: 7, character: 0 }, end: { line: 7, character: 10 } } },
    ]);
    expect(data.omittedExternal).toBe(1);
    expect(data.total).toBe(3);
    expect(data.providerState).toBe("available");
    expect(data.documentVersion).toBe(1);
    expect(mock.executeCommand).toHaveBeenCalledWith(
      "vscode.executeDefinitionProvider",
      expect.objectContaining({ scheme: "file" }),
      expect.objectContaining({ line: 1, character: 2 }),
    );
  });

  it("reports providerState unknown when no provider answers", async () => {
    mock.executeCommand = vi.fn(async () => undefined);
    const result = await bridge().execute("get_definition", {
      file: "src/a.ts",
      line: 0,
      character: 0,
    });
    const data = successData<LspLocation>(result);
    expect(data.items).toEqual([]);
    expect(data.providerState).toBe("unknown");
  });

  it("flattens hierarchical document symbols with mapped kind names", async () => {
    const parent = new DocumentSymbol("Greeter", "", 4, range(0), range(0));
    parent.children = [new DocumentSymbol("hello", "(x) => x", 5, range(2), range(2))];
    mock.executeCommand = vi.fn(async () => [parent]);
    const result = await bridge().execute("get_symbols", { file: "src/a.ts" });
    const data = successData<LspSymbol>(result);
    expect(data.items.map((item) => [item.name, item.kind])).toEqual([
      ["Greeter", "Class"],
      ["hello", "Method"],
    ]);
    expect(data.items[1]).toMatchObject({
      detail: "(x) => x",
      location: { file: "src/a.ts" },
    });
  });

  it("maps workspace SymbolInformation with container detail and confinement", async () => {
    mock.executeCommand = vi.fn(async () => [
      new SymbolInformation("Greeter", 4, "greeting", new Location(wsUri("src/g.ts"), range(5))),
      new SymbolInformation("Leak", 4, "", new Location(Uri.file(resolve("/outside/leak.ts")), range(1))),
    ]);
    const result = await bridge().execute("get_workspace_symbols", { query: "Gree" });
    const data = successData<LspSymbol>(result);
    expect(data.items).toEqual([
      {
        name: "Greeter",
        kind: "Class",
        detail: "greeting",
        location: { file: "src/g.ts", range: { start: { line: 5, character: 0 }, end: { line: 5, character: 10 } } },
      },
    ]);
    expect(data.omittedExternal).toBe(1);
  });

  // A file the patch had just created used to be certified "clean". The
  // read came in the same instant as the open that makes the language service
  // look at a document nobody had open, so the collection was still empty —
  // and an empty collection was reported as an available, clean answer.
  describe("diagnostics of a document nobody had open", () => {
    const fast = (): VsCodeLspBridge =>
      new VsCodeLspBridge(WS, { diagnosticsWaitMs: 120, diagnosticsQuietMs: 20 });
    const error = { message: "Cannot find module './missing'", severity: 0, range: range(0) };

    it("waits for the provider instead of reading an empty collection", async () => {
      let published: unknown[] = [];
      mock.getDiagnostics = () => published;
      const pending = fast().execute("get_diagnostics", { file: "src/new.mock.ts" });
      // The syntax pass reports first, and has nothing to say.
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
      // Another file's diagnostics are not this file's.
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

  it("maps diagnostic severities and unwraps structured codes", async () => {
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
  });

  it("renders hover markdown, plain and fenced MarkedString parts", async () => {
    mock.executeCommand = vi.fn(async () => [
      {
        contents: [new MarkdownString("**sig**"), "plain", { language: "ts", value: "const x: 1" }],
        range: range(4),
      },
    ]);
    const result = await bridge().execute("get_hover", {
      file: "src/a.ts",
      line: 4,
      character: 1,
    });
    const data = successData<{ contents: string }>(result);
    expect(data.items[0]?.contents).toBe(
      "**sig**\n\nplain\n\n```ts\nconst x: 1\n```",
    );
  });

  it("fails with LSP_SOURCE_CHANGED when the buffer changes mid-request", async () => {
    let document: FakeTextDocument;
    mock.openTextDocument = async (uri) => (document = fakeDocument(uri, 7));
    mock.executeCommand = vi.fn(async () => {
      document.version += 1; // an edit lands while the provider is working
      return [];
    });
    const result = await bridge().execute("get_references", {
      file: "src/a.ts",
      line: 0,
      character: 0,
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("LSP_SOURCE_CHANGED");
      expect(result.error.message).toContain("7 -> 8");
    }
  });

  it("coalesces identical concurrent requests onto one provider call", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    mock.executeCommand = vi.fn(async () => {
      await gate;
      return [];
    });
    const shared = bridge();
    const args = { file: "src/a.ts", line: 1, character: 1 } as const;
    const first = shared.execute("get_definition", args);
    const second = shared.execute("get_definition", args);
    release();
    const [r1, r2] = await Promise.all([first, second]);
    expect(mock.executeCommand).toHaveBeenCalledTimes(1);
    expect(r1.success).toBe(true);
    expect(r2.success).toBe(true);
    // After settling, a new identical request starts a fresh provider call.
    await shared.execute("get_definition", args);
    expect(mock.executeCommand).toHaveBeenCalledTimes(2);
  });

  it("does not coalesce requests that differ in bounds", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    mock.executeCommand = vi.fn(async () => {
      await gate;
      return [];
    });
    const shared = bridge();
    const first = shared.execute("get_definition", { file: "src/a.ts", line: 1, character: 1, max_results: 5 });
    const second = shared.execute("get_definition", { file: "src/a.ts", line: 1, character: 1, max_results: 6 });
    release();
    await Promise.all([first, second]);
    expect(mock.executeCommand).toHaveBeenCalledTimes(2);
  });

  it("bounds results and reports truncation with the provider total", async () => {
    mock.executeCommand = vi.fn(async () => [
      new Location(wsUri("src/one.ts"), range(1)),
      new Location(wsUri("src/two.ts"), range(2)),
      new Location(wsUri("src/three.ts"), range(3)),
    ]);
    const result = await bridge().execute("get_references", {
      file: "src/a.ts",
      line: 0,
      character: 0,
      max_results: 2,
    });
    const data = successData<LspLocation>(result);
    expect(data.items).toHaveLength(2);
    expect(data.total).toBe(3);
    expect(data.truncated).toBe(true);
  });

  it("rejects a path escaping the workspace without touching providers", async () => {
    mock.executeCommand = vi.fn(async () => []);
    const result = await bridge().execute("get_definition", {
      file: "../outside.ts",
      line: 0,
      character: 0,
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("LSP_PROVIDER_ERROR");
      expect(result.error.message).toContain("escapes the workspace root");
    }
    expect(mock.executeCommand).not.toHaveBeenCalled();
  });

  it("rejects positions outside the document before calling providers", async () => {
    mock.openTextDocument = async (uri) => ({
      ...fakeDocument(uri),
      lineCount: 3,
    });
    mock.executeCommand = vi.fn(async () => []);
    const result = await bridge().execute("get_definition", {
      file: "src/a.ts",
      line: 99,
      character: 0,
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.message).toContain("outside document");
    }
    expect(mock.executeCommand).not.toHaveBeenCalled();
  });

  it("answers LSP_CANCELLED for an already-aborted signal", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await bridge().execute(
      "get_definition",
      { file: "src/a.ts", line: 0, character: 0 },
      controller.signal,
    );
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("LSP_CANCELLED");
    }
  });

  it("rejects an empty workspace-symbol query", async () => {
    const result = await bridge().execute("get_workspace_symbols", { query: "   " });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.message).toContain('"query"');
    }
  });
});
