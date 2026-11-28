import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { diffChange } from "./support/diffPlan.js";

async function workspace(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "localharness-routes-"));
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

const ROUTES_STUB = ["import { Routes } from '@angular/router';", "", "export const routes: Routes = [];", ""].join(
  "\n",
);

/** What the model writes when it names routes after the folders. */
const PATCH_WITH = (first: string, second: string): string =>
  `*** Update File: src/app/routes.ts
@@
-export const routes: Routes = [];
+export const routes: Routes = [
+  { path: '', component: AdiHomeComponent, children: [
+    { path: '${first}', children: planRoutes },
+    { path: '${second}', children: accessRoutes },
+  ] },
+];`;

describe("routes that lead nowhere", () => {
  it("reports segments the workspace navigates to and the routes do not define", async () => {
    const root = await workspace({
      "src/app/routes.ts": ROUTES_STUB,
      "src/app/features/home/home.component.ts": MENU,
    });

    const raw = await diffChange(root).execute({ patch: PATCH_WITH("plans", "access") });

    expect(raw.error).toBeUndefined();
    const message = raw.observations[0]?.message ?? "";
    expect(message).toContain("'accessi'");
    expect(message).toContain("'piani'");
    expect(message).toContain("no route now defines those paths");
  });

  it("stays quiet when the routes carry the names the workspace really uses", async () => {
    const root = await workspace({
      "src/app/routes.ts": ROUTES_STUB,
      "src/app/features/home/home.component.ts": MENU,
    });

    const raw = await diffChange(root).execute({ patch: PATCH_WITH("piani", "accessi") });

    expect(raw.error).toBeUndefined();
    expect(raw.observations[0]?.message ?? "").not.toContain("no route now defines");
  });

  it("says nothing about a patch that defines no routes", async () => {
    const root = await workspace({
      "src/app/routes.ts": ROUTES_STUB,
      "src/app/features/home/home.component.ts": MENU,
      "note.txt": "prima\n",
    });

    const raw = await diffChange(root).execute({
      patch: `*** Update File: note.txt
@@
-prima
+seconda`,
    });

    expect(raw.error).toBeUndefined();
    expect(raw.observations[0]?.message ?? "").not.toContain("no route now defines");
  });

  it("ignores destinations that cannot be read literally", async () => {
    // Parameters, relative jumps, interpolation and external URLs: none of
    // these resolves through a string comparison, and reporting them would be
    // noise on correct code.
    const root = await workspace({
      "src/app/routes.ts": ROUTES_STUB,
      "src/app/features/detail/detail.component.ts": [
        "export class DetailComponent {",
        "  go(id: string) {",
        "    this.router.navigate([':id']);",
        "    this.router.navigate(['./']);",
        "    this.router.navigate(['..']);",
        `    this.router.navigate([\`\${id}\`]);`,
        "    this.router.navigateByUrl('https://example.test/altrove');",
        "  }",
        "}",
        "",
      ].join("\n"),
    });

    const raw = await diffChange(root).execute({ patch: PATCH_WITH("piani", "accessi") });

    expect(raw.error).toBeUndefined();
    expect(raw.observations[0]?.message ?? "").not.toContain("no route now defines");
  });

  it("stays quiet when a wildcard route exists and answers for all of them", async () => {
    const root = await workspace({
      "src/app/routes.ts": ROUTES_STUB,
      "src/app/features/home/home.component.ts": MENU,
    });

    const raw = await diffChange(root).execute({
      patch: `*** Update File: src/app/routes.ts
@@
-export const routes: Routes = [];
+export const routes: Routes = [
+  { path: 'plans', component: PlansComponent },
+  { path: '**', redirectTo: '' },
+];`,
    });

    expect(raw.error).toBeUndefined();
    expect(raw.observations[0]?.message ?? "").not.toContain("no route now defines");
  });
});
