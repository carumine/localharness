/**
 * The version the CLI reports: from package.json in a checkout, from the
 * constant the standalone build writes into the bundle otherwise.
 */

import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bundledVersion, cliVersion } from "../src/version.js";

describe("cli version", () => {
  it("has no bundled version outside the standalone build", () => {
    expect(bundledVersion()).toBeUndefined();
  });

  it("reads the package.json it is given, and says unknown without one", async () => {
    const dir = await mkdtemp(join(tmpdir(), "localharness-version-"));
    await writeFile(join(dir, "package.json"), JSON.stringify({ version: "9.8.7" }), "utf8");
    expect(await cliVersion(join(dir, "package.json"))).toBe("9.8.7");
    expect(await cliVersion(join(dir, "missing.json"))).toBe("unknown");
  });
});
