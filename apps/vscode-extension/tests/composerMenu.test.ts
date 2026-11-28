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
  remoteItemHint,
  viewerTextItemHint,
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
  mirroring: false,
  hubLabel: "",
  acceptsInput: true,
};

describe("composer menu state", () => {
  it("offers everything on an idle vision profile", () => {
    const state = composerMenuState(idle);
    // The mailbox is the one item that needs a copy already running, so it is the
    // one not offered yet — and its hint names the switch to turn on first.
    const { viewerText, ...addsAndRemote } = state;
    expect(Object.values(addsAndRemote).every((item) => item.enabled)).toBe(true);
    expect(state.image.hint).toBe(MENU_HINTS.image);
    expect(viewerText).toEqual({ enabled: false, hint: MENU_HINTS.viewerTextNeedsMirror });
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

  it("keeps remote control live during a turn: copying changes nothing in flight", () => {
    // This is the one item that does not wait. Someone reaches for it exactly
    // while the model is working — that is when they want it on their phone.
    expect(composerMenuState({ ...idle, turnRunning: true }).remote.enabled).toBe(true);
  });

  it("waits for a model switch or a read-only chat, where there is nothing to mirror", () => {
    const switching = composerMenuState({ ...idle, blocked: true });
    expect(switching.remote).toEqual({ enabled: false, hint: MENU_HINTS.blocked });
    expect(composerMenuState({ ...idle, blocked: true, turnRunning: true }).remote.enabled).toBe(false);
  });

  it("says where the copy is going once it is going", () => {
    const on = composerMenuState({ ...idle, mirroring: true, hubLabel: "pi.local:8080" });
    expect(on.remote.enabled).toBe(true);
    expect(on.remote.hint).toBe(`${MENU_HINTS.remoteOn}: pi.local:8080`);
    expect(remoteItemHint(true, "")).toBe(MENU_HINTS.remoteOn);
    expect(remoteItemHint(false, "pi.local:8080")).toBe(MENU_HINTS.remote);
    // The promise the whole feature rests on, in the item's own second line: what
    // comes back is text, and nothing runs on either machine by itself.
    expect(MENU_HINTS.remote).toContain("nothing runs there");
    expect(MENU_HINTS.remote).toContain("it can leave text");
  });

  it("offers the mailbox only with a copy running, and says which way it is set", () => {
    const open = composerMenuState({ ...idle, mirroring: true, acceptsInput: true });
    expect(open.viewerText).toEqual({ enabled: true, hint: MENU_HINTS.viewerTextOn });
    // Closed is a state the owner chose, so the item stays clickable: the way back
    // open has to be as reachable as the way it was closed.
    expect(composerMenuState({ ...idle, mirroring: true, acceptsInput: false }).viewerText).toEqual({
      enabled: true,
      hint: MENU_HINTS.viewerTextOff,
    });
    // With no copy there is no hub to refuse the text: the item explains instead.
    expect(viewerTextItemHint(false, true)).toBe(MENU_HINTS.viewerTextNeedsMirror);
    expect(composerMenuState({ ...idle, blocked: true, mirroring: true }).viewerText).toEqual({
      enabled: false,
      hint: MENU_HINTS.blocked,
    });
    // Both lines say what actually happens to the words, not "remote control".
    expect(MENU_HINTS.viewerTextOn).toContain("draft");
    expect(MENU_HINTS.viewerTextOff).toContain("refuses");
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
