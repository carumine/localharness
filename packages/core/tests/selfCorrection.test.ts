import { describe, expect, it, vi } from "vitest";
import type { ToolCallRequest, ToolOutcome, ToolSpec } from "@localharness/protocol";
import {
  LspSelfCorrection,
  type DiagnosticReader,
  type DiagnosticSnapshot,
  type SelfCorrectionConfig,
} from "../src/selfCorrection.js";

const config: SelfCorrectionConfig = {
  enabled: true,
  settleMs: 0,
  maxAttempts: 2,
  maxDiagnostics: 20,
};
const mutating: ToolSpec = {
  name: "edit_file",
  description: "edit",
  parameters: { type: "object", properties: {} },
  readonly: false,
};
const readonly: ToolSpec = { ...mutating, readonly: true };

function diagnostic(message: string, line = 0): DiagnosticSnapshot["diagnostics"][number] {
  return {
    message,
    range: {
      start: { line, character: 1 },
      end: { line, character: 4 },
    },
    source: "ts",
    code: 2322,
  };
}

function request(
  name = "edit_file",
  arguments_: Record<string, unknown> = {
    path: "src/a.ts",
    old_string: "old",
    new_string: "new",
  },
): ToolCallRequest {
  return { callId: "c1", name, arguments: arguments_ };
}

function success(
  path = "src/a.ts",
  operation: "create" | "update" | "move" | "delete" = "update",
): ToolOutcome {
  return {
    status: "succeeded",
    observations: [],
    changedPaths: [{ path, expectedKind: "file", operation }],
    verification: { status: "success", details: "ok" },
  };
}

function sequence(...snapshots: DiagnosticSnapshot[]): DiagnosticReader {
  let index = 0;
  return vi.fn(async () => snapshots[index++] ?? snapshots.at(-1)!);
}

describe("LspSelfCorrection", () => {
  it("reports only error diagnostics introduced by the mutation", async () => {
    const oldError = diagnostic("already broken", 1);
    const newError = diagnostic("new type error", 4);
    const reader = sequence(
      { state: "available", diagnostics: [oldError] },
      { state: "available", diagnostics: [oldError, newError] },
    );
    const controller = new LspSelfCorrection(reader, config);

    const prepared = await controller.prepare(request(), mutating);
    const result = await controller.inspect(request(), mutating, success(), prepared);

    expect(result).toMatchObject({ status: "errors", attempt: 1, maxAttempts: 2 });
    expect(result?.diagnostics).toEqual([
      { file: "src/a.ts", severity: "error", ...newError },
    ]);
    expect(result?.message).toContain("Automatic correction 1/2");
    expect(result?.message).toContain("src/a.ts:5:2");
    expect(result?.message).not.toContain("already broken");
  });

  it("returns clean when the post-change errors all existed in the baseline", async () => {
    const existing = diagnostic("existing");
    const controller = new LspSelfCorrection(
      sequence(
        { state: "available", diagnostics: [existing] },
        { state: "available", diagnostics: [existing] },
      ),
      config,
    );
    const prepared = await controller.prepare(request(), mutating);
    const result = await controller.inspect(request(), mutating, success(), prepared);
    expect(result).toMatchObject({ status: "clean", diagnostics: [] });
    expect(result).not.toHaveProperty("message");
  });

  it("uses an empty baseline for a newly created file", async () => {
    const reader = sequence(
      { state: "unavailable", diagnostics: [], detail: "ENOENT" },
      { state: "available", diagnostics: [diagnostic("parse error")] },
    );
    const controller = new LspSelfCorrection(reader, config);
    const create = request("write_file", { path: "src/new.ts", content: "export {};\n" });
    const prepared = await controller.prepare(create, mutating);
    const result = await controller.inspect(
      create,
      mutating,
      success("src/new.ts", "create"),
      prepared,
    );
    // A failed pre-read is expected for a file that did not exist yet and is
    // treated as an empty baseline after a verified create.
    expect(result?.status).toBe("errors");
  });

  it("never checks readonly tools, failed mutations or deleted files", async () => {
    const reader = vi.fn<DiagnosticReader>(async () => ({
      state: "available",
      diagnostics: [],
    }));
    const controller = new LspSelfCorrection(reader, config);
    expect(await controller.prepare(request(), readonly)).toBeUndefined();
    expect(await controller.inspect(request(), readonly, success(), undefined)).toBeUndefined();
    expect(
      await controller.inspect(
        request(),
        mutating,
        { status: "failed", observations: [], changedPaths: [], error: { code: "E", message: "x" } },
        undefined,
      ),
    ).toBeUndefined();
    expect(
      await controller.inspect(request(), mutating, success("src/a.ts", "delete"), undefined),
    ).toMatchObject({ status: "skipped" });
    expect(reader).not.toHaveBeenCalled();
  });

  it("reports unavailable instead of inventing a regression without a baseline", async () => {
    const controller = new LspSelfCorrection(
      sequence({ state: "available", diagnostics: [diagnostic("unknown history")] }),
      config,
    );
    const result = await controller.inspect(
      request("write_file", { path: "origin.ts", content: "new" }),
      { ...mutating, name: "write_file" },
      success("other.ts", "update"),
      { baselines: new Map(), candidateFiles: ["origin.ts"] },
    );
    expect(result).toMatchObject({ status: "unavailable", diagnostics: [] });
  });

  it("bounds the findings it reports to maxDiagnostics, first ones first", async () => {
    const bounded = new LspSelfCorrection(
      sequence(
        { state: "available", diagnostics: [] },
        { state: "available", diagnostics: [diagnostic("one"), diagnostic("two", 2)] },
      ),
      { ...config, maxDiagnostics: 1 },
    );
    const apply = request("edit_file", { path: "a.ts", old_string: "a", new_string: "A" });
    const spec = mutating;
    const prepared = await bounded.prepare(apply, spec);
    const result = await bounded.inspect(apply, spec, success("a.ts"), prepared);
    expect(result?.diagnostics).toHaveLength(1);
    expect(result?.diagnostics[0]?.message).toBe("one");
  });

  it("catches reader exceptions and degrades to unavailable", async () => {
    const controller = new LspSelfCorrection(
      vi.fn(async () => {
        throw new Error("provider crashed");
      }),
      config,
    );
    const prepared = await controller.prepare(request(), mutating);
    const result = await controller.inspect(request(), mutating, success(), prepared);
    expect(result).toMatchObject({ status: "unavailable", diagnostics: [] });
  });

  it("caps correction prompts and emits an explicit exhaustion message", async () => {
    const controller = new LspSelfCorrection(
      vi.fn(async () => ({ state: "available" as const, diagnostics: [diagnostic("new")] })),
      { ...config, maxAttempts: 2 },
    );
    const prepared = { baselines: new Map([["src/a.ts", { state: "available" as const, signatures: new Set<string>() }]]), candidateFiles: ["src/a.ts"] };

    const first = await controller.inspect(request(), mutating, success(), prepared);
    const second = await controller.inspect(request(), mutating, success(), prepared);
    const third = await controller.inspect(request(), mutating, success(), prepared);
    expect(first?.message).toContain("1/2");
    expect(second?.message).toContain("2/2");
    expect(third).toMatchObject({ attempt: 3, maxAttempts: 2 });
    expect(third?.message).toContain("budget (2) is exhausted");

    controller.beginTurn();
    const reset = await controller.inspect(request(), mutating, success(), prepared);
    expect(reset?.attempt).toBe(1);
  });

  // The two single-file tools name their file in `path`; an edit made through
  // them is checked exactly as one made through a patch.
  it.each([
    ["edit_file", { path: "src/a.ts", old_string: "old", new_string: "new" }],
    ["write_file", { path: "src/a.ts", content: "new" }],
  ])("checks a file changed through %s", async (name, args) => {
    const newError = diagnostic("new type error", 4);
    const reader = sequence(
      { state: "available", diagnostics: [] },
      { state: "available", diagnostics: [newError] },
    );
    const controller = new LspSelfCorrection(reader, config);
    const spec = { ...mutating, name };

    const prepared = await controller.prepare(request(name, args), spec);
    expect(prepared?.candidateFiles).toEqual(["src/a.ts"]);
    const result = await controller.inspect(request(name, args), spec, success(), prepared);

    expect(result).toMatchObject({ status: "errors", attempt: 1 });
    expect(result?.diagnostics[0]).toMatchObject({ file: "src/a.ts", message: "new type error" });
  });

  it("can be disabled without reading providers", async () => {
    const reader = vi.fn<DiagnosticReader>();
    const controller = new LspSelfCorrection(reader, { ...config, enabled: false });
    expect(await controller.prepare(request(), mutating)).toBeUndefined();
    expect(await controller.inspect(request(), mutating, success(), undefined)).toBeUndefined();
    expect(reader).not.toHaveBeenCalled();
  });
});
