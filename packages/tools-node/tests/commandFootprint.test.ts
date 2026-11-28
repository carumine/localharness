/**
 * An arbitrary command cannot be undone, but it must not stay invisible.
 *
 * Measured in one benchmark run: one task ran nineteen PowerShell commands
 * — trees created, `Remove-Item -Recurse -Force`, setup scripts — while
 * reporting zero changed paths. Nobody saw the eleven regressions until the
 * verifier counted them at the end.
 */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  captureFootprint,
  describeFootprint,
  diffFootprints,
  footprintAvailable,
} from "../src/execution/commandFootprint.js";
import { FOOTPRINT_RETRY_MS, runCommandTool } from "../src/execution/runCommand.js";

async function workspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), "localharness-footprint-"));
}

describe("the footprint of a command", () => {
  it("sees creations, modifications and deletions", async () => {
    const root = await workspace();
    await writeFile(join(root, "unchanged.txt"), "same\n", "utf8");
    await writeFile(join(root, "changes.txt"), "before\n", "utf8");
    await writeFile(join(root, "vanishes.txt"), "goodbye\n", "utf8");
    const before = await captureFootprint(root);

    await writeFile(join(root, "changes.txt"), "much longer than before\n", "utf8");
    await writeFile(join(root, "new.txt"), "hello\n", "utf8");
    await rm(join(root, "vanishes.txt"));

    const diff = diffFootprints(before, await captureFootprint(root));
    const byPath = new Map(diff.changes.map((c) => [c.path, c.operation]));
    expect(byPath.get("new.txt")).toBe("create");
    expect(byPath.get("changes.txt")).toBe("update");
    expect(byPath.get("vanishes.txt")).toBe("delete");
    // The file left identical does not appear: no invented change.
    expect(byPath.has("unchanged.txt")).toBe(false);
  });

  it("stays quiet when the command touched nothing", async () => {
    const root = await workspace();
    await writeFile(join(root, "a.txt"), "x\n", "utf8");
    const before = await captureFootprint(root);
    const diff = diffFootprints(before, await captureFootprint(root));
    expect(diff.changes).toHaveLength(0);
    expect(describeFootprint(diff)).toBeUndefined();
  });

  it("does not look inside node_modules and .git", async () => {
    const root = await workspace();
    await mkdir(join(root, "node_modules", "pacchetto"), { recursive: true });
    await mkdir(join(root, ".git"), { recursive: true });
    const before = await captureFootprint(root);
    await writeFile(join(root, "node_modules", "pacchetto", "index.js"), "x\n", "utf8");
    await writeFile(join(root, ".git", "HEAD"), "ref\n", "utf8");

    const diff = diffFootprints(before, await captureFootprint(root));
    expect(diff.changes).toHaveLength(0);
  });

  it("says how many files it touched, and names some of them", async () => {
    const root = await workspace();
    const before = await captureFootprint(root);
    for (let i = 0; i < 20; i += 1) {
      await writeFile(join(root, `f${i}.txt`), "x\n", "utf8");
    }
    const note = describeFootprint(diffFootprints(before, await captureFootprint(root)));
    expect(note).toContain("20 created");
    expect(note).toContain("and 8 more");
  });

  it("run_command reports what it changed instead of nothing", async () => {
    const root = await workspace();
    const raw = await runCommandTool(root, {
      command: process.execPath,
      args: ["-e"],
      label: "node",
    }).execute({
      command: `require("node:fs").writeFileSync("created.txt", "hello")`,
    });

    expect(raw.error).toBeUndefined();
    expect(raw.changedPaths.map((c) => c.path)).toContain("created.txt");
    const text = raw.observations.map((o) => o.message).join("\n");
    expect(text).toContain("changed the workspace");
  });

  it("a command that does not write declares no paths", async () => {
    const root = await workspace();
    const raw = await runCommandTool(root, {
      command: process.execPath,
      args: ["-e"],
      label: "node",
    }).execute({ command: `console.log("solo output")` });

    expect(raw.error).toBeUndefined();
    expect(raw.changedPaths).toHaveLength(0);
  });

  it("names a path as the workspace does, wherever the command ran", async () => {
    const root = await workspace();
    await mkdir(join(root, "packages", "web"), { recursive: true });
    const raw = await runCommandTool(root, {
      command: process.execPath,
      args: ["-e"],
      label: "node",
    }).execute({
      command: `require("node:fs").writeFileSync("created.txt", "hello")`,
      cwd: "packages/web",
    });

    expect(raw.changedPaths.map((c) => c.path)).toEqual(["packages/web/created.txt"]);
  });
});

/**
 * A folder of Angular projects: past 4,000 files the walk stopped
 * looking, so neither an `echo > file` nor a `Remove-Item` was recorded, while
 * `.angular/cache` — rewritten by every build — was what the handoff listed.
 * Under git the photograph is `git status`: small, and blind to what is ignored.
 */
describe("the footprint of a command under git", () => {
  const TIMEOUT_MS = 60_000;

  function git(cwd: string, ...args: string[]): void {
    execFileSync("git", args, { cwd, stdio: "pipe" });
  }

  async function repository(root: string, files: Record<string, string>): Promise<void> {
    await mkdir(root, { recursive: true });
    git(root, "init", "--initial-branch=main");
    git(root, "config", "user.email", "test@localharness.invalid");
    git(root, "config", "user.name", "LocalHarness Test");
    git(root, "config", "commit.gpgsign", "false");
    const entries = Object.entries(files);
    for (const directory of new Set(entries.map(([path]) => dirname(join(root, path))))) {
      await mkdir(directory, { recursive: true });
    }
    // In batches: one of the fixtures below is four thousand files.
    for (let index = 0; index < entries.length; index += 200) {
      await Promise.all(
        entries
          .slice(index, index + 200)
          .map(([path, content]) => writeFile(join(root, path), content, "utf8")),
      );
    }
    git(root, "add", ".");
    git(root, "commit", "-m", "initial");
  }

  const operations = (diff: { changes: { path: string; operation: string }[] }) =>
    Object.fromEntries(diff.changes.map((change) => [change.path, change.operation]));

  it("sees what changed and leaves out what git ignores", async () => {
    const root = await workspace();
    await repository(root, {
      ".gitignore": ".angular/\n",
      "src/app.ts": "export const a = 1;\n",
      "src/gone.ts": "export const gone = 1;\n",
      "tsconfig.json": "{}\n",
    });
    const before = await captureFootprint(root);

    await writeFile(join(root, "src/app.ts"), "export const a = 2; // changed\n", "utf8");
    await writeFile(join(root, "src/new.ts"), "export const fresh = 1;\n", "utf8");
    await rm(join(root, "src/gone.ts"));
    await mkdir(join(root, ".angular", "cache"), { recursive: true });
    await writeFile(join(root, ".angular", "cache", "index.json"), "{}\n", "utf8");

    const diff = diffFootprints(before, await captureFootprint(root, root, before));
    expect(operations(diff)).toEqual({
      "src/app.ts": "update",
      "src/gone.ts": "delete",
      "src/new.ts": "create",
    });
    expect(diff.partial).toBe(false);
  }, TIMEOUT_MS);

  it("tells a file edited again from one that was merely already dirty", async () => {
    const root = await workspace();
    await repository(root, { "a.ts": "1\n", "b.ts": "1\n" });
    await writeFile(join(root, "a.ts"), "dirty before the command\n", "utf8");
    await writeFile(join(root, "b.ts"), "dirty before the command too\n", "utf8");
    await writeFile(join(root, "scratch.txt"), "untracked before the command\n", "utf8");
    const before = await captureFootprint(root);

    await writeFile(join(root, "b.ts"), "and edited once more by the command\n", "utf8");
    await rm(join(root, "scratch.txt"));

    const diff = diffFootprints(before, await captureFootprint(root, root, before));
    expect(operations(diff)).toEqual({ "b.ts": "update", "scratch.txt": "delete" });
  }, TIMEOUT_MS);

  it("does not report a commit as a change to the files it committed", async () => {
    const root = await workspace();
    await repository(root, { "a.ts": "1\n" });
    await writeFile(join(root, "a.ts"), "2\n", "utf8");
    const before = await captureFootprint(root);

    git(root, "commit", "-am", "second");

    const diff = diffFootprints(before, await captureFootprint(root, root, before));
    expect(diff.changes).toEqual([]);
  }, TIMEOUT_MS);

  it("covers every repository of a workspace that is a folder of them", async () => {
    const root = await workspace();
    await repository(join(root, "web-frontend"), { "src/main.ts": "1\n" });
    await repository(join(root, "libs", "shared-ui"), { "index.ts": "1\n" });
    const before = await captureFootprint(root);

    await writeFile(join(root, "web-frontend", "src", "main.ts"), "changed here\n", "utf8");
    await writeFile(join(root, "libs", "shared-ui", "extra.ts"), "new\n", "utf8");

    const diff = diffFootprints(before, await captureFootprint(root, root, before));
    expect(operations(diff)).toEqual({
      "web-frontend/src/main.ts": "update",
      "libs/shared-ui/extra.ts": "create",
    });
  }, TIMEOUT_MS);

  it("still sees one changed file among more than the walk could ever track", async () => {
    const root = await workspace();
    const files: Record<string, string> = {};
    for (let index = 0; index < 4_200; index += 1) {
      files[`src/d${index % 40}/f${index}.ts`] = `export const v${index} = ${index};\n`;
    }
    await repository(root, files);
    const before = await captureFootprint(root);

    await writeFile(join(root, "src/d7/f4127.ts"), "export const v4127 = 'changed';\n", "utf8");
    await rm(join(root, "src/d0/f4160.ts"));

    const diff = diffFootprints(before, await captureFootprint(root, root, before));
    expect(operations(diff)).toEqual({
      "src/d0/f4160.ts": "delete",
      "src/d7/f4127.ts": "update",
    });
    expect(diff.partial).toBe(false);
  }, 180_000);

  /**
   * A folder of 24 repositories with logs nobody ignores: git named more paths
   * than the comparison takes, the first 4,000 were stamped before and after
   * every command, and 133 of 135 commands were told "not tracked" after
   * paying 2.9 s for it.
   */
  describe("where git names more paths than can be compared", () => {
    const node = { command: process.execPath, args: ["-e"], label: "node" };

    async function crowded(root: string): Promise<void> {
      await repository(root, { "README.md": "crowded\n" });
      await mkdir(join(root, "logs"), { recursive: true });
      for (let index = 0; index < 4_100; index += 200) {
        await Promise.all(
          Array.from({ length: 200 }, (_, offset) =>
            writeFile(join(root, "logs", `l${index + offset}.txt`), "x\n", "utf8"),
          ),
        );
      }
    }

    it("records nothing, and the comparison says it was not tracked", async () => {
      const root = await workspace();
      await crowded(root);
      const before = await captureFootprint(root);
      expect(footprintAvailable(before)).toBe(false);
      expect(before.files.size).toBe(0);

      await writeFile(join(root, "README.md"), "changed\n", "utf8");
      const diff = diffFootprints(before, await captureFootprint(root, root, before));
      expect(diff.changes).toEqual([]);
      expect(describeFootprint(diff)).toBe(
        "Workspace changes were not tracked: too many files to compare cheaply.",
      );
    }, 180_000);

    it("run_command does not photograph that directory again for a while", async () => {
      const root = await workspace();
      await crowded(root);
      const tool = runCommandTool(root, node);
      const write = { command: `require("node:fs").writeFileSync("created.txt", "hello")` };

      const first = await tool.execute({ command: `console.log("first")` });
      expect(first.observations.map((o) => o.message).join("\n")).toContain("were not tracked");

      // Cleaned up: the footprint could be taken now, but is not asked for yet.
      await rm(join(root, "logs"), { recursive: true, force: true });
      const second = await tool.execute(write);
      expect(second.changedPaths).toEqual([]);
      expect(second.observations.map((o) => o.message).join("\n")).toContain("were not tracked");

      // Once the pause is over, the directory is photographed again.
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now + FOOTPRINT_RETRY_MS + 1);
      try {
        const third = await tool.execute({
          command: `require("node:fs").writeFileSync("again.txt", "hello")`,
        });
        expect(third.changedPaths.map((change) => change.path)).toEqual(["again.txt"]);
      } finally {
        clock.mockRestore();
      }
    }, 180_000);
  });
});
