/**
 * A file that imports a neighbour which is not there.
 *
 * A `documents.mock.ts` was created with three relative imports of
 * files that do not exist, the post-edit diagnostics said "clean", and it took
 * a three-minute build to learn what one `stat` knows at once.
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import type { RawExecution, WorkspaceWarning } from "@localharness/protocol";
import { diffChange } from "./support/diffPlan.js";
import { workspaceWarningRecheck } from "../src/editing/patch/recheck.js";
import { relativeSpecifiers } from "../src/editing/patch/unresolvedImports.js";

async function workspace(files: Record<string, string> = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "localharness-imports-"));
  for (const [path, content] of Object.entries(files)) {
    const absolute = join(root, path);
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, content, "utf8");
  }
  return root;
}

const addFile = (path: string, lines: string[]): string =>
  [`*** Add File: ${path}`, ...lines.map((line) => `+${line}`)].join("\n");

function unresolved(raw: RawExecution): WorkspaceWarning[] {
  return (raw.warnings ?? []).filter((warning) => warning.kind === "unresolved_imports");
}

describe("reading relative specifiers", () => {
  it("finds every way a module names a neighbour, and nothing else", () => {
    const found = relativeSpecifiers(
      [
        "import { a } from './a';",
        'import type { B } from "../models/b.model";',
        "export * from './barrel';",
        "import './side-effect.css';",
        "const lazy = () => import('./lazy.component');",
        "const legacy = require('./legacy.js');",
        "import { Injectable } from '@angular/core';",
        "import { env } from 'src/environments/environment';",
        "// import { gone } from './commented-out';",
        "/* import { old } from './block-comment'; */",
      ].join("\n"),
    );

    expect([...found].sort()).toEqual([
      "../models/b.model",
      "./a",
      "./barrel",
      "./lazy.component",
      "./legacy.js",
      "./side-effect.css",
    ]);
  });
});

describe("imports that resolve to nothing", () => {
  it("opens a blocking warning naming each missing import of a created file", async () => {
    const root = await workspace({
      "src/app/services/documents.service.ts": "export class DocumentsService {}\n",
    });
    const raw = await diffChange(root).execute({
      patch: addFile("src/app/mock/documents.mock.ts", [
        "import { Document } from '../models/document.model';",
        "import { DocumentStatus } from './document-status.enum';",
        "import { DocumentsService } from '../services/documents.service';",
        "import { DocumentType } from '../../shared/document-type';",
        "",
        "export const DOCUMENTS: Document[] = [];",
      ]),
    });

    expect(raw.error).toBeUndefined();
    const [warning] = unresolved(raw);
    expect(warning).toMatchObject({
      severity: "blocking",
      paths: ["src/app/mock/documents.mock.ts"],
    });
    // The one that exists is not reported.
    expect([...warning!.subjects].sort()).toEqual([
      "../../shared/document-type",
      "../models/document.model",
      "./document-status.enum",
    ]);
    const notice = raw.observations.find((observation) => observation.source === "notice");
    expect(notice?.message).toContain("now imports '../models/document.model'");
    expect(notice?.message).toContain("resolved from the folder of the file that writes it (src/app/mock/)");
  });

  it.each([
    ["an extension the import leaves out", { "src/model.ts": "export {};\n" }, "./model"],
    ["a declaration file", { "src/model.d.ts": "export {};\n" }, "./model"],
    ["a folder with an index", { "src/model/index.ts": "export {};\n" }, "./model"],
    ["the NodeNext .js spelling of a .ts file", { "src/model.ts": "export {};\n" }, "./model.js"],
    ["a platform-specific file", { "src/model.ios.tsx": "export {};\n" }, "./model"],
    ["a name that differs only in case", { "src/Model.ts": "export {};\n" }, "./model"],
    ["an asset imported with a query", { "src/logo.svg": "<svg/>\n" }, "./logo.svg?raw"],
  ])("is satisfied by %s", async (_label, files, specifier) => {
    const root = await workspace(files);
    const raw = await diffChange(root).execute({
      patch: addFile("src/user.ts", [`import x from '${specifier}';`, "export default x;"]),
    });

    expect(raw.error).toBeUndefined();
    expect(unresolved(raw)).toEqual([]);
  });

  it("does not take a differently named neighbour for the file asked for", async () => {
    const root = await workspace({ "src/doc.model.ts": "export {};\n" });
    const raw = await diffChange(root).execute({
      patch: addFile("src/user.ts", ["import { S } from './doc.service';", "export type T = S;"]),
    });

    expect(unresolved(raw)[0]?.subjects).toEqual(["./doc.service"]);
  });

  it("counts a file the same patch creates as present", async () => {
    const root = await workspace();
    const raw = await diffChange(root).execute({
      patch: [
        "*** Add File: src/user.ts",
        "+import { model } from './model';",
        "+export const user = model;",
        "*** Add File: src/model.ts",
        "+export const model = 1;",
      ].join("\n"),
    });

    expect(raw.error).toBeUndefined();
    expect(unresolved(raw)).toEqual([]);
  });

  it("leaves alone an import that was already dangling before the patch", async () => {
    const root = await workspace({
      "src/user.ts": "import { schema } from './generated/schema';\nexport const user = schema;\n",
    });
    const raw = await diffChange(root).execute({
      patch: [
        "*** Update File: src/user.ts",
        "@@",
        "-export const user = schema;",
        "+export const user = { schema };",
      ].join("\n"),
    });

    expect(raw.error).toBeUndefined();
    expect(unresolved(raw)).toEqual([]);
  });

  it("says nothing about files that are not modules", async () => {
    const root = await workspace();
    const raw = await diffChange(root).execute({
      patch: addFile("docs/notes.md", ["Write `import x from './missing'` to try it."]),
    });

    expect(unresolved(raw)).toEqual([]);
  });
});

describe("re-checking an unresolved import", () => {
  async function opened(root: string): Promise<WorkspaceWarning> {
    const raw = await diffChange(root).execute({
      patch: addFile("src/user.ts", ["import { model } from './model';", "export const user = model;"]),
    });
    const [warning] = unresolved(raw);
    expect(warning).toBeDefined();
    return warning!;
  }

  it("stays open while nothing answers the import", async () => {
    const root = await workspace();
    const warning = await opened(root);

    expect(await workspaceWarningRecheck(root)([warning])).toEqual([warning.id]);
  });

  it("closes when the missing file appears", async () => {
    const root = await workspace();
    const warning = await opened(root);
    await writeFile(join(root, "src/model.ts"), "export const model = 1;\n", "utf8");

    expect(await workspaceWarningRecheck(root)([warning])).toEqual([]);
  });

  it("closes when the import is corrected", async () => {
    const root = await workspace({ "src/models/model.ts": "export const model = 1;\n" });
    const warning = await opened(root);
    await writeFile(
      join(root, "src/user.ts"),
      "import { model } from './models/model';\nexport const user = model;\n",
      "utf8",
    );

    expect(await workspaceWarningRecheck(root)([warning])).toEqual([]);
  });

  it("closes when the importing file itself is removed", async () => {
    const root = await workspace();
    const warning = await opened(root);
    await rm(join(root, "src/user.ts"));

    expect(await workspaceWarningRecheck(root)([warning])).toEqual([]);
  });
});
