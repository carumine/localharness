/**
 * Crash recovery for a multi-file publication.
 *
 * The question here is not "does rollback work" — that is covered where the
 * transaction is tested — but "what does the next process find on disk when
 * this one is killed mid-commit". So the interruption is a real one: a child
 * process runs the real commit and is terminated by the operating system at a
 * chosen point, with no chance to run a cleanup handler. An exception thrown
 * inside the process would prove something weaker, because the code being
 * tested is precisely the code that does *not* get to run after a kill.
 *
 * The child is bundled from source rather than loaded from `dist`, so these
 * tests can never pass against a stale build.
 */

import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FaultPoint } from "../src/editing/patch/journal.js";
import {
  JOURNAL_VERSION,
  journalDirectory,
  recoverJournals,
} from "../src/editing/patch/journal.js";

const run = promisify(execFile);

let workspace: string;
let driver: string;
let driverRoot: string;

/** A plan with an update, an add and a move in one publication. */
const MULTI_FILE_PATCH = JSON.stringify([
  { write: "kept.txt", content: "new kept\n" },
  { write: "added.txt", content: "brand new\n" },
  { move: "from.txt", to: "to.txt", content: "new moved\n" },
]);

/** A plan whose only operation is a delete. */
const DELETE_PATCH = JSON.stringify([{ delete: "victim.txt" }]);

beforeAll(async () => {
  // The bundle keeps its workspace dependencies external, so it has to sit
  // inside the package to resolve them: a temp directory elsewhere on disk
  // has no node_modules above it.
  driverRoot = join(
    fileURLToPath(new URL("./", import.meta.url)),
    ".recovery-driver",
  );
  await mkdir(driverRoot, { recursive: true });
  driver = join(driverRoot, "driver.mjs");
  await build({
    entryPoints: [fileURLToPath(new URL("./fixtures/recoveryDriver.mts", import.meta.url))],
    outfile: driver,
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
  });
}, 60_000);

afterAll(async () => {
  await rm(driverRoot, { recursive: true, force: true });
});

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), "localharness-recovery-"));
});

afterEach(async () => {
  await rm(journalDirectory(workspace), { recursive: true, force: true });
  await rm(workspace, { recursive: true, force: true });
});

async function seedWorkspace(): Promise<void> {
  await writeFile(join(workspace, "kept.txt"), "old kept\n", "utf8");
  await writeFile(join(workspace, "from.txt"), "old moved\n", "utf8");
}

/** Run the commit in a child process that dies at `point`. */
async function commitAndDie(
  point: FaultPoint,
  index: number,
  patch: string = MULTI_FILE_PATCH,
  root: string = workspace,
): Promise<void> {
  const outcome = await run(process.execPath, [
    driver,
    root,
    patch,
    point,
    String(index),
  ]).then(
    () => ({ kind: "survived" as const }),
    (error: NodeJS.ErrnoException & { stderr?: string }) => ({
      kind: "died" as const,
      stderr: String(error.stderr ?? ""),
    }),
  );
  // A child that survived never reached the fault point, which would make
  // every assertion below meaningless.
  expect(outcome.kind).toBe("died");
  // And a child that died on its way to the fault point is not a kill: it
  // writes no journal, so every later assertion would fail for a reason that
  // has nothing to do with recovery. Say which one it was.
  if (outcome.kind === "died" && outcome.stderr.trim() !== "") {
    throw new Error(
      `the crash driver failed instead of being killed at ${point}:\n${outcome.stderr.slice(0, 2_000)}`,
    );
  }
}

async function readOrMissing(name: string): Promise<string | "MISSING"> {
  try {
    return await readFile(join(workspace, name), "utf8");
  } catch {
    return "MISSING";
  }
}

/** Every staging file left anywhere under the workspace. */
async function strayTemporaries(): Promise<string[]> {
  const entries = await readdir(workspace, {
    withFileTypes: true,
    recursive: true,
  });
  return entries
    .filter((entry) => entry.isFile() && entry.name.includes(".localharness-"))
    .map((entry) => entry.name);
}

async function journalCount(): Promise<number> {
  try {
    return (await readdir(journalDirectory(workspace))).filter((name) =>
      name.endsWith(".json"),
    ).length;
  } catch {
    return 0;
  }
}

async function onlyJournalPath(): Promise<string> {
  const directory = journalDirectory(workspace);
  const names = (await readdir(directory)).filter((name) =>
    name.endsWith(".json"),
  );
  expect(names).toHaveLength(1);
  return join(directory, names[0]!);
}

describe("killed before the point of no return", () => {
  const beforePublication: { name: string; point: FaultPoint; index: number }[] = [
    { name: "with the intent written and nothing staged", point: "after-journal", index: -1 },
    { name: "with the first destination staged", point: "after-stage", index: 0 },
    { name: "with everything staged but not promoted", point: "after-stage", index: 2 },
  ];

  for (const { name, point, index } of beforePublication) {
    it(`leaves the workspace exactly as it was, ${name}`, async () => {
      await seedWorkspace();
      await commitAndDie(point, index);

      const recovered = await recoverJournals(workspace);
      expect(recovered).toHaveLength(1);
      expect(recovered[0]!.outcome).toBe("discarded");

      // Entirely the previous state.
      expect(await readOrMissing("kept.txt")).toBe("old kept\n");
      expect(await readOrMissing("added.txt")).toBe("MISSING");
      expect(await readOrMissing("from.txt")).toBe("old moved\n");
      expect(await readOrMissing("to.txt")).toBe("MISSING");
      // And nothing left behind: the journal claimed those names, so recovery
      // is entitled to remove exactly them.
      expect(await strayTemporaries()).toEqual([]);
      expect(await journalCount()).toBe(0);
    });
  }
});

describe("killed after the point of no return", () => {
  const midPublication: { name: string; point: FaultPoint; index: number }[] = [
    { name: "just after promotion", point: "after-promotion", index: -1 },
    { name: "before the update", point: "before-publish", index: 0 },
    { name: "after the update, before the add", point: "after-publish", index: 0 },
    { name: "before the add", point: "before-publish", index: 1 },
    { name: "after the add, before the move", point: "after-publish", index: 1 },
    { name: "before the move", point: "before-publish", index: 2 },
    { name: "between the move's link and its source unlink", point: "before-source-unlink", index: 2 },
    { name: "after the last destination", point: "after-publish", index: 2 },
  ];

  for (const { name, point, index } of midPublication) {
    it(`completes the whole set when killed ${name}`, async () => {
      await seedWorkspace();
      await commitAndDie(point, index);

      // The journal survived the death: that is what makes the set finishable.
      expect(await journalCount()).toBe(1);

      const recovered = await recoverJournals(workspace);
      expect(recovered).toHaveLength(1);
      expect(recovered[0]!.outcome).toBe("completed");
      expect(recovered[0]!.unresolved).toEqual([]);

      // Entirely the new state, whichever point the kill landed on.
      expect(await readOrMissing("kept.txt")).toBe("new kept\n");
      expect(await readOrMissing("added.txt")).toBe("brand new\n");
      expect(await readOrMissing("to.txt")).toBe("new moved\n");
      expect(await readOrMissing("from.txt")).toBe("MISSING");
      expect(await strayTemporaries()).toEqual([]);
      expect(await journalCount()).toBe(0);
    });
  }

  it("is idempotent: a recovery run twice lands in the same place", async () => {
    await seedWorkspace();
    await commitAndDie("after-publish", 0);

    const first = await recoverJournals(workspace);
    expect(first[0]!.completed.length).toBeGreaterThan(0);
    // A second pass has nothing left to do, and must not undo the first.
    expect(await recoverJournals(workspace)).toEqual([]);
    expect(await readOrMissing("kept.txt")).toBe("new kept\n");
    expect(await readOrMissing("added.txt")).toBe("brand new\n");
    expect(await readOrMissing("to.txt")).toBe("new moved\n");
  });

  /**
   * Measured by the Extension Host E2E: VS Code hands an extension
   * `c:\dir` while the CLI, a shell and `resolve()` produce `C:\dir`. The
   * journal used to be filed under the exact string it was given, so the
   * editor looked in a directory the crashing process had never written to,
   * found nothing, and reported nothing — leaving the workspace half
   * published with the repair silently skipped.
   */
  it("recovers a journal written under another spelling of the same path", async () => {
    await seedWorkspace();
    await commitAndDie("after-publish", 0);

    // Same folder, spelled the way another host would spell it: a lowercase
    // drive letter, which is what Uri.fsPath produces. On POSIX there is no
    // such alias, so the case there is the linked spelling below.
    if (process.platform !== "win32") return;
    const otherSpelling =
      workspace.charAt(0).toLowerCase() + workspace.slice(1);
    expect(otherSpelling).not.toBe(workspace);

    const recovered = await recoverJournals(otherSpelling);
    expect(recovered).toHaveLength(1);
    expect(recovered[0]!.outcome).toBe("completed");
    expect(await readOrMissing("added.txt")).toBe("brand new\n");
    expect(await journalCount()).toBe(0);
  });

  /**
   * The same class of defect one spelling further out, found by CI on
   * 13/08: the Windows runner's `tmpdir()` is the 8.3 short form
   * (`C:\Users\RUNNER~1\...`), so every path in the journal carried that
   * spelling while `realpath()` of the same folder returned the long one.
   * The confinement check compared them lexically before canonicalizing and
   * refused the journal — seventeen recovery tests failed at once, and on a
   * user's machine a workspace reached through a junction or a redirected
   * TEMP would have had its repair skipped in the same silence.
   *
   * A link reproduces it on both platforms: publish and recover through the
   * SAME path, whose `realpath()` is a different string.
   */
  it("recovers a journal whose paths spell the workspace differently from realpath", async () => {
    const link = `${workspace}-link`;
    try {
      await symlink(workspace, link, process.platform === "win32" ? "junction" : "dir");
    } catch {
      // No privilege to plant links here; the case cannot be exercised.
      return;
    }
    try {
      await seedWorkspace();
      await commitAndDie("after-publish", 0, MULTI_FILE_PATCH, link);

      const recovered = await recoverJournals(link);
      expect(recovered).toHaveLength(1);
      expect(recovered[0]!.outcome).toBe("completed");
      expect(await readOrMissing("added.txt")).toBe("brand new\n");
    } finally {
      await rm(journalDirectory(link), { recursive: true, force: true });
      await rm(link, { recursive: true, force: true });
    }
  });
});

describe("a commit that is not interrupted", () => {
  it("leaves no journal and no record to replay", async () => {
    await seedWorkspace();
    await run(process.execPath, [
      driver,
      workspace,
      MULTI_FILE_PATCH,
      "never",
      "-1",
    ]);

    expect(await readOrMissing("kept.txt")).toBe("new kept\n");
    expect(await readOrMissing("added.txt")).toBe("brand new\n");
    expect(await readOrMissing("to.txt")).toBe("new moved\n");
    expect(await journalCount()).toBe(0);
    expect(await recoverJournals(workspace)).toEqual([]);
    expect(await strayTemporaries()).toEqual([]);
  });
});

describe("ownership of temporaries", () => {
  it("leaves a journal alone while its owning process is alive", async () => {
    await seedWorkspace();
    await commitAndDie("before-publish", 1);

    // Rewrite the journal so it claims a living process that is not us: the
    // shape of two agents patching the same workspace at once.
    const path = await onlyJournalPath();
    const journal = JSON.parse(await readFile(path, "utf8"));
    journal.pid = livingForeignPid();
    await writeFile(path, JSON.stringify(journal), "utf8");

    // Recovery must not finish, and must not clean up after, work that is in
    // flight elsewhere: those staged files are that process's, not ours.
    expect(await recoverJournals(workspace)).toEqual([]);
    expect(await journalCount()).toBe(1);
    expect(await readOrMissing("added.txt")).toBe("MISSING");
    expect((await strayTemporaries()).length).toBeGreaterThan(0);
  });

  it("leaves alone a journal bearing this process's own pid", async () => {
    await seedWorkspace();
    await commitAndDie("before-publish", 1);

    // A pid the OS has reissued to us is a coincidence, not a claim of
    // ownership — and if recovery ever ran mid-session, adopting our own
    // journal would pull the staging out from under a live commit.
    const path = await onlyJournalPath();
    const journal = JSON.parse(await readFile(path, "utf8"));
    journal.pid = process.pid;
    await writeFile(path, JSON.stringify(journal), "utf8");

    expect(await recoverJournals(workspace)).toEqual([]);
    expect(await readOrMissing("added.txt")).toBe("MISSING");
  });

  it("adopts a journal whose owner is gone", async () => {
    await seedWorkspace();
    await commitAndDie("before-publish", 1);

    const path = await onlyJournalPath();
    const journal = JSON.parse(await readFile(path, "utf8"));
    journal.pid = await deadPid();
    await writeFile(path, JSON.stringify(journal), "utf8");

    const recovered = await recoverJournals(workspace);
    expect(recovered).toHaveLength(1);
    expect(await readOrMissing("added.txt")).toBe("brand new\n");
    expect(await strayTemporaries()).toEqual([]);
  });

  it("ignores an unreadable journal instead of guessing at a sweep", async () => {
    await seedWorkspace();
    await mkdir(journalDirectory(workspace), { recursive: true });
    await writeFile(
      join(journalDirectory(workspace), "broken.json"),
      "{ this is not json",
      "utf8",
    );
    // A staging file nothing claims stays untouched: with no intent to read,
    // deleting it would be deleting someone else's work in progress.
    const orphan = join(workspace, ".kept.txt.localharness-orphan.tmp");
    await writeFile(orphan, "someone else's staging", "utf8");

    expect(await recoverJournals(workspace)).toEqual([]);
    expect(await readFile(orphan, "utf8")).toBe("someone else's staging");
  });
});

describe("sources that changed after the crash", () => {
  it("preserves a delete source edited before recovery", async () => {
    await writeFile(join(workspace, "victim.txt"), "original\n", "utf8");
    await commitAndDie("before-publish", 0, DELETE_PATCH);

    // New work lands between the crash and the recovery.
    await writeFile(join(workspace, "victim.txt"), "new work\n", "utf8");

    const recovered = await recoverJournals(workspace);
    expect(recovered).toHaveLength(1);
    expect(recovered[0]!.unresolved).toHaveLength(1);
    // The new content survives, and the journal stays as the record of why
    // the delete was not forced.
    expect(await readOrMissing("victim.txt")).toBe("new work\n");
    expect(await journalCount()).toBe(1);
  });

  it("completes an interrupted delete when nothing changed", async () => {
    await writeFile(join(workspace, "victim.txt"), "original\n", "utf8");
    await commitAndDie("before-publish", 0, DELETE_PATCH);

    const recovered = await recoverJournals(workspace);
    expect(recovered).toHaveLength(1);
    expect(recovered[0]!.outcome).toBe("completed");
    expect(recovered[0]!.unresolved).toEqual([]);
    expect(await readOrMissing("victim.txt")).toBe("MISSING");
    expect(await journalCount()).toBe(0);
  });

  it("preserves a move source edited before recovery", async () => {
    await seedWorkspace();
    // Kill between the move's link and its source unlink: the destination is
    // published, the source still stands.
    await commitAndDie("before-source-unlink", 2);

    await writeFile(join(workspace, "from.txt"), "new work\n", "utf8");

    const recovered = await recoverJournals(workspace);
    expect(recovered).toHaveLength(1);
    expect(recovered[0]!.unresolved).toHaveLength(1);
    // The destination stays published, but the changed source is not removed:
    // the move reads as a copy rather than costing someone their new bytes.
    expect(await readOrMissing("to.txt")).toBe("new moved\n");
    expect(await readOrMissing("from.txt")).toBe("new work\n");
    expect(await journalCount()).toBe(1);
  });
});

describe("journals that do not belong to this workspace", () => {
  it("refuses a journal whose paths escape the workspace", async () => {
    const outsideDir = await mkdtemp(join(tmpdir(), "localharness-outside-"));
    try {
      const outsideFile = join(outsideDir, "outside.txt");
      await writeFile(outsideFile, "untouchable\n", "utf8");
      await mkdir(journalDirectory(workspace), { recursive: true });
      const journal = {
        version: JOURNAL_VERSION,
        id: "escape",
        phase: "publishing",
        pid: await deadPid(),
        startedAt: new Date().toISOString(),
        workspaceRoot: workspace,
        entries: [
          {
            operation: "delete",
            sourceAbsolute: outsideFile,
            destinationAbsolute: outsideFile,
            sourceState: { kind: "file", sha256: "irrelevant" },
          },
        ],
      };
      await writeFile(
        join(journalDirectory(workspace), "escape.json"),
        JSON.stringify(journal),
        "utf8",
      );

      expect(await recoverJournals(workspace)).toEqual([]);
      // No mutation outside the workspace, and the journal is kept for a
      // human to inspect.
      expect(await readFile(outsideFile, "utf8")).toBe("untouchable\n");
      expect(await journalCount()).toBe(1);
    } finally {
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  it("refuses a journal claiming another workspace root", async () => {
    const foreignRoot = await mkdtemp(join(tmpdir(), "localharness-foreign-"));
    try {
      const foreignFile = join(foreignRoot, "file.txt");
      await writeFile(foreignFile, "foreign\n", "utf8");
      await mkdir(journalDirectory(workspace), { recursive: true });
      const journal = {
        version: JOURNAL_VERSION,
        id: "foreign",
        phase: "publishing",
        pid: await deadPid(),
        startedAt: new Date().toISOString(),
        workspaceRoot: foreignRoot,
        entries: [
          {
            operation: "delete",
            sourceAbsolute: foreignFile,
            destinationAbsolute: foreignFile,
            sourceState: { kind: "file", sha256: "irrelevant" },
          },
        ],
      };
      await writeFile(
        join(journalDirectory(workspace), "foreign.json"),
        JSON.stringify(journal),
        "utf8",
      );

      expect(await recoverJournals(workspace)).toEqual([]);
      expect(await readFile(foreignFile, "utf8")).toBe("foreign\n");
      expect(await journalCount()).toBe(1);
    } finally {
      await rm(foreignRoot, { recursive: true, force: true });
    }
  });

  it("refuses a journal whose root is nested inside the workspace", async () => {
    const nested = join(workspace, "nested");
    const target = join(nested, "target.txt");
    await mkdir(nested, { recursive: true });
    await writeFile(target, "nested work\n", "utf8");
    await mkdir(journalDirectory(workspace), { recursive: true });
    const journal = {
      version: JOURNAL_VERSION,
      id: "nested",
      phase: "publishing",
      pid: await deadPid(),
      startedAt: new Date().toISOString(),
      workspaceRoot: nested,
      entries: [
        {
          operation: "delete",
          sourceAbsolute: target,
          destinationAbsolute: target,
          sourceState: { kind: "file", sha256: "irrelevant" },
        },
      ],
    };
    await writeFile(
      join(journalDirectory(workspace), "nested.json"),
      JSON.stringify(journal),
      "utf8",
    );

    // A nested root is a different project's claim even when every path is
    // lexically inside this workspace: the whole journal is refused.
    expect(await recoverJournals(workspace)).toEqual([]);
    expect(await readFile(target, "utf8")).toBe("nested work\n");
    expect(await journalCount()).toBe(1);
  });

  it("refuses a path escaping through a link, when the platform allows one", async ({ skip }) => {
    const outsideDir = await mkdtemp(join(tmpdir(), "localharness-linked-"));
    try {
      const precious = join(outsideDir, "precious.txt");
      await writeFile(precious, "precious\n", "utf8");
      const bridge = join(workspace, "bridge");
      try {
        await symlink(outsideDir, bridge, process.platform === "win32" ? "junction" : "dir");
      } catch {
        // No privilege to plant links on this platform: the lexical and
        // canonical-root checks still stand, this case cannot be exercised.
        skip();
        return;
      }
      await mkdir(journalDirectory(workspace), { recursive: true });
      const escaped = join(bridge, "precious.txt");
      const journal = {
        version: JOURNAL_VERSION,
        id: "linked",
        phase: "publishing",
        pid: await deadPid(),
        startedAt: new Date().toISOString(),
        workspaceRoot: workspace,
        entries: [
          {
            operation: "delete",
            sourceAbsolute: escaped,
            destinationAbsolute: escaped,
            sourceState: { kind: "file", sha256: "irrelevant" },
          },
        ],
      };
      await writeFile(
        join(journalDirectory(workspace), "linked.json"),
        JSON.stringify(journal),
        "utf8",
      );

      expect(await recoverJournals(workspace)).toEqual([]);
      expect(await readFile(precious, "utf8")).toBe("precious\n");
      expect(await journalCount()).toBe(1);
    } finally {
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  it("ignores a journal with an unknown version", async () => {
    await seedWorkspace();
    await mkdir(journalDirectory(workspace), { recursive: true });
    await writeFile(
      join(journalDirectory(workspace), "future.json"),
      JSON.stringify({
        version: 99,
        id: "future",
        phase: "publishing",
        pid: await deadPid(),
        startedAt: new Date().toISOString(),
        workspaceRoot: workspace,
        entries: [],
      }),
      "utf8",
    );

    expect(await recoverJournals(workspace)).toEqual([]);
    expect(await readOrMissing("kept.txt")).toBe("old kept\n");
    expect(await journalCount()).toBe(1);
  });
});

/** A pid that exists and is not this process: a long-lived sleeper. */
function livingForeignPid(): number {
  const child = execFile(process.execPath, ["-e", "setTimeout(() => {}, 60000)"]);
  child.unref();
  livingChildren.push(child.pid!);
  return child.pid!;
}

/** A pid that has certainly been reaped: a child waited out to its exit. */
async function deadPid(): Promise<number> {
  const child = execFile(process.execPath, ["-e", ""]);
  const pid = child.pid!;
  await new Promise((resolve) => child.on("exit", resolve));
  return pid;
}

const livingChildren: number[] = [];
afterEach(() => {
  for (const pid of livingChildren.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
});
