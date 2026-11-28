/**
 * readScannableText must decide on size BEFORE reading. Checking the buffer
 * afterwards gave the same answer, which is why no behavioural test caught
 * it: a search that walked past an 87 MB executable read it whole and threw
 * it away. The spy is the only way to see the difference.
 */

import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readScannableText } from "../src/common.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});

describe("readScannableText", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "localharness-scannable-"));
    vi.mocked(readFile).mockClear();
  });

  it("refuses a file over the cap without reading it", async () => {
    const big = join(dir, "big.txt");
    await writeFile(big, "x".repeat(2048), "utf8");
    vi.mocked(readFile).mockClear();

    expect(await readScannableText(big, 1024)).toBeUndefined();
    expect(readFile).not.toHaveBeenCalled();
  });

  it("returns the text of a small file", async () => {
    const small = join(dir, "small.ts");
    await writeFile(small, "export const a = 1;\n", "utf8");
    expect(await readScannableText(small, 1024)).toBe("export const a = 1;\n");
  });

  it("refuses a binary file and a missing one", async () => {
    const binary = join(dir, "blob.bin");
    await writeFile(binary, Buffer.from([0x54, 0x00, 0x01]));
    expect(await readScannableText(binary, 1024)).toBeUndefined();
    expect(await readScannableText(join(dir, "absent.txt"), 1024)).toBeUndefined();
  });
});
