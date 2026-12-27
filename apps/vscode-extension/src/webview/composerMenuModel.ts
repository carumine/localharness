/**
 * What the composer's "+" menu offers, and how the keyboard moves through it.
 * Pure: no DOM and no VS Code API, so the rules are testable under vitest and
 * the DOM wiring in composerMenu.ts only applies them.
 *
 * The functions behind the items are the composer's existing ones — the
 * workspace file picker, @ mentions, image upload and clipboard paste — and so
 * are their readiness rules: nothing that would change a turn in flight, and
 * no image on a server that reports no vision.
 */

export interface ComposerMenuInputs {
  /** A turn is running: the items that would change it have to wait. */
  turnRunning: boolean;
  /** A profile switch is pending, or this chat is read-only. */
  blocked: boolean;
  /** The host's verdict on vision for the active profile. */
  supportsImages: boolean;
}

export interface ComposerMenuItemState {
  enabled: boolean;
  /** The second line of the item: what it does, or why it is unavailable. */
  hint: string;
}

export interface ComposerMenuState {
  files: ComposerMenuItemState;
  mention: ComposerMenuItemState;
  image: ComposerMenuItemState;
  paste: ComposerMenuItemState;
}

export const MENU_HINTS = {
  files: "File picker; added as @ mentions",
  mention: "Search the workspace by name",
  image: "PNG, JPEG, WebP or GIF from disk",
  paste: "From the clipboard; Ctrl+V in the message works too",
  busy: "Available when the current turn ends",
  blocked: "Not available while a model switch is pending or the chat is read-only",
  noVision:
    "Not supported by this profile: llama.cpp needs --mmproj; a remote endpoint needs model.supportsImages: true",
} as const;

export function composerMenuState(inputs: ComposerMenuInputs): ComposerMenuState {
  const { turnRunning, blocked, supportsImages } = inputs;
  // Every item changes the message or starts an attachment, so all wait for
  // anything that would alter the turn in flight.
  const locked = turnRunning || blocked;
  const busy = { enabled: false, hint: MENU_HINTS.busy };
  const imageState = (ready: string): ComposerMenuItemState =>
    !supportsImages
      ? { enabled: false, hint: MENU_HINTS.noVision }
      : locked
        ? busy
        : { enabled: true, hint: ready };
  return {
    files: locked ? busy : { enabled: true, hint: MENU_HINTS.files },
    mention: locked ? busy : { enabled: true, hint: MENU_HINTS.mention },
    image: imageState(MENU_HINTS.image),
    paste: imageState(MENU_HINTS.paste),
  };
}

export type MenuNavigationKey = "ArrowDown" | "ArrowUp" | "Home" | "End";

export function isMenuNavigationKey(key: string): key is MenuNavigationKey {
  return key === "ArrowDown" || key === "ArrowUp" || key === "Home" || key === "End";
}

/**
 * The item a navigation key lands on, skipping disabled ones and wrapping
 * around like VS Code's own menus. `from` is the focused index, -1 when focus
 * is still on the "+" button. Returns -1 when no item is enabled.
 */
export function nextEnabledIndex(
  enabled: readonly boolean[],
  from: number,
  key: MenuNavigationKey,
): number {
  const count = enabled.length;
  if (!enabled.some(Boolean)) return -1;
  if (key === "Home") return enabled.indexOf(true);
  if (key === "End") return enabled.lastIndexOf(true);
  const step = key === "ArrowDown" ? 1 : -1;
  let index = from < 0 ? (step === 1 ? -1 : count) : from;
  for (let i = 0; i < count; i++) {
    index = (index + step + count) % count;
    if (enabled[index]) return index;
  }
  return -1;
}
