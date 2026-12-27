/**
 * The composer's "+" menu: which items it offers in which state, how the
 * keyboard moves through them, and the project-file picker behind
 * "Mention a project file…".
 */

import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  composerMenuState,
  MENU_HINTS,
  nextEnabledIndex,
} from "../src/webview/composerMenuModel.js";

import {
  MENTION_EXCLUDE,
  MENTION_MAX_FILES,
  mentionItems,
  pickMentionPaths,
  workspaceRelativePath,
} from "../src/view/mentionPicker.js";

/** The idle, capable window: what every other case is measured against. */
const idle = {
  turnRunning: false,
  blocked: false,
  supportsImages: true,
};

describe("composer menu state", () => {
  it("offers every attachment on an idle vision profile", () => {
    const state = composerMenuState(idle);
    expect(Object.values(state).every((item) => item.enabled)).toBe(true);
    expect(state.image.hint).toBe(MENU_HINTS.image);
    expect(state.paste.hint).toBe(MENU_HINTS.paste);
  });

  it("disables images with the reason on a text-only profile, files stay available", () => {
    const state = composerMenuState({ ...idle, supportsImages: false });
    expect(state.files.enabled).toBe(true);
    expect(state.mention.enabled).toBe(true);
    expect(state.image).toEqual({ enabled: false, hint: MENU_HINTS.noVision });
    expect(state.paste).toEqual({ enabled: false, hint: MENU_HINTS.noVision });
    expect(MENU_HINTS.noVision).toContain("--mmproj");
  });

  it("waits for the turn: nothing that would change it in flight", () => {
    const state = composerMenuState({ ...idle, turnRunning: true });
    expect([state.files, state.mention, state.image, state.paste].map((i) => i.enabled)).toEqual([
      false,
      false,
      false,
      false,
    ]);
    expect(state.files.hint).toBe(MENU_HINTS.busy);
    // The missing capability is the more useful reason when both apply.
    expect(composerMenuState({ ...idle, turnRunning: true, supportsImages: false }).image.hint).toBe(
      MENU_HINTS.noVision,
    );
  });

  it("waits for a model switch or a read-only chat", () => {
    const switching = composerMenuState({ ...idle, blocked: true });
    expect(Object.values(switching).every((item) => !item.enabled)).toBe(true);
    expect(switching.files.hint).toBe(MENU_HINTS.busy);
    expect(composerMenuState({ ...idle, blocked: true, turnRunning: true }).files.enabled).toBe(false);
  });
});

describe("menu keyboard navigation", () => {
  const enabled = [true, true, false, true];
  it("skips disabled items and wraps", () => {
    expect(nextEnabledIndex(enabled, -1, "ArrowDown")).toBe(0);
    expect(nextEnabledIndex(enabled, -1, "ArrowUp")).toBe(3);
    expect(nextEnabledIndex(enabled, 1, "ArrowDown")).toBe(3);
    expect(nextEnabledIndex(enabled, 3, "ArrowDown")).toBe(0);
    expect(nextEnabledIndex(enabled, 0, "ArrowUp")).toBe(3);
    expect(nextEnabledIndex(enabled, 2, "Home")).toBe(0);
    expect(nextEnabledIndex(enabled, 0, "End")).toBe(3);
  });

  it("returns -1 when nothing is enabled", () => {
    expect(nextEnabledIndex([false, false], -1, "ArrowDown")).toBe(-1);
    expect(nextEnabledIndex([], -1, "Home")).toBe(-1);
  });
});

describe("mention picker", () => {
  const root = join("/", "ws");
  it("keeps workspace files only, relative and with forward slashes", () => {
    expect(workspaceRelativePath(root, join(root, "src", "a.ts"))).toBe("src/a.ts");
    expect(workspaceRelativePath(root, root)).toBeUndefined();
    expect(workspaceRelativePath(root, join("/", "other", "b.ts"))).toBeUndefined();
  });

  it("lists by name with the folder as description, sorted", () => {
    const items = mentionItems(root, [
      { fsPath: join(root, "src", "z.ts") },
      { fsPath: join(root, "README.md") },
      { fsPath: join("/", "elsewhere.ts") },
    ]);
    expect(items).toEqual([
      { label: "README.md", path: "README.md" },
      { label: "z.ts", description: "src", path: "src/z.ts" },
    ]);
  });

  it("asks VS Code with the exclusions and returns the picked paths, [] on cancel", async () => {
    let asked: { exclude: string; max: number } | undefined;
    const deps = (pick: "all" | "none") => ({
      findFiles: async (exclude: string, max: number) => {
        asked = { exclude, max };
        return [{ fsPath: join(root, "docs", "my note.md") }, { fsPath: join(root, "a.ts") }];
      },
      showQuickPick: async <T>(items: T[]) => (pick === "all" ? items : undefined),
    });
    expect(await pickMentionPaths(root, deps("all"))).toEqual(["a.ts", "docs/my note.md"]);
    expect(asked).toEqual({ exclude: MENTION_EXCLUDE, max: MENTION_MAX_FILES });
    expect(MENTION_EXCLUDE).toContain("node_modules");
    expect(await pickMentionPaths(root, deps("none"))).toEqual([]);
  });
});
