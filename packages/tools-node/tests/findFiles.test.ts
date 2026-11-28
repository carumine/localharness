import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { findFilesTool, globToRegExp } from "../src/filesystem/findFiles.js";

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "localharness-find-files-"));
  await mkdir(join(root, "src", "app", "features", "plans"), { recursive: true });
  await mkdir(join(root, "src", "app", "features", "access"), { recursive: true });
  await mkdir(join(root, "node_modules", "junk"), { recursive: true });
  await writeFile(join(root, "src", "app", "routes.ts"), "export const routes = [];\n");
  await writeFile(join(root, "src", "app", "features", "plans", "plans.routes.ts"), "x\n");
  await writeFile(join(root, "src", "app", "features", "access", "access.routes.ts"), "y\n");
  await writeFile(join(root, "node_modules", "junk", "plans.routes.ts"), "noise\n");
  return root;
}

describe("globToRegExp", () => {
  it("keeps * inside one path segment and ** across them", () => {
    expect(globToRegExp("*.ts").test("a.ts")).toBe(true);
    expect(globToRegExp("*.ts").test("dir/a.ts")).toBe(false);
    expect(globToRegExp("src/**/*.ts").test("src/a/b/c.ts")).toBe(true);
    // `**/` must also match zero directories.
    expect(globToRegExp("src/**/*.ts").test("src/c.ts")).toBe(true);
  });

  it("treats regex metacharacters as literal so a pattern cannot become a catch-all", () => {
    expect(globToRegExp("a.ts").test("a.ts")).toBe(true);
    expect(globToRegExp("a.ts").test("axts")).toBe(false);
    expect(globToRegExp("v1+2.txt").test("v1+2.txt")).toBe(true);
  });

  it("matches case-insensitively", () => {
    expect(globToRegExp("Routes.TS").test("routes.ts")).toBe(true);
  });
});

describe("find_files", () => {
  // The benchmark measurement: seven list_directory calls spent locating three
  // files whose names were already known. This is that question, answered once.
  it("finds a file by bare name anywhere in the tree", async () => {
    const raw = await findFilesTool(await workspace()).execute({ pattern: "plans.routes.ts" });

    expect(raw.error).toBeUndefined();
    const message = raw.observations[0]!.message;
    expect(message).toContain("src/app/features/plans/plans.routes.ts");
    // Dependency directories are not the model's business.
    expect(message).not.toContain("node_modules");
  });

  it("matches a suffix glob across directories", async () => {
    const raw = await findFilesTool(await workspace()).execute({ pattern: "*.routes.ts" });

    const message = raw.observations[0]!.message;
    expect(message).toContain("plans.routes.ts");
    expect(message).toContain("access.routes.ts");
    // routes.ts alone must not match *.routes.ts
    expect(message).not.toContain("app/routes.ts");
  });

  it("honours a path glob when the pattern contains a separator", async () => {
    const raw = await findFilesTool(await workspace()).execute({ pattern: "src/app/*.ts" });

    const message = raw.observations[0]!.message;
    expect(message).toContain("src/app/routes.ts");
    expect(message).not.toContain("plans.routes.ts");
  });

  it("restricts the walk to a requested subtree and reports full paths", async () => {
    const raw = await findFilesTool(await workspace()).execute({
      pattern: "*.ts",
      path: "src/app/features/plans",
    });

    const message = raw.observations[0]!.message;
    expect(message).toContain("src/app/features/plans/plans.routes.ts");
    expect(message).not.toContain("access.routes.ts");
  });

  // Same discipline as search_text: absence must be evidence, not a dead end.
  it("suggests the closest names when nothing matches", async () => {
    const raw = await findFilesTool(await workspace()).execute({ pattern: "plan.routes.ts" });

    expect(raw.error).toBeUndefined();
    const message = raw.observations[0]!.message;
    expect(message).toContain("No file matches");
    expect(message).toContain("file(s) scanned");
    expect(message).toContain("plans.routes.ts");
  });

  it("says so plainly when nothing even resembles the pattern", async () => {
    const raw = await findFilesTool(await workspace()).execute({ pattern: "zzzz.kt" });

    const message = raw.observations[0]!.message;
    expect(message).toContain("No file matches");
    expect(message).toContain("may be absent from this workspace");
  });

  it("caps the result list and says it capped it", async () => {
    const root = await workspace();
    await mkdir(join(root, "many"), { recursive: true });
    for (let index = 0; index < 12; index += 1) {
      await writeFile(join(root, "many", `f${index}.md`), "x\n");
    }

    const raw = await findFilesTool(root).execute({ pattern: "*.md", max_results: 5 });
    const message = raw.observations[0]!.message;
    expect(message).toContain("12 file(s) match");
    expect(message).toContain("showing first 5");
    expect(message.split("\n").length).toBe(6);
  });

  it("rejects an empty pattern instead of listing the whole tree", async () => {
    const raw = await findFilesTool(await workspace()).execute({ pattern: "   " });

    expect(raw.error?.code).toBe("INVALID_PATTERN");
  });
});
