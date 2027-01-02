/**
 * The composer: what is typed or dictated, and the controls that send it,
 * stop the turn it started, or begin a new chat.
 */
import { api, errorCode } from "../core/api.js";
import {
  attachButton,
  coarsePointer,
  imageInput,
  imageModeButton,
  newChatButton,
  newChatTop,
  prompt,
  sendButton,
  stopButton,
  suggestionButtons,
} from "../core/dom.js";
import { settings, t } from "../core/preferences.js";
import { conversation, session } from "../core/state.js";
import { errorMessage, showToast } from "../core/ui.js";
import { closeDrawerOnPhone } from "../chrome/sidebar.js";
import { visionRefusal } from "../chrome/topbar.js";
import { pinToBottom } from "../conversation/scroll.js";
import { stopSpeaking, unlockAudio } from "../conversation/speaker.js";
import {
  addFiles,
  attachedDocuments,
  attachmentCount,
  restoreAttachments,
  takeAttachments,
} from "./attachments.js";
import { imageModeOn, nothingToSend, toggleImageMode } from "./imageMode.js";

export function refreshSend(): void {
  const queueing = session.busy && session.queuesMessages && !imageModeOn();
  sendButton.disabled = (session.busy && !queueing) || nothingToSend(prompt.value, attachmentCount());
  sendButton.hidden = session.busy && !session.queuesMessages;
  prompt.style.height = "auto";
  // Guard against scrollHeight being 0 during a reflow (e.g. after bootstrap
  // or when the textarea is briefly off-viewport). Fall back to a minimum
  // height so the composer never collapses to nothing.
  const scrollH = prompt.scrollHeight || 54;
  prompt.style.height = `${Math.min(scrollH, 240)}px`;
}

/**
 * Put a transcript in the composer — never send it.
 *
 * Appended to whatever is already typed rather than replacing it, because the
 * composer may hold a question someone started by hand and finished out loud.
 * The words stay editable: whisper is confident about the proper nouns it gets
 * wrong, and this is the only moment anyone can catch that.
 */
export function insertDictation(text: string): void {
  const existing = prompt.value.replace(/\s*$/, "");
  prompt.value = existing === "" ? text : `${existing} ${text}`;
  // The composer now holds dictated words, and that is what makes the answer
  // to this message worth hearing. Set here and nowhere else: this is the one
  // place a transcript becomes text someone can still correct.
  conversation.composerFromVoice = true;
  if (!coarsePointer) prompt.focus();
  prompt.setSelectionRange(prompt.value.length, prompt.value.length);
  refreshSend();
}

/**
 * Hand the composed message to the host.
 *
 * The composer is cleared optimistically so typing can continue immediately,
 * and restored in full — text and attachments — if the host refuses. Losing
 * what someone typed because the session was momentarily busy would be the
 * worst possible response to a 409.
 */
export async function submit(): Promise<void> {
  const text = prompt.value.trim();
  if (nothingToSend(text, attachmentCount())) return;
  // The host queues chat messages during a turn. The image service does not,
  // and an older host still refuses both routes while busy.
  if (session.busy && (!session.queuesMessages || imageModeOn())) return;
  if (imageModeOn()) {
    await submitImageRequest(text);
    return;
  }
  // Sending is a gesture, and a gesture is the only thing that may open an
  // audio context: without this the answer to a dictated message arrives to a
  // suspended context on a phone and is never heard.
  unlockAudio();
  // Sending is also a barge-in: whatever was being read aloud has just been
  // superseded by the thing someone typed over it.
  stopSpeaking();
  // Copied before the composer is cleared below. A message that carries no text
  // — attachments alone — was not dictated, whatever the box held a moment ago.
  const dictated = conversation.composerFromVoice && text !== "";
  conversation.replyAloud = dictated;
  const sent = takeAttachments();
  const images: string[] = [];
  const documents: { name: string; text: string }[] = [];
  for (const attachment of sent) {
    if (attachment.kind === "image") images.push(attachment.src);
    else documents.push({ name: attachment.name, text: attachment.text });
  }
  prompt.value = "";
  conversation.composerFromVoice = false;
  refreshSend();
  pinToBottom();
  try {
    await api("/api/messages", {
      method: "POST",
      body: JSON.stringify({ text, images, documents }),
    });
  } catch (error) {
    prompt.value = text;
    // Restored with the text it belongs to: the box holds dictated words again,
    // so a retry of the same message is answered aloud like the first attempt
    // would have been. `replyAloud` is left alone because no turn started, and
    // the next `submit` overwrites it either way.
    conversation.composerFromVoice = dictated;
    restoreAttachments(sent);
    refreshSend();
    showToast(errorCode(error) === "vision_unavailable" ? visionRefusal() : errorMessage(error), "error");
  }
}

/** What the host said when it refused a request to the image service. */
function imageRefusal(error: unknown): string {
  switch (errorCode(error)) {
    case "images_unconfigured":
      return t("imagesUnconfigured");
    case "image_prompt_missing":
      return t("imagePromptMissing");
    case "image_prompt_too_long":
      return t("imagePromptTooLong");
    case "image_unreadable":
      return t("imageRequestUnreadable");
    default:
      return errorMessage(error);
  }
}

/**
 * Hand the composed request to the image service.
 *
 * The same optimistic clear and the same full restore as `submit()`, against
 * the other route. The mode is left on afterwards: a picture is rarely right
 * the first time, and the next thing typed is usually what to change in it.
 */
async function submitImageRequest(text: string): Promise<void> {
  // Refused before anything is taken out of the composer, so nothing has to be
  // put back: a document is for a model that reads, and this service draws.
  if (attachedDocuments() > 0) {
    showToast(t("imageModeDocuments"), "error");
    return;
  }
  stopSpeaking();
  // A picture is not an answer to read aloud, however the request was written.
  conversation.replyAloud = false;
  const sent = takeAttachments();
  const images: string[] = [];
  for (const attachment of sent) {
    if (attachment.kind === "image") images.push(attachment.src);
  }
  const dictated = conversation.composerFromVoice;
  prompt.value = "";
  conversation.composerFromVoice = false;
  refreshSend();
  pinToBottom();
  try {
    await api("/api/images", { method: "POST", body: JSON.stringify({ text, images }) });
  } catch (error) {
    prompt.value = text;
    conversation.composerFromVoice = dictated;
    restoreAttachments(sent);
    refreshSend();
    showToast(imageRefusal(error), "error");
  }
}

export function stopTurn(): void {
  if (!session.busy) return;
  stopButton.disabled = true;
  // Remembered rather than inferred: `turn_done` is published from a `finally`,
  // so it arrives after a cancellation too and carries nothing that says so. An
  // answer nobody waited for is not one to read aloud.
  conversation.turnStopped = true;
  stopSpeaking();
  void api("/api/stop", { method: "POST", body: "{}" }).catch((error) => showToast(errorMessage(error), "error"));
}

export function startNewChat(): void {
  if (session.busy) return;
  newChatButton.disabled = true;
  newChatTop.disabled = true;
  stopSpeaking();
  closeDrawerOnPhone();
  // The host answers with its own bootstrap, so the page is redrawn by the
  // stream rather than here: one renderer, whichever surface asked for it.
  void api("/api/chats/new", { method: "POST", body: JSON.stringify({}) })
    .catch((error) => showToast(errorMessage(error), "error"))
    .finally(() => {
      newChatButton.disabled = session.busy;
      newChatTop.disabled = session.busy;
    });
}

export function wireComposer(): void {
  prompt.addEventListener("input", () => {
    // The flag describes what is in the box, not what was ever in it. Emptied by
    // hand, whatever is typed next is a message someone chose to write, and it
    // should not be answered aloud.
    if (prompt.value.trim() === "") conversation.composerFromVoice = false;
    refreshSend();
  });
  prompt.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.isComposing) return;
    const modified = event.ctrlKey || event.metaKey;
    // Ctrl+Enter always sends; plain Enter sends unless the reader chose
    // Ctrl+Enter, in which case it is a new line like Shift+Enter.
    const send = modified || (settings.sendKey === "enter" && !event.shiftKey && !event.altKey);
    if (send) {
      event.preventDefault();
      void submit();
    }
  });
  prompt.addEventListener("paste", (event) => {
    const files = [...(event.clipboardData?.files ?? [])];
    if (files.length > 0) {
      event.preventDefault();
      void addFiles(files);
    }
  });
  sendButton.addEventListener("click", () => void submit());
  stopButton.addEventListener("click", stopTurn);
  attachButton.addEventListener("click", () => imageInput.click());
  imageModeButton.addEventListener("click", () => {
    const refusal = toggleImageMode();
    if (refusal) showToast(refusal);
    // What can be sent changed with the mode: attachments alone were a message
    // a moment ago and are not a request now.
    refreshSend();
    if (!coarsePointer) prompt.focus();
  });
  imageInput.addEventListener("change", () => {
    if (imageInput.files) void addFiles(imageInput.files);
    imageInput.value = "";
  });
  for (const suggestion of suggestionButtons) {
    suggestion.addEventListener("click", () => {
      prompt.value = suggestion.dataset.prompt ?? "";
      refreshSend();
      prompt.focus();
      prompt.setSelectionRange(prompt.value.length, prompt.value.length);
      // The photo suggestion is only useful with a photo: open the picker from
      // the same click, which is the gesture a file picker requires.
      if (suggestion.dataset.attach === "image") imageInput.click();
    });
  }
  newChatButton.addEventListener("click", startNewChat);
  newChatTop.addEventListener("click", startNewChat);
}
