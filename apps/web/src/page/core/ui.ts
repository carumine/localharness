/**
 * Small pieces every part of the page draws with: toasts, the clipboard,
 * action buttons and chips, and the hooks the Markdown renderer needs.
 */
import { icon, type MarkdownHooks } from "@localharness/markdown";
import { toasts } from "./dom.js";
import { ICON } from "./icons.js";
import { t } from "./preferences.js";

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function showToast(message: string, kind: "info" | "error" = "info"): { dismiss(): void } {
  const node = document.createElement("div");
  node.className = `toast${kind === "error" ? " error" : ""}`;
  node.setAttribute("role", kind === "error" ? "alert" : "status");
  node.textContent = message;
  toasts.appendChild(node);
  while (toasts.childElementCount > 3) toasts.firstElementChild?.remove();
  const dismiss = (): void => {
    if (!node.isConnected || node.classList.contains("leaving")) return;
    node.classList.add("leaving");
    window.setTimeout(() => node.remove(), 240);
  };
  window.setTimeout(dismiss, kind === "error" ? 6500 : 3600);
  return { dismiss };
}

/**
 * Put text on the clipboard, with a fallback for surfaces that refuse the API.
 *
 * The async clipboard is refused on plain-HTTP pages that are not loopback and
 * may be refused by a desktop shell's permission policy; a selected, hidden
 * textarea and `execCommand` still work there.
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    let copied = false;
    try {
      copied = document.execCommand("copy");
    } catch {
      copied = false;
    }
    area.remove();
    return copied;
  }
}

export const markdownHooks: MarkdownHooks = {
  get labels() {
    return { copyCode: t("copyCode"), copied: t("copied"), code: t("codeLabel") };
  },
  copy: copyText,
};

export function actionButton(path: string, label: string, onClick: (button: HTMLButtonElement) => void): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "action-button";
  button.title = label;
  button.setAttribute("aria-label", label);
  button.appendChild(icon(path));
  button.addEventListener("click", () => onClick(button));
  return button;
}

/** Brief confirmation on a button that just did something invisible, like copying. */
export function flashDone(button: HTMLButtonElement, path: string): void {
  button.classList.add("done");
  button.replaceChildren(icon(ICON.check));
  window.setTimeout(() => {
    button.classList.remove("done");
    button.replaceChildren(icon(path));
  }, 1500);
}

export function chip(text: string, path: string | undefined, className = "", title = ""): HTMLElement {
  const node = document.createElement("span");
  node.className = `chip${className ? ` ${className}` : ""}`;
  if (path) node.appendChild(icon(path));
  node.appendChild(document.createTextNode(text));
  if (title) node.title = title;
  return node;
}
