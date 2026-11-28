import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const EXPECTED_SHA256 = {
  swift: "0258a7ef17303a8079ffe0748b3583d59656b5c3e8653fca7b6451b3e6689eb2",
  lua: "df08a1704e504c70b8dba4a3e6f8e0c99a4fb94e1b1693d2969f53141d09f0d4",
};

/** Fail the build before an unreviewed vendored binary reaches an artifact. */
export async function verifyVendoredWasm(packageRoot, grammars) {
  for (const grammar of grammars) {
    const expected = EXPECTED_SHA256[grammar];
    if (!expected) {
      throw new Error(`no reviewed checksum for vendored grammar: ${grammar}`);
    }
    const source = join(packageRoot, "vendor", `tree-sitter-${grammar}.wasm`);
    const actual = createHash("sha256").update(await readFile(source)).digest("hex");
    if (actual !== expected) {
      throw new Error(
        `vendored grammar checksum mismatch for ${grammar}: expected ${expected}, got ${actual}`,
      );
    }
  }
}
