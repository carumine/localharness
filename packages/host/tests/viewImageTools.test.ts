import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { validateConfig } from "@localharness/core";
import { composeHostTools } from "../src/tools.js";

function viewImage(supportsImages?: boolean | (() => boolean)) {
  return composeHostTools({
    workspaceRoot: tmpdir(),
    config: validateConfig({}),
    supportsImages,
  }).find((tool) => tool.spec.name === "view_image");
}

describe("view_image in the host catalogue", () => {
  it("is absent without vision and present with it", () => {
    expect(viewImage(false)).toBeUndefined();
    expect(viewImage()).toBeUndefined();
    expect(viewImage(true)).toBeDefined();
  });

  it("keeps availability live when the probe changes", () => {
    let vision = false;
    const tool = viewImage(() => vision);
    expect(tool).toBeDefined();
    expect(tool?.isAvailable?.()).toBe(false);
    vision = true;
    expect(tool?.isAvailable?.()).toBe(true);
  });
});
