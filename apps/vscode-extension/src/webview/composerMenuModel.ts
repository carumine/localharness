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
  /**
   * A profile switch is pending, or this chat is read-only. Unlike a running
   * turn this stops the remote-control item too: a chat that is being rebuilt
   * or may not be written has nothing to mirror.
   */
  blocked: boolean;
  /** The host's verdict on vision for the active profile. */
  supportsImages: boolean;
  /** The mirror is lit, so the item is the way to put it out. */
  mirroring: boolean;
  /** Where the copy goes, as `hub · machine`; empty until the host says so. */
  hubLabel: string;
  /** Whether this machine is offering its mailbox to a viewer right now. */
  acceptsInput: boolean;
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
  remote: ComposerMenuItemState;
  viewerText: ComposerMenuItemState;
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
  remote: "Copy this chat to another device; it can leave text, nothing runs there",
  remoteOn: "Mirroring — click to stop sending",
  viewerTextOn: "Mailbox open — a viewer's text arrives here as a draft; click to close it",
  viewerTextOff: "Mailbox closed — the hub refuses their text; click to open it again",
  viewerTextNeedsMirror: "Only while this chat is being copied: turn on Mirror this chat first",
} as const;

/** What the remote item says while the mirror is lit, with the hub it goes to. */
export function remoteItemHint(mirroring: boolean, hubLabel: string): string {
  if (!mirroring) return MENU_HINTS.remote;
  return hubLabel === ""
    ? MENU_HINTS.remoteOn
    : `${MENU_HINTS.remoteOn}: ${hubLabel}`;
}

/**
 * What the mailbox item says. It is a second switch on purpose: sending a copy and
 * taking words back are two different decisions, and someone who wants the first
 * without the second has to be able to say so — which is also what `/remote input`
 * is for in the CLI. Closed, the hub refuses the text instead of queueing it, so
 * the other screen loses its box rather than filling a mailbox nobody reads.
 */
export function viewerTextItemHint(mirroring: boolean, acceptsInput: boolean): string {
  if (!mirroring) return MENU_HINTS.viewerTextNeedsMirror;
  return acceptsInput ? MENU_HINTS.viewerTextOn : MENU_HINTS.viewerTextOff;
}

export function composerMenuState(inputs: ComposerMenuInputs): ComposerMenuState {
  const { turnRunning, blocked, supportsImages, mirroring, hubLabel, acceptsInput } = inputs;
  // The four "add something" items wait for anything that would alter the turn
  // in flight; the mirror is not one of them (see `remote` below).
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
    // Turning the mirror on or off copies events; it changes nothing about the
    // turn that is running, so it stays reachable during one — which is exactly
    // when someone on a phone wants it. A pending model switch or a read-only
    // chat is different: there the session is being rebuilt, or must not be
    // written at all, and there is nothing to mirror.
    remote: blocked
      ? { enabled: false, hint: MENU_HINTS.blocked }
      : {
          enabled: true,
          hint: remoteItemHint(mirroring, hubLabel),
        },
    // The mailbox belongs to a copy that is running: with the mirror dark there is
    // no hub to refuse the text, so the item says what to do first instead of
    // pretending to be a switch. A pending model switch blocks it with the rest,
    // because then this session is being rebuilt and its copy is not settled.
    viewerText: blocked
      ? { enabled: false, hint: MENU_HINTS.blocked }
      : {
          enabled: mirroring,
          hint: viewerTextItemHint(mirroring, acceptsInput),
        },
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
