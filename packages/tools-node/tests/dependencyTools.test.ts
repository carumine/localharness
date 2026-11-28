import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { dependencyTool } from "../src/analysis/dependencyTools.js";

async function fixture(): Promise<string> {
  const workspace = await mkdtemp(join(tmpdir(), "localharness-deps-"));
  await mkdir(join(workspace, "src", "util"), { recursive: true });
  await writeFile(
    join(workspace, "src", "app.ts"),
    [
      'import { helper } from "./util/helper";',
      'import type { Config } from "./config";',
      'import { readFile } from "node:fs/promises";',
      'import express from "express";',
      'const lazy = await import("./util/lazy");',
      'import "./side-effect-missing";',
    ].join("\n"),
    "utf8",
  );
  await writeFile(join(workspace, "src", "util", "helper.ts"), "export const helper = 1;", "utf8");
  await writeFile(join(workspace, "src", "util", "lazy.ts"), "export default 2;", "utf8");
  await writeFile(join(workspace, "src", "config.ts"), "export interface Config {}", "utf8");
  await writeFile(
    join(workspace, "src", "consumer.ts"),
    'import { helper } from "./util/helper";',
    "utf8",
  );
  return workspace;
}

describe("dependencyTool", () => {
  it("classifies internal, external and unresolved imports", async () => {
    const workspace = await fixture();
    const tool = dependencyTool(workspace);
    const args = { file: "src/app.ts", include_importers: false };
    const raw = await tool.execute(args);
    expect(raw.error).toBeUndefined();
    const result = JSON.parse(raw.observations[0]!.message);
    const byKind = Object.fromEntries(
      result.imports.map((entry: { specifier: string }) => [
        entry.specifier,
        entry,
      ]),
    );
    expect(byKind["./util/helper"]).toMatchObject({
      kind: "internal",
      resolved: "src/util/helper.ts",
    });
    expect(byKind["./config"]).toMatchObject({ kind: "internal", resolved: "src/config.ts" });
    expect(byKind["./util/lazy"]).toMatchObject({ kind: "internal" });
    expect(byKind["node:fs/promises"]).toMatchObject({ kind: "external" });
    expect(byKind.express).toMatchObject({ kind: "external" });
    expect(byKind["./side-effect-missing"]).toMatchObject({ kind: "unresolved" });
    expect((await tool.verify!(args, raw)).status).toBe("success");
  });

  it("finds workspace files importing the target (blast radius)", async () => {
    const workspace = await fixture();
    const raw = await dependencyTool(workspace).execute({
      file: "src/util/helper.ts",
      include_importers: true,
    });
    expect(raw.error).toBeUndefined();
    const result = JSON.parse(raw.observations[0]!.message);
    expect(result.importedBy.sort()).toEqual(["src/app.ts", "src/consumer.ts"]);
  });

  it("resolves python relative and absolute module imports", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "localharness-deps-py-"));
    await mkdir(join(workspace, "pkg"), { recursive: true });
    await writeFile(join(workspace, "pkg", "__init__.py"), "", "utf8");
    await writeFile(join(workspace, "pkg", "core.py"), "VALUE = 1\n", "utf8");
    await writeFile(
      join(workspace, "pkg", "api.py"),
      "from .core import VALUE\nimport os, pkg.core\n",
      "utf8",
    );
    const raw = await dependencyTool(workspace).execute({
      file: "pkg/api.py",
      include_importers: false,
    });
    const result = JSON.parse(raw.observations[0]!.message);
    const byKind = Object.fromEntries(
      result.imports.map((entry: { specifier: string }) => [entry.specifier, entry]),
    );
    expect(byKind[".core"]).toMatchObject({ kind: "internal", resolved: "pkg/core.py" });
    expect(byKind.os).toMatchObject({ kind: "external" });
    expect(byKind["pkg.core"]).toMatchObject({ kind: "internal", resolved: "pkg/core.py" });
  });

  it("resolves NodeNext emitted-extension imports to their TS sources", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "localharness-deps-nodenext-"));
    await mkdir(join(workspace, "src"), { recursive: true });
    await writeFile(join(workspace, "src", "common.ts"), "export const x = 1;", "utf8");
    await writeFile(
      join(workspace, "src", "user.ts"),
      'import { x } from "./common.js";',
      "utf8",
    );
    const forward = await dependencyTool(workspace).execute({
      file: "src/user.ts",
      include_importers: false,
    });
    const result = JSON.parse(forward.observations[0]!.message);
    expect(result.imports[0]).toMatchObject({
      specifier: "./common.js",
      kind: "internal",
      resolved: "src/common.ts",
    });
    const reverse = await dependencyTool(workspace).execute({
      file: "src/common.ts",
      include_importers: true,
    });
    expect(JSON.parse(reverse.observations[0]!.message).importedBy).toEqual(["src/user.ts"]);
  });

  it("confines the target path", async () => {
    const workspace = await fixture();
    const raw = await dependencyTool(workspace).execute({ file: "../outside.ts" });
    expect(raw.error?.code).toBe("PATH_OUTSIDE_WORKSPACE");
  });

  it("refuses a language it cannot read with the list of those it can", async () => {
    const workspace = await fixture();
    await writeFile(join(workspace, "start-qwen.ps1"), ". ./common.ps1\n", "utf8");
    const raw = await dependencyTool(workspace).execute({ file: "start-qwen.ps1" });
    expect(raw.error?.code).toBe("INVALID_ARGS");
    expect(raw.error?.message).toContain("start-qwen.ps1 is not one of them");
    expect(raw.error?.message).toContain(".ts, .tsx");
    expect(raw.error?.message).toContain(".py");
    expect(raw.error?.message).toContain("search_text");
  });
});
