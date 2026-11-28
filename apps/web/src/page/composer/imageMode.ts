/**
 * Image mode: the composer addressed to the profile's image service instead of
 * to the chat model.
 *
 * It is a control someone presses, not something read out of the message. The
 * same photograph is a question ("what is this?") for a model that can see and
 * a starting point ("make it night") for a service that draws, and nothing in
 * the words reliably says which — so the page asks, the way it asks for the
 * microphone, and shows the answer for as long as it holds.
 *
 * The control exists only while the active profile declares the service: a
 * profile switch that takes the service away takes the mode with it, so a
 * message can never be sent to a service the profile in force does not name.
 */
import { imageModeButton, prompt } from "../core/dom.js";
import { t } from "../core/preferences.js";
import { conversation, session } from "../core/state.js";

export function imageModeOn(): boolean {
  return conversation.imageMode;
}

/**
 * Whether the composer holds nothing that could be sent.
 *
 * The one rule Send, Enter and the busy state all ask, and it differs by mode:
 * a message can be attachments alone, because a photograph is a question a
 * model can answer; a request to the image service cannot, because a picture
 * with no instruction says what to start from and nothing about where to go.
 */
export function nothingToSend(text: string, attachments: number): boolean {
  return conversation.imageMode ? text.trim() === "" : text.trim() === "" && attachments === 0;
}

/** The placeholder says who is being addressed, in whichever mode is on. */
function applyPlaceholder(): void {
  prompt.placeholder = conversation.imageMode
    ? t("promptPlaceholderImage")
    : session.sessionMode === "chat"
      ? t("promptPlaceholderChat")
      : t("promptPlaceholderWorkspace");
}

export function setImageMode(on: boolean): void {
  conversation.imageMode = on && session.imageService;
  imageModeButton.setAttribute("aria-pressed", conversation.imageMode ? "true" : "false");
  imageModeButton.title = conversation.imageMode ? t("imageModeOn") : t("imageMode");
  prompt.closest(".composer")?.classList.toggle("image-mode", conversation.imageMode);
  applyPlaceholder();
}

/**
 * Restate the control from the host's snapshot.
 *
 * Called on every snapshot, after `session.imageService` has been set from it.
 * A profile without the service hides the control and turns the mode off; the
 * warning colour is the last health check, shown before anyone has waited for
 * a picture that was never going to arrive.
 */
export function syncImageMode(): void {
  imageModeButton.hidden = !session.imageService;
  imageModeButton.classList.toggle("unavailable", session.imageServiceAvailable === false);
  // Where the service and the chat model take turns at one address, the mode
  // is not a choice: it is whichever of the two is running. The image server
  // up means there is no model to chat with, so the composer is addressed to
  // it without anyone pressing anything; the chat model up means there is
  // nothing to draw with. Until a probe has answered, what was there stays.
  if (session.imageServiceShared && session.imageServiceAvailable !== undefined) {
    setImageMode(session.imageServiceAvailable);
    return;
  }
  setImageMode(conversation.imageMode);
}

/**
 * What pressing the control does, and what it says when it does nothing.
 *
 * Returns the reason the mode did not change, for the composer to show. With
 * a shared address the control states a fact rather than a preference, so a
 * press cannot change it — but a control that ignores a press in silence is
 * broken, and the answer worth giving is which engine to start.
 */
export function toggleImageMode(): string | undefined {
  if (session.imageServiceShared && session.imageServiceAvailable !== undefined) {
    return session.imageServiceAvailable ? t("imageModeOnly") : t("imagesDownShared");
  }
  setImageMode(!conversation.imageMode);
  return undefined;
}
