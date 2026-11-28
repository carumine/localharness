/**
 * Keyboard: Esc stops what is happening, Ctrl+Shift+O starts over, "/" and
 * Ctrl+K go where the typing happens. None of them fire while a dialog is
 * open, which has its own Esc.
 */
import { historySearch, prompt } from "../core/dom.js";
import { session } from "../core/state.js";
import { startNewChat, stopTurn } from "../composer/composer.js";
import { currentMicPhase, discardRecording } from "../composer/microphone.js";
import { isSpeaking, stopSpeaking } from "../conversation/speaker.js";
import { setSidebarCollapsed } from "./sidebar.js";

export function wireShortcuts(): void {
  document.addEventListener("keydown", (event) => {
    if (document.querySelector("dialog[open]")) return;
    const modified = event.ctrlKey || event.metaKey;
    if (event.key === "Escape") {
      if (currentMicPhase() === "recording") {
        discardRecording();
        event.preventDefault();
      } else if (session.busy) {
        stopTurn();
        event.preventDefault();
      } else if (isSpeaking()) {
        stopSpeaking();
        event.preventDefault();
      }
      return;
    }
    if (modified && event.shiftKey && event.key.toLowerCase() === "o") {
      event.preventDefault();
      startNewChat();
      return;
    }
    if (modified && event.key.toLowerCase() === "k") {
      event.preventDefault();
      setSidebarCollapsed(false, false);
      historySearch.focus();
      return;
    }
    const target = event.target as HTMLElement | null;
    const typing = target?.closest("input, textarea, select, [contenteditable='true']");
    if (event.key === "/" && !typing && !modified) {
      event.preventDefault();
      prompt.focus();
    }
  });
}
