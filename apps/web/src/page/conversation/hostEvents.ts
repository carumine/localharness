/**
 * What the host pushes, and how the page converges on it.
 *
 * The event stream is the only channel the host pushes on, and a bootstrap
 * snapshot is the one rendering path: a new chat, a resumed one and a
 * reconnect all arrive as a bootstrap, and the page redraws from it rather
 * than repairing its own view.
 */
import { api } from "../core/api.js";
import { connectionBanner, toBottom } from "../core/dom.js";
import { t } from "../core/preferences.js";
import { type AnyRecord, conversation } from "../core/state.js";
import { errorMessage, showToast } from "../core/ui.js";
import { eventsUrl, reportPresence } from "../chrome/notifications.js";
import { handleMirrorMessage } from "../chrome/otherDevices.js";
import { refreshHistory } from "../chrome/sidebar.js";
import { applyState, setBusy } from "../chrome/topbar.js";
import { refreshSend } from "../composer/composer.js";
import { setSessionCost } from "./contextMeter.js";
import { pinToBottom } from "./scroll.js";
import { activeVoiceEngine, autoplayRule, speak } from "./speaker.js";
import { clearActiveTool, dismissDecision, renderDecision, toolTicker } from "./toolCards.js";
import {
  appendAnswerDelta,
  appendReasoningDelta,
  finishTurn,
  note,
  renderTranscriptEvent,
  resetTranscript,
  settleAfterReplay,
  showGenerationProgress,
  showPromptProgress,
  showTurnActions,
  startGeneration,
  syncWelcome,
} from "./transcript.js";

/**
 * Draw the conversation from a host snapshot.
 *
 * The one rendering path: a new chat, a resumed one and a reconnect all arrive
 * here, because the host answers all three with a bootstrap on the stream. The
 * log is emptied down to the welcome panel — a complete clear, so nothing the
 * selector list forgot can survive into the next chat — and the composer is
 * never touched, because it lives outside the log in its own grid row.
 */
export function renderBootstrapFromSnapshot(state: AnyRecord): void {
  resetTranscript();
  applyState(state);
  for (const event of state.events ?? []) renderTranscriptEvent(event);
  for (const decision of state.pendingDecisions ?? []) renderDecision(decision);
  settleAfterReplay();
  syncWelcome();
  refreshSend();
  pinToBottom();
  void refreshHistory();
}

/** Re-read the host snapshot and redraw from it. */
export function renderBootstrapFromHost(): void {
  void api("/api/state")
    .then((payload) => renderBootstrapFromSnapshot(payload.state ?? {}))
    .catch((error) => showToast(errorMessage(error), "error"));
}

export function handleHostMessage(message: AnyRecord): void {
  // The mirrored chats of other machines are a different subject with its own
  // viewer, its own state and its own dialog: they never touch this conversation.
  if (typeof message.type === "string" && message.type.startsWith("mirror_")) {
    handleMirrorMessage(message);
    return;
  }
  switch (message.type) {
    case "bootstrap":
      // Sent when a chat is created or resumed, and again on every reconnect:
      // the page converges on the host's view rather than repairing its own.
      renderBootstrapFromSnapshot(message.state ?? {});
      break;
    case "session_state":
      applyState(message.state ?? {});
      if (message.error) {
        connectionBanner.hidden = false;
        connectionBanner.textContent = t("endpointUnavailable", { error: message.error });
      } else {
        connectionBanner.hidden = true;
      }
      break;
    case "turn_started":
      setBusy(true);
      // A new answer is about to replace the old one, so neither the text to
      // read nor the fact that this page stopped the last turn carries over.
      conversation.lastAssistantText = "";
      conversation.turnStopped = false;
      pinToBottom();
      break;
    case "turn_done": {
      const turn = finishTurn();
      clearActiveTool();
      setBusy(false);
      if (turn) showTurnActions(turn);
      // Read the answer aloud once the turn is whole, and only then: mid-turn
      // there is no way to know which of several texts is the answer. In the
      // default "voice" rule it is also the composer's choice — an answer is
      // spoken when the message that provoked it was dictated, and stays on the
      // screen when it was typed.
      const rule = autoplayRule();
      if (
        !conversation.turnStopped &&
        conversation.lastAssistantText !== "" &&
        activeVoiceEngine() !== undefined &&
        (rule === "always" || (rule === "voice" && conversation.replyAloud))
      ) {
        void speak(conversation.lastAssistantText, turn?.speak);
      }
      conversation.replyAloud = false;
      conversation.lastAssistantText = "";
      conversation.turnStopped = false;
      toBottom.classList.remove("has-new");
      // The first exchange is what gives a chat its title, and the file's mtime
      // has just moved, so the list is restated once the turn has landed.
      void refreshHistory();
      break;
    }
    case "generation_started":
      startGeneration(message.contextSize);
      break;
    case "generation_progress":
      showGenerationProgress(message.metrics);
      break;
    case "prompt_progress":
      showPromptProgress(message.progress);
      break;
    case "delta":
      appendAnswerDelta(message.text ?? "");
      break;
    case "reasoning_delta":
      appendReasoningDelta(message.text ?? "");
      break;
    case "event":
      renderTranscriptEvent(message.event ?? {});
      // A first message is what titles a chat: show it in the list now rather
      // than when the answer is finished.
      if (message.event?.type === "user_message" || message.event?.type === "image_request") void refreshHistory();
      break;
    case "decision_requested":
      renderDecision(message.decision);
      break;
    case "decision_resolved":
      dismissDecision(message.id);
      break;
    case "context":
      if (message.attached?.length) note(t("attachedNote", { items: message.attached.join(", ") }));
      if (message.skipped?.length) note(t("skippedNote", { items: message.skipped.join(", ") }), "warning");
      break;
    case "session_cost":
      setSessionCost(typeof message.text === "string" ? message.text : "");
      break;
    case "service_event":
      note(`${String(message.service).toUpperCase()} · ${message.server} · ${message.detail}`,
        message.kind === "restarted" ? "" : "warning");
      break;
    // The answer to a slash command: a note in the log, never sent to the model.
    case "command_output":
      note(`${message.title ? `${message.title}\n` : ""}${message.text ?? ""}`, `command${message.ok === false ? " error" : ""}`);
      break;
    case "notice":
      note(message.text ?? t("hostNotice"), message.level ?? "");
      showToast(message.text ?? t("hostNotice"), message.level === "error" ? "error" : "info");
      break;
    // Live tickers from a running call. Both are throttled by the host and
    // neither is a record of anything: a command's real output reaches the
    // transcript through its tool result.
    case "process_output":
      toolTicker(`${message.stream === "stderr" ? "stderr" : "stdout"} · ${message.text ?? ""}`);
      break;
    case "mcp_progress": {
      const ratio = typeof message.total === "number"
        ? `${message.progress}/${message.total}`
        : String(message.progress ?? "");
      toolTicker(
        `${message.server} · ${message.tool} · ${ratio}${message.message ? ` — ${message.message}` : ""}`,
      );
      break;
    }
  }
}

/**
 * Open the event stream.
 *
 * EventSource reconnects by itself, so the banner is a status indicator rather
 * than an error path: on reconnect the host replays a bootstrap snapshot and the
 * view converges. A payload that will not parse is reported and dropped — one
 * bad event must not tear down a stream that is otherwise delivering.
 */
export function connectEvents(): EventSource {
  // The URL carries this page's presence as it is now; every (re)connection
  // then restates it, since a reconnect reuses the URL of the first one.
  const events = new EventSource(eventsUrl());
  events.addEventListener("open", () => {
    connectionBanner.hidden = true;
    reportPresence();
  });
  events.addEventListener("message", (event) => {
    try {
      handleHostMessage(JSON.parse(event.data));
    } catch (error) {
      showToast(t("invalidEvent", { error: errorMessage(error) }), "error");
    }
  });
  events.addEventListener("error", () => {
    connectionBanner.hidden = false;
    connectionBanner.textContent = t("reconnecting");
  });
  return events;
}
