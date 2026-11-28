import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LspBridge, LspOperation } from "@localharness/lsp-bridge";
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

const range = {
  start: { line: 0, character: 0 },
  end: { line: 0, character: 6 },
};

async function fixture(): Promise<{ workspace: string; file: string }> {
  const workspace = await mkdtemp(join(tmpdir(), "localharness-impact-"));
  await writeFile(join(workspace, "dep.ts"), "export const dep = 1;\n", "utf8");
  await writeFile(
    join(workspace, "main.ts"),
    'import { dep } from "./dep.js";\nexport const answer = dep + 41;\n',
    "utf8",
  );
  await writeFile(
    join(workspace, "consumer.ts"),
    'import { answer } from "./main.js";\nconsole.log(answer);\n',
    "utf8",
  );
  return { workspace, file: "main.ts" };
}

function dataFor(operation: LspOperation): Record<string, unknown> {
  const base = {
    total: operation === "get_references" ? 2 : 1,
    omittedExternal: 0,
    truncated: false,
    providerState: "available" as const,
    documentVersion: 3,
  };
  if (operation === "get_diagnostics") {
    return {
      ...base,
      items: [{ message: "example warning", severity: "warning", range }],
    };
  }
  if (operation === "get_hover") {
    return { ...base, items: [{ contents: "const answer: number", range }] };
  }
  return {
    ...base,
    items: operation === "get_references"
      ? [{ file: "main.ts", range }, { file: "consumer.ts", range }]
      : [{ file: "main.ts", range }],
  };
}

describe("analyze_change", () => {
  it("composes dependencies, diagnostics and symbol impact into one verified snapshot", async () => {
    const { workspace, file } = await fixture();
    const execute = vi.fn<LspBridge["execute"]>(async (operation) => ({
      success: true,
      operation,
      data: dataFor(operation) as never,
    }));
    const tool = createLspTools(workspace, { execute }).find(
      (candidate) => candidate.spec.name === "analyze_change",
    )!;
    const args = { file, line: 1, character: 13, max_results: 10 };
    const raw = await tool.execute(args);

    expect(raw.error).toBeUndefined();
    const result = JSON.parse(raw.observations[0]!.message);
    expect(result.summary).toMatchObject({
      imports: { internal: 1, external: 0, unresolved: 0 },
      importersReturned: 1,
      diagnostics: 1,
      definitions: 1,
      references: 2,
      implementations: 1,
      typeDefinitions: 1,
      relatedDiagnostics: { filesScanned: 1, errors: 0, warnings: 1, unavailable: 0 },
      providerUnknown: false,
      partial: false,
    });
    expect(result.sections.dependencies.data.importedBy).toEqual(["consumer.ts"]);
    expect(result.sections.hover.data.items[0].contents).toContain("answer: number");
    expect(execute).toHaveBeenCalledTimes(7);
    expect((await tool.verify(args, raw)).status).toBe("success");
  });

  it("keeps file-only impact cheap and does not request position providers", async () => {
    const { workspace, file } = await fixture();
    const execute = vi.fn<LspBridge["execute"]>(async (operation) => ({
      success: true,
      operation,
      data: dataFor(operation) as never,
    }));
    const tool = createLspTools(workspace, { execute }).at(-1)!;
    const raw = await tool.execute({ file });
    const result = JSON.parse(raw.observations[0]!.message);

    expect(Object.keys(result.sections)).toEqual([
      "dependencies",
      "diagnostics",
      "relatedDiagnostics",
    ]);
    expect(result.sections.relatedDiagnostics.data).toMatchObject({
      totalCandidates: 1,
      scanned: 1,
      failed: 0,
      truncated: false,
    });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenCalledWith(
      "get_diagnostics",
      { file, max_results: 20 },
      expect.any(AbortSignal),
    );
  });

  it("reports a failed provider section as partial evidence without hiding verified data", async () => {
    const { workspace, file } = await fixture();
    const bridge = new MockLspBridge((operation) => operation === "get_references"
      ? {
          success: false,
          operation,
          error: { code: "LSP_UNAVAILABLE", message: "provider is warming up" },
        }
      : {
          success: true,
          operation,
          data: dataFor(operation) as never,
        });
    const tool = createLspTools(workspace, bridge).at(-1)!;
    const args = { file, line: 1, character: 13 };
    const raw = await tool.execute(args);
    const result = JSON.parse(raw.observations[0]!.message);

    expect(raw.error).toBeUndefined();
    expect(result.summary.partial).toBe(true);
    expect(result.sections.references).toMatchObject({
      status: "error",
      error: { code: "LSP_UNAVAILABLE" },
    });
    expect(result.caveats.join("\n")).toContain("provider is warming up");
    expect((await tool.verify(args, raw)).status).toBe("success");
  });

  it("fails verification if the source changes after the snapshot", async () => {
    const { workspace, file } = await fixture();
    const tool = createLspTools(workspace, new MockLspBridge()).at(-1)!;
    const args = { file };
    const raw = await tool.execute(args);
    await writeFile(join(workspace, file), "export const changed = true;\n", "utf8");

    const verification = await tool.verify(args, raw);
    expect(verification.status).toBe("failure");
    expect(verification.details).toContain("source changed");
  });

  it("rejects incomplete positions and escaping paths before bridge execution", async () => {
    const { workspace, file } = await fixture();
    const execute: LspBridge["execute"] = vi.fn();
    const tool = createLspTools(workspace, { execute }).at(-1)!;

    expect((await tool.execute({ file, line: 1 })).error?.code).toBe("INVALID_ARGS");
    expect((await tool.execute({ file: "../outside.ts" })).error?.code).toBe(
      "PATH_OUTSIDE_WORKSPACE",
    );
    expect(execute).not.toHaveBeenCalled();
  });
});
