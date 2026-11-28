/** Reversible edit snapshots must never overwrite newer user changes. */

import { mkdtemp, readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  captureEditSnapshot,
  captureEditSnapshots,
  capturePatchReviewSnapshots,
  finalizeEditSnapshot,
  finalizeEditSnapshots,
  finalizePatchReviewSnapshots,
  undoEditSnapshot,
  undoEditSnapshots,
  undoPatchReviewSnapshots,
  validateEditSnapshot,
  validateEditSnapshots,
  validatePatchReviewSnapshots,
} from "../src/editing/editReview.js";

async function workspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), "localharness-review-"));
}

describe("reversible edit review", () => {
  it("restores the exact pre-edit content", async () => {
    const root = await workspace();
    const file = join(root, "f.ts");
    await writeFile(file, "before\n", "utf8");
    const before = await captureEditSnapshot(root, "f.ts");
    await writeFile(file, "after\n", "utf8");
    const review = await finalizeEditSnapshot(before);

    const result = await undoEditSnapshot(review);

    expect(result).toEqual({ status: "restored" });
    expect(await readFile(file, "utf8")).toBe("before\n");
  });

  it("refuses undo when the file changed after the reviewed edit", async () => {
    const root = await workspace();
    const file = join(root, "f.ts");
    await writeFile(file, "before\n", "utf8");
    const before = await captureEditSnapshot(root, "f.ts");
    await writeFile(file, "after\n", "utf8");
    const review = await finalizeEditSnapshot(before);
    await writeFile(file, "newer user change\n", "utf8");

    const result = await undoEditSnapshot(review);

    expect(result).toMatchObject({ status: "conflict", code: "UNDO_CONFLICT" });
    expect(await readFile(file, "utf8")).toBe("newer user change\n");
  });

  it("accepts only while the reviewed post-edit content is still current", async () => {
    const root = await workspace();
    const file = join(root, "f.ts");
    await writeFile(file, "before\n", "utf8");
    const before = await captureEditSnapshot(root, "f.ts");
    await writeFile(file, "after\n", "utf8");
    const review = await finalizeEditSnapshot(before);

    expect(await validateEditSnapshot(review)).toEqual({ status: "current" });
    await writeFile(file, "newer user change\n", "utf8");
    expect(await validateEditSnapshot(review)).toMatchObject({
      status: "conflict",
      code: "REVIEW_CONFLICT",
    });
  });
});

describe("reversible multi-file transaction review", () => {
  /** Two files edited as one transaction, snapshots taken around the writes. */
  async function transactionFixture() {
    const root = await workspace();
    await writeFile(join(root, "a.ts"), "a before\n", "utf8");
    await writeFile(join(root, "b.ts"), "b before\n", "utf8");
    const before = await captureEditSnapshots(root, ["a.ts", "b.ts"]);
    await writeFile(join(root, "a.ts"), "a after\n", "utf8");
    await writeFile(join(root, "b.ts"), "b after\n", "utf8");
    const review = await finalizeEditSnapshots(before);
    return { root, review };
  }

  it("undo restores every file of the transaction", async () => {
    const { root, review } = await transactionFixture();

    const result = await undoEditSnapshots(review);

    expect(result).toEqual({ status: "restored" });
    expect(await readFile(join(root, "a.ts"), "utf8")).toBe("a before\n");
    expect(await readFile(join(root, "b.ts"), "utf8")).toBe("b before\n");
  });

  it("one conflicting file protects the whole set: nothing is restored", async () => {
    const { root, review } = await transactionFixture();
    await writeFile(join(root, "b.ts"), "newer user change\n", "utf8");

    const result = await undoEditSnapshots(review);

    expect(result).toMatchObject({ status: "conflict", code: "UNDO_CONFLICT" });
    // The untouched file keeps its reviewed after-state — no partial undo.
    expect(await readFile(join(root, "a.ts"), "utf8")).toBe("a after\n");
    expect(await readFile(join(root, "b.ts"), "utf8")).toBe("newer user change\n");
  });

  it("accept validation fails when any file drifted after the review", async () => {
    const { root, review } = await transactionFixture();
    expect(await validateEditSnapshots(review)).toEqual({ status: "current" });

    await writeFile(join(root, "a.ts"), "drifted\n", "utf8");
    expect(await validateEditSnapshots(review)).toMatchObject({
      status: "conflict",
      code: "REVIEW_CONFLICT",
    });
  });
});

describe("reversible multi-path review", () => {
  it("undo removes created files and restores deleted files", async () => {
    const root = await workspace();
    await writeFile(join(root, "deleted.txt"), "before delete\n", "utf8");
    const before = await capturePatchReviewSnapshots(root, [
      "created.txt",
      "deleted.txt",
    ]);
    await writeFile(join(root, "created.txt"), "created\n", "utf8");
    await unlink(join(root, "deleted.txt"));
    const review = await finalizePatchReviewSnapshots(before);

    expect(await validatePatchReviewSnapshots(review)).toEqual({
      status: "current",
    });
    expect(await undoPatchReviewSnapshots(review)).toEqual({
      status: "restored",
    });
    await expect(readFile(join(root, "created.txt"), "utf8")).rejects.toThrow();
    expect(await readFile(join(root, "deleted.txt"), "utf8")).toBe(
      "before delete\n",
    );
  });

  it("protects a newer file created after a reviewed deletion", async () => {
    const root = await workspace();
    await writeFile(join(root, "file.txt"), "before\n", "utf8");
    const before = await capturePatchReviewSnapshots(root, ["file.txt"]);
    await unlink(join(root, "file.txt"));
    const review = await finalizePatchReviewSnapshots(before);
    await writeFile(join(root, "file.txt"), "newer\n", "utf8");

    expect(await undoPatchReviewSnapshots(review)).toMatchObject({
      status: "conflict",
      code: "UNDO_CONFLICT",
    });
    expect(await readFile(join(root, "file.txt"), "utf8")).toBe("newer\n");
  });
});
