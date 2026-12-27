/**
 * The "+" menu on the left of the composer. It replaces the file and image
 * icons that sat on the right: one button, a menu of the ways to add
 * something to the message, each item disabled with its reason when it does
 * not apply. The rules live in composerMenuModel.ts; this module only draws
 * them and wires the keyboard (WAI-ARIA menu button: Arrow keys, Home/End,
 * Escape back to the button, Tab out).
 */

import {
  attachBtn,
  attachHint,
  composerMenu,
  fileBtn,
  fileHint,
  mentionBtn,
  mentionHint,
  pasteBtn,
  pasteHint,
  plusBtn,
} from "./dom.js";
import {
  isMenuNavigationKey,
  nextEnabledIndex,
  type ComposerMenuState,
} from "./composerMenuModel.js";

export interface ComposerMenuActions {
  attachFiles(): void;
  mention(): void;
  uploadImage(): void;
  pasteScreenshot(): void;
}

function menuItems(): HTMLButtonElement[] {
  return [fileBtn, mentionBtn, attachBtn, pasteBtn];
}

function isOpen(): boolean {
  return composerMenu.hidden !== true;
}

export function applyComposerMenuState(state: ComposerMenuState): void {
  const rows: [HTMLButtonElement, HTMLElement, ComposerMenuState[keyof ComposerMenuState]][] = [
    [fileBtn, fileHint, state.files],
    [mentionBtn, mentionHint, state.mention],
    [attachBtn, attachHint, state.image],
    [pasteBtn, pasteHint, state.paste],
  ];
  for (const [button, hint, item] of rows) {
    button.disabled = !item.enabled;
    button.title = item.hint;
    hint.textContent = item.hint;
  }
}

export function openComposerMenu(focus: "first" | "last"): void {
  if (plusBtn.disabled) return;
  composerMenu.hidden = false;
  plusBtn.setAttribute("aria-expanded", "true");
  const enabled = menuItems().map((item) => !item.disabled);
  const index = nextEnabledIndex(enabled, -1, focus === "first" ? "ArrowDown" : "ArrowUp");
  if (index >= 0) menuItems()[index]!.focus();
}

export function closeComposerMenu(returnFocus: boolean): void {
  if (!isOpen()) return;
  composerMenu.hidden = true;
  plusBtn.setAttribute("aria-expanded", "false");
  if (returnFocus) plusBtn.focus();
}

export function wireComposerMenu(actions: ComposerMenuActions): void {
  plusBtn.addEventListener("click", () => {
    if (isOpen()) closeComposerMenu(true);
    else openComposerMenu("first");
  });
  plusBtn.addEventListener("keydown", (event: KeyboardEvent) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      openComposerMenu(event.key === "ArrowDown" ? "first" : "last");
    }
  });
  composerMenu.addEventListener("keydown", (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeComposerMenu(true);
      return;
    }
    if (event.key === "Tab") {
      closeComposerMenu(false);
      return;
    }
    if (!isMenuNavigationKey(event.key)) return;
    event.preventDefault();
    const items = menuItems();
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    const index = nextEnabledIndex(items.map((item) => !item.disabled), current, event.key);
    if (index >= 0) items[index]!.focus();
  });
  const choose = (button: HTMLButtonElement, action: () => void) => {
    button.addEventListener("click", () => {
      if (button.disabled) return;
      closeComposerMenu(false);
      action();
    });
  };
  choose(fileBtn, actions.attachFiles);
  choose(mentionBtn, actions.mention);
  choose(attachBtn, actions.uploadImage);
  choose(pasteBtn, actions.pasteScreenshot);
  // A press anywhere outside the button and its menu closes it, like a
  // native menu. Focus stays where the press put it.
  window.addEventListener("pointerdown", (event: Event) => {
    if (!isOpen()) return;
    const target = event.target as Node | null;
    const wrap = plusBtn.parentElement;
    if (target && wrap && typeof wrap.contains === "function" && wrap.contains(target)) return;
    closeComposerMenu(false);
  });
}
