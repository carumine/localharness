import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { projectRootFor } from "../src/lsp/projectRoot.js";

let workspace: string;

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), "localharness-project-root-"));
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

async function file(relative: string, content = "/* test */\n"): Promise<string> {
  const path = join(workspace, relative);
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, content, "utf8");
  return path;
}

async function marker(relative: string): Promise<void> {
  const path = join(workspace, relative);
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, "", "utf8");
}

describe("projectRootFor", () => {
  it("climbs through immediately adjacent Maven module markers", async () => {
    await marker("parent/pom.xml");
    await marker("parent/module/pom.xml");
    const source = await file("parent/module/src/main/java/Example.java");
    expect(projectRootFor(source, workspace)).toBe(join(workspace, "parent"));
  });

  it("keeps two adjacent JavaScript projects separate", async () => {
    await marker("one/package.json");
    await marker("two/package.json");
    const first = await file("one/src/first.ts");
    const second = await file("two/src/second.ts");
    expect(projectRootFor(first, workspace)).toBe(join(workspace, "one"));
    expect(projectRootFor(second, workspace)).toBe(join(workspace, "two"));
  });

  it("uses the file directory when there are no signals", async () => {
    const source = await file("plain/nested/note.txt");
    expect(projectRootFor(source, workspace)).toBe(join(workspace, "plain/nested"));
  });

  it("uses the nearest .git directory when there are no signals", async () => {
    await mkdir(join(workspace, ".git"), { recursive: true });
    const source = await file("plain/nested/note.txt");
    expect(projectRootFor(source, workspace)).toBe(workspace);
  });

  it("accepts a signal in the workspace directory itself", async () => {
    await marker("package.json");
    const source = await file("nested/source.py");
    // Python has its own family, so the JavaScript marker is not a signal.
    expect(projectRootFor(source, workspace)).toBe(join(workspace, "nested"));
    const typescript = await file("nested/source.ts");
    expect(projectRootFor(typescript, workspace)).toBe(workspace);
  });

  it("uses every family for an extension with no family", async () => {
    await marker("python/pyproject.toml");
    const source = await file("python/nested/note.unknown");
    expect(projectRootFor(source, workspace)).toBe(join(workspace, "python"));
  });

  it("resolves a symbolic link before looking for project markers", async (context) => {
    if (process.platform === "win32") context.skip();
    await marker("real/project/package.json");
    const source = await file("real/project/src/source.ts");
    await symlink(join(workspace, "real/project"), join(workspace, "alias"), "dir");
    const linked = join(workspace, "alias/src/source.ts");
    expect(projectRootFor(linked, workspace)).toBe(join(workspace, "real/project"));
    expect(projectRootFor(source, workspace)).toBe(join(workspace, "real/project"));
  });
});
