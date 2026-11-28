import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { externalLink } from "../src/window/links.js";
import {
  DEFAULT_WINDOW_STATE,
  MIN_HEIGHT,
  MIN_WIDTH,
  readWindowState,
  restoreWindowState,
  writeWindowState,
} from "../src/window/windowState.js";

const laptop = [{ x: 0, y: 0, width: 1920, height: 1040 }];
const twoScreens = [...laptop, { x: 1920, y: 0, width: 2560, height: 1400 }];

describe("window state", () => {
  it("restores a window that is still on a screen", () => {
    expect(restoreWindowState({ x: 100, y: 50, width: 1400, height: 900, maximized: true }, laptop)).toEqual({
      x: 100, y: 50, width: 1400, height: 900, maximized: true,
    });
  });

  it("drops the position of a window left on a monitor that is gone", () => {
    const stored = { x: 2400, y: 100, width: 1400, height: 900, maximized: false };
    expect(restoreWindowState(stored, twoScreens).x).toBe(2400);
    const restored = restoreWindowState(stored, laptop);
    expect(restored.x).toBeUndefined();
    expect(restored.y).toBeUndefined();
    expect(restored.width).toBe(1400);
  });

  it("keeps sizes between the layout's minimum and the largest screen", () => {
    const tiny = restoreWindowState({ width: 200, height: 100 }, laptop);
    expect([tiny.width, tiny.height]).toEqual([MIN_WIDTH, MIN_HEIGHT]);
    const huge = restoreWindowState({ width: 9000, height: 9000 }, laptop);
    expect([huge.width, huge.height]).toEqual([1920, 1040]);
  });

  it("falls back to the default for anything that is not a state", () => {
    for (const stored of [null, "x", 42, [], { width: "wide" }]) {
      const restored = restoreWindowState(stored, laptop);
      expect(restored.maximized).toBe(false);
      expect(restored.width).toBe(DEFAULT_WINDOW_STATE.width);
    }
  });

  it("round-trips through its file, and survives a missing one", async () => {
    const directory = await mkdtemp(join(tmpdir(), "localharness-window-"));
    const path = join(directory, "window-state.json");
    expect(await readWindowState(path, laptop)).toEqual(DEFAULT_WINDOW_STATE);
    await writeWindowState(path, { x: 10, y: 20, width: 1000, height: 700, maximized: false });
    expect(JSON.parse(await readFile(path, "utf8")).width).toBe(1000);
    expect(await readWindowState(path, laptop)).toEqual({ x: 10, y: 20, width: 1000, height: 700, maximized: false });
  });
});

describe("links that leave the app", () => {
  it("opens web pages and mail in the system", () => {
    expect(externalLink("https://example.org/a?b=1")).toBe("https://example.org/a?b=1");
    expect(externalLink("http://192.168.50.11:3000/")).toBe("http://192.168.50.11:3000/");
    expect(externalLink("mailto:a@b.it")).toBe("mailto:a@b.it");
  });

  it("never opens files, scripts or application protocols", () => {
    for (const url of ["file:///C:/Windows/system32/calc.exe", "javascript:alert(1)", "ms-settings:privacy", "vscode://x", "not a url", String.raw`\server\share`]) {
      expect(externalLink(url)).toBeUndefined();
    }
  });
});
