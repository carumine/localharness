/**
 * The other half of a warning: asking the detector, later, whether it still
 * holds. Opening one was never the hard part — closing one honestly is, and
 * these tests pin the two directions that matter: a real repair closes it, and
 * everything else does not.
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import type { WorkspaceWarning } from "@localharness/protocol";
import { diffChange } from "./support/diffPlan.js";
import { workspaceWarningRecheck } from "../src/editing/patch/recheck.js";

async function workspace(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "localharness-recheck-"));
  for (const [path, content] of Object.entries(files)) {
    const absolute = join(root, path);
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, content, "utf8");
  }
  return root;
}

/** The menu a benchmark workspace ships: its route segments are Italian. */
const MENU = [
  "export class AdiHomeComponent {",
  "  items = [",
  "    { id: 'piani', command: () => this.router.navigate(['piani']) },",
  "    { id: 'accessi', command: () => this.router.navigate(['accessi']) },",
  "  ];",
  "}",
  "",
].join("\n");

const ROUTES_STUB = [
  "import { Routes } from '@angular/router';",
  "",
  "export const routes: Routes = [];",
  "",
].join("\n");

const routesPatch = (first: string, second: string): string =>
  `*** Update File: src/app/routes.ts
@@
-export const routes: Routes = [];
+export const routes: Routes = [
+  { path: '', component: AdiHomeComponent, children: [
+    { path: '${first}', children: planRoutes },
+    { path: '${second}', children: accessRoutes },
+  ] },
+];`;

/** Rewrite the route file the way a correct second attempt would. */
async function rewriteRoutes(root: string, first: string, second: string): Promise<void> {
  await writeFile(
    join(root, "src/app/routes.ts"),
    [
      "import { Routes } from '@angular/router';",
      "",
      "export const routes: Routes = [",
      "  { path: '', component: AdiHomeComponent, children: [",
      `    { path: '${first}', children: planRoutes },`,
      `    { path: '${second}', children: accessRoutes },`,
      "  ] },",
      "];",
      "",
    ].join("\n"),
    "utf8",
  );
}

describe("dangling routes, re-checked", () => {
  it("keeps the warning open while the segments are still undefined", async () => {
    const root = await workspace({
      "src/app/routes.ts": ROUTES_STUB,
      "src/app/features/home/home.component.ts": MENU,
    });
    const raw = await diffChange(root).execute({ patch: routesPatch("plans", "access") });
    const warnings = raw.warnings ?? [];
    expect(warnings.map((warning) => warning.kind)).toContain("dangling_routes");

    const recheck = workspaceWarningRecheck(root);
    expect(await recheck(warnings)).toEqual(warnings.map((warning) => warning.id));
    await rm(root, { recursive: true, force: true });
  });

  it("closes it once the routes carry the names the app already calls", async () => {
    const root = await workspace({
      "src/app/routes.ts": ROUTES_STUB,
      "src/app/features/home/home.component.ts": MENU,
    });
    const raw = await diffChange(root).execute({ patch: routesPatch("plans", "access") });
    const warnings = raw.warnings ?? [];
    expect(warnings).toHaveLength(1);

    await rewriteRoutes(root, "piani", "accessi");

    expect(await workspaceWarningRecheck(root)(warnings)).toEqual([]);
    await rm(root, { recursive: true, force: true });
  });

  it("stays open when only one of the two segments was repaired", async () => {
    // Half a fix is not a fix: the menu entry for the other one still leads
    // nowhere, and the warning names both.
    const root = await workspace({
      "src/app/routes.ts": ROUTES_STUB,
      "src/app/features/home/home.component.ts": MENU,
    });
    const raw = await diffChange(root).execute({ patch: routesPatch("plans", "access") });
    const warnings = raw.warnings ?? [];

    await rewriteRoutes(root, "piani", "access");

    expect(await workspaceWarningRecheck(root)(warnings)).toHaveLength(1);
    await rm(root, { recursive: true, force: true });
  });

  it("answers 'still there' when the workspace can no longer be read", async () => {
    const root = await workspace({
      "src/app/routes.ts": ROUTES_STUB,
      "src/app/features/home/home.component.ts": MENU,
    });
    const raw = await diffChange(root).execute({ patch: routesPatch("plans", "access") });
    const warnings = raw.warnings ?? [];
    await rm(root, { recursive: true, force: true });

    // A check that could not look must never be the reason a defect is
    // declared repaired.
    expect(await workspaceWarningRecheck(root)(warnings)).toHaveLength(1);
  });
});

describe("vanished calls, re-checked", () => {
  const before = [
    "class Repo {",
    "  archive(id) {",
    "    return this.markCancelled(id);",
    "  }",
    "}",
    "",
  ].join("\n");

  const removeCall = `*** Update File: src/repo.js
@@
-    return this.markCancelled(id);
+    return this.hardDelete(id);`;

  it("closes once the removed call is back in the file", async () => {
    const root = await workspace({ "src/repo.js": before });
    const raw = await diffChange(root).execute({ patch: removeCall });
    const warnings = (raw.warnings ?? []).filter(
      (warning) => warning.kind === "vanished_calls",
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.subjects).toContain("markCancelled");
    expect(warnings[0]?.severity).toBe("advisory");

    expect(await workspaceWarningRecheck(root)(warnings)).toHaveLength(1);

    await writeFile(join(root, "src/repo.js"), before, "utf8");
    expect(await workspaceWarningRecheck(root)(warnings)).toEqual([]);
    await rm(root, { recursive: true, force: true });
  });
});

describe("half-done rename, re-checked", () => {
  /** Two methods, one taking `id` and one taking `orderId`: the regression shape. */
  const JAVA = [
    "class D {",
    "    private final Service service;",
    "",
    "    public void del(Integer id) {",
    "        service.findById(id.longValue());",
    "    }",
    "",
    "    public void get(Integer orderId, Integer itemId) {",
    "        service.findFirst(itemId.longValue(), orderId.longValue());",
    "    }",
    "}",
    "",
  ].join("\n");
  it("answers 'still there' when the file no longer parses", async () => {
    const root = await workspace({ "D.java": JAVA });
    const raw = await diffChange(root).execute({
      patch: `*** Update File: D.java
@@
     public void del(Integer id) {
-        service.findById(id.longValue());
+        service.findById(orderId.longValue());
     }`,
    });
    const warnings = (raw.warnings ?? []).filter(
      (warning) => warning.kind === "half_done_rename",
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.subjects).toContain("del:orderId");

    // Write broken syntax to simulate a shell write that bypasses the
    // syntactic gate of the transaction — tree-sitter will reject this file.
    await writeFile(
      join(root, "D.java"),
      "class D { public void del(Integer id) { service.findById(orderId.longValue();",
      "utf8",
    );

    // The re-check must keep the warning open: parser failure is not proof
    // that the defect was repaired.
    expect(await workspaceWarningRecheck(root)(warnings)).toHaveLength(1);
    await rm(root, { recursive: true, force: true });
  });

  it("closes when the signature is brought in line with the body", async () => {
    const root = await workspace({ "D.java": JAVA });
    const raw = await diffChange(root).execute({
      patch: `*** Update File: D.java
@@
     public void del(Integer id) {
-        service.findById(id.longValue());
+        service.findById(orderId.longValue());
     }`,
    });
    const warnings = (raw.warnings ?? []).filter(
      (warning) => warning.kind === "half_done_rename",
    );
    expect(warnings).toHaveLength(1);
    // Advisory now (it was "blocking", against the rule's own header):
    // as a blocking warning it kept a finished, correct turn open until the timeout.
    // The re-check still works on advisory warnings.
    expect(warnings[0]?.severity).toBe("advisory");
    expect(warnings[0]?.subjects).toContain("del:orderId");

    const recheck = workspaceWarningRecheck(root);
    expect(await recheck(warnings)).toHaveLength(1);

    // The rename finished: the parameter now exists where the body uses it.
    await writeFile(
      join(root, "D.java"),
      JAVA.replace(
        "public void del(Integer id) {\n        service.findById(id.longValue());",
        "public void del(Integer orderId) {\n        service.findById(orderId.longValue());",
      ),
      "utf8",
    );
    expect(await recheck(warnings)).toEqual([]);
    await rm(root, { recursive: true, force: true });
  });
});

describe("host repairs", () => {
  it("never close, and never block", async () => {
    // "This hunk matched across a blank line" is a fact about an edit already
    // made: no later edit makes it untrue, so it stays open and stays advisory.
    const root = await workspace({
      "src/a.ts": ["const a = 1;", "", "const b = 2;", ""].join("\n"),
    });
    const raw = await diffChange(root).execute({
      patch: `*** Update File: src/a.ts
@@
 const a = 1;
-const b = 2;
+const b = 3;`,
    });
    const relaxed = (raw.warnings ?? []).filter(
      (warning: WorkspaceWarning) => warning.kind === "relaxed_match",
    );
    expect(relaxed).toHaveLength(1);
    expect(relaxed[0]?.severity).toBe("advisory");
    expect(await workspaceWarningRecheck(root)(relaxed)).toHaveLength(1);
    await rm(root, { recursive: true, force: true });
  });
});
