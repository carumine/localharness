import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LspRenameFileEdit } from "@localharness/lsp-bridge";
import { MockLspBridge } from "@localharness/lsp-bridge/testing";
import { describe, expect, it } from "vitest";
import { createLspTools } from "../src/lsp/tools.js";
import { renameSymbolTool } from "../src/lsp/renameSymbol.js";

const hash = (text: string): string =>
  createHash("sha256").update(text, "utf8").digest("hex");

async function fixture(): Promise<{
  workspace: string;
  first: string;
  second: string;
}> {
  const workspace = await mkdtemp(join(tmpdir(), "localharness-rename-"));
  const first = "const café = 1;\r\nconsole.log(café);\r\n";
  const second = "export { café };\n";
  await writeFile(join(workspace, "first.ts"), first, "utf8");
  await writeFile(join(workspace, "second.ts"), second, "utf8");
  return { workspace, first, second };
}

function filePlan(
  file: string,
  content: string,
  edits: LspRenameFileEdit["edits"],
): LspRenameFileEdit {
  return {
    file,
    beforeSha256: hash(content),
    documentVersion: 1,
    edits,
  };
}

describe("renameSymbolTool", () => {
  it("applies a CRLF/UTF-16 multi-file provider plan and exposes review baselines", async () => {
    const { workspace, first, second } = await fixture();
    const bridge = new MockLspBridge(undefined, async () => ({
      success: true,
      operation: "rename_symbol",
      data: {
        totalEdits: 3,
        files: [
          filePlan("first.ts", first, [
            {
              range: {
                start: { line: 0, character: 6 },
                end: { line: 0, character: 10 },
              },
              newText: "drink",
            },
            {
              range: {
                start: { line: 1, character: 12 },
                end: { line: 1, character: 16 },
              },
              newText: "drink",
            },
          ]),
          filePlan("second.ts", second, [
            {
              range: {
                start: { line: 0, character: 9 },
                end: { line: 0, character: 13 },
              },
              newText: "drink",
            },
          ]),
        ],
      },
    }));
    const tool = renameSymbolTool(workspace, bridge);
    const args = {
      file: "first.ts",
      line: 0,
      character: 7,
      new_name: "drink",
    };
    const raw = await tool.execute(args);

    expect(raw.error).toBeUndefined();
    expect(await readFile(join(workspace, "first.ts"), "utf8")).toBe(
      "const drink = 1;\r\nconsole.log(drink);\r\n",
    );
    expect(await readFile(join(workspace, "second.ts"), "utf8")).toBe(
      "export { drink };\n",
    );
    expect(await tool.verify(args, raw)).toMatchObject({ status: "success" });
    expect(raw.verificationHint?.reviewSnapshots).toMatchObject([
      { path: "first.ts", beforeContent: first, beforeSha256: hash(first) },
      { path: "second.ts", beforeContent: second, beforeSha256: hash(second) },
    ]);
  });

  it("writes nothing when any provider baseline hash is stale", async () => {
    const { workspace, first, second } = await fixture();
    const bridge = new MockLspBridge(undefined, async () => ({
      success: true,
      operation: "rename_symbol",
      data: {
        totalEdits: 2,
        files: [
          filePlan("first.ts", first, [
            {
              range: {
                start: { line: 0, character: 6 },
                end: { line: 0, character: 10 },
              },
              newText: "drink",
            },
          ]),
          {
            ...filePlan("second.ts", second, [
              {
                range: {
                  start: { line: 0, character: 9 },
                  end: { line: 0, character: 13 },
                },
                newText: "drink",
              },
            ]),
            beforeSha256: "0".repeat(64),
          },
        ],
      },
    }));
    const raw = await renameSymbolTool(workspace, bridge).execute({
      file: "first.ts",
      line: 0,
      character: 7,
      new_name: "drink",
    });

    expect(raw.error?.code).toBe("LSP_SOURCE_CHANGED");
    expect(await readFile(join(workspace, "first.ts"), "utf8")).toBe(first);
    expect(await readFile(join(workspace, "second.ts"), "utf8")).toBe(second);
  });

  it("rejects overlapping provider edits before writing", async () => {
    const { workspace, first } = await fixture();
    const bridge = new MockLspBridge(undefined, async () => ({
      success: true,
      operation: "rename_symbol",
      data: {
        totalEdits: 2,
        files: [
          filePlan("first.ts", first, [
            {
              range: {
                start: { line: 0, character: 6 },
                end: { line: 0, character: 10 },
              },
              newText: "drink",
            },
            {
              range: {
                start: { line: 0, character: 8 },
                end: { line: 0, character: 11 },
              },
              newText: "drink",
            },
          ]),
        ],
      },
    }));
    const raw = await renameSymbolTool(workspace, bridge).execute({
      file: "first.ts",
      line: 0,
      character: 7,
      new_name: "drink",
    });

    expect(raw.error?.code).toBe("LSP_PROTOCOL_ERROR");
    expect(await readFile(join(workspace, "first.ts"), "utf8")).toBe(first);
  });

  it("registers rename only when the host bridge advertises it", async () => {
    const { workspace } = await fixture();
    const execute = new MockLspBridge().execute.bind(new MockLspBridge());
    const withoutRename = createLspTools(workspace, { execute });
    expect(withoutRename.some((tool) => tool.spec.name === "rename_symbol")).toBe(
      false,
    );
    expect(
      createLspTools(workspace, new MockLspBridge()).some(
        (tool) => tool.spec.name === "rename_symbol",
      ),
    ).toBe(true);
  });
});
