/**
 * The `/` menu of the composer: typing `/` at the start of an empty box lists
 * the chat commands the host accepts, filtered as the word grows. The list
 * comes from the host (`chat_commands`), so the menu can never offer a command
 * the session would refuse.
 *
 * Keys while the menu is open: ↑/↓ move, Tab completes, Enter completes a
 * partial word and sends a complete one, Escape closes.
 */

import { input } from "./dom.js";

interface SlashCommand {
  name: string;
  usage: string;
  summary: string;
}

const menu = document.getElementById("slashMenu") as HTMLDivElement | null;
let commands: SlashCommand[] = [];
let shown: SlashCommand[] = [];
let active = 0;

/** The host's catalogue; anything malformed is dropped. */
export function setSlashCommands(list: unknown): void {
  commands = Array.isArray(list)
    ? list.filter(
        (item): item is SlashCommand =>
          !!item &&
          typeof item.name === "string" &&
          typeof item.usage === "string" &&
          typeof item.summary === "string",
      )
    : [];
  updateSlashMenu();
}

export function closeSlashMenu(): void {
  if (!menu || menu.hidden) return;
  menu.hidden = true;
  menu.replaceChildren();
  setActiveDescendant(undefined);
}

/** Re-read the box: open, filter or close the menu. */
export function updateSlashMenu(): void {
  const match = /^\/([a-z0-9_-]*)$/iu.exec(input.value);
  if (!menu || !match || commands.length === 0 || input.disabled) {
    closeSlashMenu();
    return;
  }
  const prefix = match[1]!.toLowerCase();
  shown = commands.filter((command) => command.name.startsWith(prefix));
  if (shown.length === 0) {
    closeSlashMenu();
    return;
  }
  active = Math.min(active, shown.length - 1);
  render();
}

function render(): void {
  if (!menu) return;
  menu.replaceChildren(
    ...shown.map((command, index) => {
      const item = document.createElement("button");
      item.type = "button";
      item.className = `menu-item${index === active ? " active" : ""}`;
      item.id = `slash-${command.name}`;
      item.setAttribute("role", "option");
      item.setAttribute("aria-selected", index === active ? "true" : "false");
      item.tabIndex = -1;
      const text = document.createElement("span");
      text.className = "mi-text";
      const usage = document.createElement("span");
      usage.textContent = command.usage;
      const hint = document.createElement("span");
      hint.className = "mi-hint";
      hint.textContent = command.summary;
      text.append(usage, hint);
      item.appendChild(text);
      // mousedown, not click: the box keeps the focus.
      item.addEventListener("mousedown", (event) => {
        event.preventDefault();
        choose(command);
      });
      return item;
    }),
  );
  menu.hidden = false;
  setActiveDescendant(`slash-${shown[active]!.name}`);
}

/** The highlighted item, for screen readers; a reduced DOM may lack the methods. */
function setActiveDescendant(id: string | undefined): void {
  if (id === undefined) input.removeAttribute?.("aria-activedescendant");
  else input.setAttribute?.("aria-activedescendant", id);
}

/** Put the command in the box, with a space when it takes arguments. */
function choose(command: SlashCommand): void {
  input.value = `/${command.name}${command.usage.includes(" ") ? " " : ""}`;
  closeSlashMenu();
  input.focus();
  input.setSelectionRange?.(input.value.length, input.value.length);
}

/** Handle a key while the menu is open; true when the key was consumed. */
export function slashMenuKey(event: KeyboardEvent): boolean {
  if (!menu || menu.hidden || shown.length === 0) return false;
  switch (event.key) {
    case "ArrowDown":
      active = (active + 1) % shown.length;
      render();
      event.preventDefault();
      return true;
    case "ArrowUp":
      active = (active - 1 + shown.length) % shown.length;
      render();
      event.preventDefault();
      return true;
    case "Escape":
      closeSlashMenu();
      event.preventDefault();
      return true;
    case "Tab":
      choose(shown[active]!);
      event.preventDefault();
      return true;
    case "Enter": {
      if (event.shiftKey) return false;
      const typed = input.value.slice(1).toLowerCase();
      const chosen = shown[active]!;
      // A complete word is sent as it is; a partial one is completed first.
      if (typed === chosen.name) {
        closeSlashMenu();
        return false;
      }
      choose(chosen);
      event.preventDefault();
      return true;
    }
    default:
      return false;
  }
}
