import {
  chmod,
  mkdtemp,
  readFile,
  readdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { statKind } from "../src/common.js";
import { commitMutations, restoreStates } from "../src/editing/patch/commit.js";
import { assertStatesCurrent } from "../src/editing/patch/plan.js";
import { planDiff } from "./support/diffPlan.js";

async function workspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), "localharness-patch-transaction-"));
}

async function stagingEntries(root: string): Promise<string[]> {
  return (await readdir(root)).filter((entry) => entry.includes(".localharness-") && entry.endsWith(".tmp"));
}

describe("transaction optimistic concurrency", () => {
  it("rejects a same-size rewrite after planning instead of trusting metadata", async () => {
    const root = await workspace();
    const path = join(root, "same-size.txt");
    await writeFile(path, "old\n", "utf8");
    const plan = await planDiff(root, `*** Update File: same-size.txt
@@
-old
+new`);

    await writeFile(path, "bad\n", "utf8");

    await expect(assertStatesCurrent(plan.before)).rejects.toMatchObject({
      code: "PATCH_CONFLICT",
    });
  });

  it("rejects a destination that appeared after an Add File was planned", async () => {
    const root = await workspace();
    const path = join(root, "appeared.txt");
    const plan = await planDiff(root, `*** Add File: appeared.txt
+planned`);

    await writeFile(path, "bystander\n", "utf8");

    await expect(assertStatesCurrent(plan.before)).rejects.toMatchObject({
      code: "PATCH_CONFLICT",
    });
    expect(await readFile(path, "utf8")).toBe("bystander\n");
  });
});

describe("transaction commit publication", () => {
  it("atomically replaces an existing file and preserves its executable mode", async () => {
    const root = await workspace();
    const path = join(root, "script.sh");
    await writeFile(path, "old\n", "utf8");
    if (process.platform !== "win32") await chmod(path, 0o755);
    const beforeMode = (await stat(path)).mode & 0o777;
    const plan = await planDiff(root, `*** Update File: script.sh
@@
-old
+new`);

    await commitMutations(root, [plan.mutations[0]!]);

    expect(await readFile(path, "utf8")).toBe("new\n");
    if (process.platform !== "win32") {
      expect((await stat(path)).mode & 0o777).toBe(beforeMode);
    }
    expect(await stagingEntries(root)).toEqual([]);
  });

  it("does not clobber an Add File destination that appears after planning", async () => {
    const root = await workspace();
    const path = join(root, "new.txt");
    const plan = await planDiff(root, `*** Add File: new.txt
+planned`);
    await writeFile(path, "bystander\n", "utf8");

    await expect(commitMutations(root, [plan.mutations[0]!])).rejects.toMatchObject({
      code: "EEXIST",
    });

    expect(await readFile(path, "utf8")).toBe("bystander\n");
    expect(await stagingEntries(root)).toEqual([]);
  });

  it("does not clobber a move destination that appears after planning", async () => {
    const root = await workspace();
    const source = join(root, "source.txt");
    const destination = join(root, "destination.txt");
    await writeFile(source, "source\n", "utf8");
    const plan = await planDiff(root, `*** Update File: source.txt
*** Move to: destination.txt`);
    await writeFile(destination, "bystander\n", "utf8");

    await expect(commitMutations(root, [plan.mutations[0]!])).rejects.toMatchObject({
      code: "EEXIST",
    });

    expect(await readFile(source, "utf8")).toBe("source\n");
    expect(await readFile(destination, "utf8")).toBe("bystander\n");
    expect(await stagingEntries(root)).toEqual([]);
  });

  it("restores the first mutation when a later commit fails", async () => {
    const root = await workspace();
    const existing = join(root, "existing.txt");
    const blocker = join(root, "blocked");
    await writeFile(existing, "old\n", "utf8");
    const plan = await planDiff(root, `*** Update File: existing.txt
@@
-old
+new
*** Add File: blocked/second.txt
+second`);
    // Simulate external interference after planning. The first mutation can
    // commit, while mkdir() for the second one must fail because its parent is
    // now a file.
    await writeFile(blocker, "external\n", "utf8");

    let failure: unknown;
    try {
      await commitMutations(root, plan.mutations);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeDefined();

    const rollback = await restoreStates(plan.before);
    expect(rollback).toEqual({ ok: true, errors: [] });
    expect(await readFile(existing, "utf8")).toBe("old\n");
    expect(await readFile(blocker, "utf8")).toBe("external\n");
    expect(await statKind(join(root, "blocked", "second.txt"))).toBe("missing");
    expect(await stagingEntries(root)).toEqual([]);
  });

  it("restores content and executable mode after a delete is rolled back", async () => {
    const root = await workspace();
    const script = join(root, "run.sh");
    const blocker = join(root, "blocked");
    await writeFile(script, "#!/bin/sh\nexit 0\n", "utf8");
    if (process.platform !== "win32") await chmod(script, 0o755);
    const beforeMode = (await stat(script)).mode & 0o777;
    const plan = await planDiff(root, `*** Delete File: run.sh
*** Add File: blocked/second.txt
+second`);
    await writeFile(blocker, "external\n", "utf8");

    let failure: unknown;
    try {
      await commitMutations(root, plan.mutations);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeDefined();

    expect(await restoreStates(plan.before)).toEqual({ ok: true, errors: [] });
    expect(await readFile(script, "utf8")).toBe("#!/bin/sh\nexit 0\n");
    if (process.platform !== "win32") {
      expect((await stat(script)).mode & 0o777).toBe(beforeMode);
    }
    expect(await stagingEntries(root)).toEqual([]);
  });
});
