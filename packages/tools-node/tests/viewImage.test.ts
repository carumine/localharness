import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { viewImageTool } from "../src/filesystem/viewImage.js";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

describe("view_image", () => {
  let workspace: string;
  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), "localharness-view-image-"));
  });
  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it("returns metadata and a provider image without putting base64 in observations", async () => {
    await writeFile(join(workspace, "pixel.png"), PNG);
    const tool = viewImageTool(workspace);
    const raw = await tool.execute({ path: "pixel.png" });

    expect(raw.error).toBeUndefined();
    expect(raw.images).toHaveLength(1);
    expect(raw.images![0]).toMatchObject({
      path: "pixel.png",
      sizeBytes: PNG.byteLength,
      width: 1,
      height: 1,
      mimeType: "image/png",
    });
    expect(raw.images![0]!.dataUrl).toMatch(/^data:image\/png;base64,/);
    const text = raw.observations.map((entry) => entry.message).join("\n");
    expect(text).toContain("pixel.png");
    expect(text).toContain("1x1");
    expect(text).toContain(`${PNG.byteLength} bytes`);
    expect(text).toContain(`sha256=${raw.images![0]!.sha256}`);
    expect(text).not.toContain("base64");
    expect(JSON.stringify(raw.observations)).not.toContain(PNG.toString("base64"));
    await expect(tool.verify({ path: "pixel.png" }, raw)).resolves.toMatchObject({
      status: "success",
    });
  });

  it("refuses escapes, non-images and oversized files as ordinary tool errors", async () => {
    await writeFile(join(workspace, "not-image.png"), "not an image");
    await writeFile(join(workspace, "big.png"), Buffer.alloc(4 * 1024 * 1024 + 1));
    const tool = viewImageTool(workspace);

    const outside = await tool.execute({ path: "../outside.png" });
    expect(outside.error?.code).toBe("PATH_OUTSIDE_WORKSPACE");
    const notImage = await tool.execute({ path: "not-image.png" });
    expect(notImage.error?.code).toBe("NOT_AN_IMAGE");
    const tooLarge = await tool.execute({ path: "big.png" });
    expect(tooLarge.error?.code).toBe("IMAGE_TOO_LARGE");
    for (const result of [outside, notImage, tooLarge]) {
      expect(result.changedPaths).toEqual([]);
      expect(result.images).toBeUndefined();
      expect(result.observations.length).toBeGreaterThan(0);
    }
  });

  it("follows a live availability callback", () => {
    let vision = false;
    const tool = viewImageTool(workspace, { isAvailable: () => vision });
    expect(tool.isAvailable?.()).toBe(false);
    vision = true;
    expect(tool.isAvailable?.()).toBe(true);
  });
});
