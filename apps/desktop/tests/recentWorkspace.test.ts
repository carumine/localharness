import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  readRecentWorkspace,
  writeRecentWorkspace,
} from "../src/workspace/recentWorkspace.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("recent workspace", () => {
  it("restores only a directory that still exists", async () => {
    const root = join(tmpdir(), `localharness-desktop-${randomUUID()}`);
    const workspace = join(root, "workspace");
    const state = join(root, "state.json");
    roots.push(root);
    await mkdir(workspace, { recursive: true });
    await writeRecentWorkspace(state, workspace);
    expect(await readRecentWorkspace(state)).toBe(workspace);
    await rm(workspace, { recursive: true });
    expect(await readRecentWorkspace(state)).toBeUndefined();
  });
});
