import { describe, expect, it } from "vitest";
import { diffHunks, diffLines } from "../src/editing/patch/lineDiff.js";

describe("diffLines", () => {
  it("puts deletions before insertions inside a changed block", () => {
    expect(diffLines(["a", "old", "z"], ["a", "new", "z"])).toEqual([
      { kind: "equal", before: 0, after: 0 },
      { kind: "delete", before: 1 },
      { kind: "insert", after: 1 },
      { kind: "equal", before: 2, after: 2 },
    ]);
  });

  it("refuses a middle too large to diff within its bound", () => {
    const before = Array.from({ length: 1_500 }, (_, index) => `b${index}`);
    const after = Array.from({ length: 1_500 }, (_, index) => `a${index}`);
    expect(diffLines(before, after)).toBeUndefined();
  });

  it("stays cheap when only the ends differ from a long common body", () => {
    const body = Array.from({ length: 50_000 }, (_, index) => `line ${index}`);
    const edits = diffLines(["head", ...body], ["HEAD", ...body]);
    expect(edits?.filter((edit) => edit.kind !== "equal")).toHaveLength(2);
  });
});

describe("diffHunks", () => {
  it("returns no hunks for identical input", () => {
    expect(diffHunks(["a", "b"], ["a", "b"])).toEqual([]);
  });

  it("keeps the requested context and positions on both sides", () => {
    const before = ["1", "2", "3", "4", "5", "6", "7", "8"];
    const after = ["1", "2", "3", "4", "five", "6", "7", "8"];
    expect(diffHunks(before, after, 2)).toEqual([
      {
        beforeStart: 2,
        beforeLength: 5,
        afterStart: 2,
        afterLength: 5,
        lines: [" 3", " 4", "-5", "+five", " 6", " 7"],
      },
    ]);
  });

  it("merges changes closer than twice the context and splits distant ones", () => {
    const before = Array.from({ length: 20 }, (_, index) => `${index}`);
    const near = [...before];
    near[5] = "x";
    near[8] = "y";
    expect(diffHunks(before, near, 2)).toHaveLength(1);

    const far = [...before];
    far[2] = "x";
    far[15] = "y";
    const hunks = diffHunks(before, far, 2)!;
    expect(hunks).toHaveLength(2);
    expect(hunks[1]!.beforeStart).toBe(13);
    expect(hunks[1]!.afterStart).toBe(13);
  });

  it("reports an insertion with its position in both versions", () => {
    const hunks = diffHunks(["a", "b"], ["a", "inserted", "b"], 0)!;
    expect(hunks).toEqual([
      { beforeStart: 1, beforeLength: 0, afterStart: 1, afterLength: 1, lines: ["+inserted"] },
    ]);
  });
});
