import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const mainSource = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");

/**
 * The quit path, asserted on the source because it cannot be exercised here:
 * `main.ts` imports electron, which needs a real app process.
 *
 * What it protects is not cosmetic. `before-quit` cancels the quit and then
 * runs the shutdown that flushes the transcript and stops llama.cpp, MCP and
 * LSP children. Anything that throws between those two points leaves the app
 * running with no window and its child processes alive.
 */
describe("desktop shutdown", () => {
  it("drops the window handle once the window is gone", () => {
    // Closing the window is what leads to `window-all-closed` → app.quit() →
    // `before-quit`, so by the time the quit handler runs the handle it held is
    // a destroyed object, and every method on one of those throws.
    expect(mainSource).toMatch(/window\.on\("closed", \(\) => \{\s*window = undefined;/);
  });

  it("never lets hiding the window abort the shutdown", () => {
    expect(mainSource).toContain("if (window && !window.isDestroyed()) window.hide();");
    expect(mainSource).toMatch(/event\.preventDefault\(\);\s*try \{/);
    expect(mainSource).toContain("void stopHost().finally(() => app.quit());");
  });
});

describe("renderer trust boundary", () => {
  it("exposes no IPC channel to the page", () => {
    // Mode and workspace are menu actions. The bridge that offered the same two
    // through the renderer was invoked by nothing — the page is the browser's
    // page and carries no desktop controls — so it was a channel out of the
    // window with no caller, not a feature.
    expect(mainSource).not.toContain("ipcMain");
    expect(mainSource).not.toMatch(/preload:/);
  });
});
