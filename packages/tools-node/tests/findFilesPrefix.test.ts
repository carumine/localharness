import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const { walkWorkspaceMock } = vi.hoisted(() => ({ walkWorkspaceMock: vi.fn() }));
vi.mock("../src/filesystem/workspaceWalk.js", () => ({
  walkWorkspace: walkWorkspaceMock,
}));

import { findFilesTool } from "../src/filesystem/findFiles.js";

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "lh-find-prefix-"));
  roots.push(value);
  return value;
}

afterEach(async () => {
  walkWorkspaceMock.mockReset();
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("find_files fixed prefixes and incomplete scans", () => {
  it("starts the walk at the fixed directory and keeps workspace-relative matches", async () => {
    const workspace = await root();
    await mkdir(join(workspace, "src", "app"), { recursive: true });
    walkWorkspaceMock.mockResolvedValue({
      entries: [{
        absolute: join(workspace, "src", "app", "routes.ts"),
        relative: "routes.ts",
        kind: "file",
        depth: 0,
      }],
      truncated: false,
    });

    const raw = await findFilesTool(workspace).execute({ pattern: "src/app/*.ts" });

    expect(walkWorkspaceMock.mock.calls[0]?.[0]).toBe(join(workspace, "src", "app"));
    expect(raw.observations[0]?.message).toContain("src/app/routes.ts");
  });

  it("does not turn a truncated walk into proof of absence", async () => {
    const workspace = await root();
    walkWorkspaceMock.mockResolvedValue({ entries: [], truncated: true });

    const raw = await findFilesTool(workspace).execute({ pattern: "missing.txt" });
    const message = raw.observations[0]?.message ?? "";

    expect(message).toContain("absence is not proven");
    expect(message).not.toContain("may be absent from this workspace");
  });

  it("says when the result limit hides matches", async () => {
    const workspace = await root();
    walkWorkspaceMock.mockResolvedValue({
      entries: [
        { absolute: join(workspace, "a.ts"), relative: "a.ts", kind: "file", depth: 0 },
        { absolute: join(workspace, "b.ts"), relative: "b.ts", kind: "file", depth: 0 },
      ],
      truncated: false,
    });

    const raw = await findFilesTool(workspace).execute({ pattern: "*.ts", max_results: 1 });

    expect(raw.observations[0]?.message).toContain("results may be incomplete");
  });

  it("falls back to the search root when the fixed directory is missing", async () => {
    const workspace = await root();
    walkWorkspaceMock.mockResolvedValue({
      entries: [{
        absolute: join(workspace, "src", "app", "plans.routes.ts"),
        relative: "plans.routes.ts",
        kind: "file",
        depth: 0,
      }],
      truncated: false,
    });

    const raw = await findFilesTool(workspace).execute({ pattern: "src/nonesiste/plan.routes.ts" });
    const message = raw.observations[0]?.message ?? "";

    expect(walkWorkspaceMock.mock.calls[0]?.[0]).toBe(workspace);
    expect(raw.error).toBeUndefined();
    expect(message).toContain("No file matches");
    expect(message).toContain("Closest names:");
    expect(message).toContain("plans.routes.ts");
  });

  it("falls back to the search root when the fixed path is a file", async () => {
    const workspace = await root();
    await mkdir(join(workspace, "src", "app"), { recursive: true });
    await writeFile(join(workspace, "src", "app", "routes.ts"), "export {};\n");
    walkWorkspaceMock.mockResolvedValue({
      entries: [{
        absolute: join(workspace, "src", "app", "plans.routes.ts"),
        relative: "plans.routes.ts",
        kind: "file",
        depth: 0,
      }],
      truncated: false,
    });

    const raw = await findFilesTool(workspace).execute({ pattern: "src/app/routes.ts/plan.routes.ts" });
    const message = raw.observations[0]?.message ?? "";

    expect(walkWorkspaceMock.mock.calls[0]?.[0]).toBe(workspace);
    expect(raw.error).toBeUndefined();
    expect(message).toContain("No file matches");
    expect(message).toContain("plans.routes.ts");
  });

  it("falls back to the search root when the fixed path is a symlink", async () => {
    const workspace = await root();
    await mkdir(join(workspace, "real"));
    await symlink(
      join(workspace, "real"),
      join(workspace, "alias"),
      process.platform === "win32" ? "junction" : "dir",
    );
    walkWorkspaceMock.mockResolvedValue({
      entries: [{
        absolute: join(workspace, "real", "plans.routes.ts"),
        relative: "plans.routes.ts",
        kind: "file",
        depth: 0,
      }],
      truncated: false,
    });

    const raw = await findFilesTool(workspace).execute({ pattern: "alias/plan.routes.ts" });
    const message = raw.observations[0]?.message ?? "";

    expect(walkWorkspaceMock.mock.calls[0]?.[0]).toBe(workspace);
    expect(raw.error).toBeUndefined();
    expect(message).toContain("No file matches");
    expect(message).toContain("plans.routes.ts");
  });
});
