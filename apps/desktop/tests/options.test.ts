import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseDesktopOptions } from "../src/options.js";

describe("desktop options", () => {
  it("extracts LocalHarness flags and ignores Electron flags", () => {
    const workspace = resolve("fixtures", "app");
    expect(parseDesktopOptions([
      ".",
      "--inspect=0",
      "--workspace",
      workspace,
      "--profile",
      "local",
    ])).toEqual({ workspace, profile: "local" });
  });

  it("rejects a LocalHarness flag without a value", () => {
    expect(() => parseDesktopOptions(["--workspace"])).toThrow(/requires a value/);
  });
});
