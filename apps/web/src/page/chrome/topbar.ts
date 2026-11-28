/**
 * The chrome the host's snapshot draws: busy state, model and capabilities,
 * the welcome panel, and the session's profile, permission and SSH controls.
 *
 * Every part of it comes from `state` as the host reports it; the policies
 * shown are the effective ones, so what the settings claim is what a tool call
 * would meet.
 */
import type { StringKey } from "../i18n.js";
import { api } from "../core/api.js";
import {
  attachButton,
  coarsePointer,
  connectionDot,
  imageModeButton,
  micButton,
  newChatButton,
  newChatTop,
  permissionSelect,
  policyList,
  profileSelect,
  prompt,
  sendButton,
  sessionTitle,
  sshSelect,
  statusPills,
  stopButton,
  suggestionButtons,
  surfaceMode,
  welcomeConfig,
  welcomeMode,
  welcomeText,
  welcomeTitle,
} from "../core/dom.js";
import { ICON } from "../core/icons.js";
import { numberFormat, t } from "../core/preferences.js";
import { type AnyRecord, session } from "../core/state.js";
import { chip, errorMessage, showToast } from "../core/ui.js";
import { attachmentAllowed, attachmentCount, resetFileDrop } from "../composer/attachments.js";
import { nothingToSend, syncImageMode } from "../composer/imageMode.js";
import { currentMicPhase, discardRecording, setMicPhase } from "../composer/microphone.js";
import { updateContext } from "../conversation/contextMeter.js";
import { activeVoiceEngine, speakingEngine, stopSpeaking, syncSpeakButtons } from "../conversation/speaker.js";
import { note } from "../conversation/transcript.js";

/**
 * Reflect the host's busy state in the controls.
 *
 * Everything that would change a turn already in flight — attachments, profile,
 * permission mode — is locked while busy, and Stop replaces Send. The state is
 * driven by host events rather than by the click that started the turn: the UI
 * follows what the host reports, so a turn the host never began cannot leave
 * the composer stuck.
 *
 * The textarea itself is NOT locked. Composing the next message while the model
 * answers costs the host nothing — sending is what a turn refuses, and Send and
 * Enter both already refuse it — whereas a disabled field silently swallowed
 * everything typed during a long answer.
 */
export function setBusy(value: boolean): void {
  const changed = !session.busyKnown || session.busy !== value;
  session.busyKnown = true;
  session.busy = value;
  const locked = value;
  if (!attachmentAllowed()) resetFileDrop();
  sendButton.disabled = locked || nothingToSend(prompt.value, attachmentCount());
  sendButton.hidden = locked;
  stopButton.hidden = !value;
  stopButton.disabled = false;
  // No longer tied to supportsImages: without vision there are still documents,
  // and disabling the button would put them out of reach on the local profile.
  attachButton.disabled = locked;
  imageModeButton.disabled = locked;
  profileSelect.disabled = value || profileSelect.options.length < 2;
  permissionSelect.disabled = value;
  sshSelect.disabled = value;
  newChatButton.disabled = value;
  newChatTop.disabled = value;
  // Focus follows a real transition — the first snapshot, or a turn that just
  // ended — never every `session_state` the host happens to publish. Refocusing
  // mid-read drags the composer back into view and reopens a phone's keyboard,
  // which is also why a touch screen is left alone entirely: the keyboard would
  // cover the answer that just arrived.
  if (!locked && changed && !coarsePointer) prompt.focus();
}

/**
 * Where the model runs, in the terms that matter for privacy.
 *
 * The host only knows loopback from not-loopback, which puts a workstation on
 * the same LAN and a cloud endpoint in another continent under one "remote".
 * The page splits them from the address alone: private and tailnet ranges and
 * single-label or local-suffix names are this network; anything else is cloud.
 */
export function endpointKind(endpoint: string): "local" | "private" | "cloud" | undefined {
  let host: string;
  try {
    host = new URL(endpoint).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  } catch {
    return undefined;
  }
  if (host === "localhost" || host === "::1" || /^127\./.test(host)) return "local";
  if (
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(?:1[6-9]|2\d|3[01])\./.test(host) ||
    /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host) ||
    /^f[cd][0-9a-f]{2}:/.test(host) ||
    /^fe80:/.test(host) ||
    !host.includes(".") ||
    /\.(?:local|lan|home|internal|ts\.net)$/.test(host)
  ) {
    return "private";
  }
  return "cloud";
}

function modelDetail(state: AnyRecord): string {
  const parts: string[] = [];
  const served = typeof state.servedModel === "string" && state.servedModel !== "" ? state.servedModel : state.model;
  if (served) parts.push(served);
  if (typeof state.contextSize === "number") parts.push(`${numberFormat(Math.round(state.contextSize / 1024))}k ctx`);
  if (state.connected === false) parts.push(t("statusOffline"));
  else if (state.connected === undefined) parts.push(t("statusChecking"));
  return parts.join(" · ") || t("connecting");
}

/**
 * Redraw the whole chrome from a host snapshot.
 *
 * Wholesale rather than incremental, matching the snapshot the host publishes:
 * every list is replaced, so a reconnect converges to the host's view instead
 * of accumulating stale rows. The policies shown are the effective ones the
 * host reports, so what the settings claim is what a tool call would meet.
 */
export function applyState(state: AnyRecord): void {
  session.lastState = state;
  session.sessionMode = state.mode === "chat" ? "chat" : "workspace";
  const chatOnly = session.sessionMode === "chat";
  surfaceMode.textContent = chatOnly ? t("surfaceChat") : t("surfaceWorkspace");
  if (typeof state.chatId === "string") session.currentChatId = state.chatId;
  renderWelcome(chatOnly);
  // No configuration file: the defaults point at a server that is probably not
  // there, and "offline" alone does not say that a file is missing.
  welcomeConfig.hidden = typeof state.missingConfig !== "string";
  welcomeConfig.textContent = typeof state.missingConfig === "string"
    ? t("missingConfig", { path: state.missingConfig, endpoint: state.endpoint ?? "" })
    : "";
  sessionTitle.textContent = modelDetail(state);
  const picker = sessionTitle.closest<HTMLElement>(".model-picker");
  if (picker) picker.title = state.endpoint ?? t("noEndpoint");
  connectionDot.className = `status-dot${state.connected === true ? " online" : state.connected === false ? " offline" : ""}`;
  session.supportsImages = state.supportsImages === true;
  const transcription = state.transcription as AnyRecord | undefined;
  session.transcriptionMaxSeconds =
    transcription && typeof transcription.maxSeconds === "number"
      ? transcription.maxSeconds
      : undefined;
  session.transcriptionAvailable = typeof transcription?.available === "boolean" ? transcription.available : undefined;
  // A profile switch can take the microphone away while it is listening. What
  // was being recorded would then be transcribed by a service the active
  // profile does not declare — the one thing this feature promises cannot
  // happen — so the recorder is dropped rather than finished.
  if (session.transcriptionMaxSeconds === undefined && currentMicPhase() !== "idle") discardRecording();
  micButton.hidden = session.transcriptionMaxSeconds === undefined;
  micButton.classList.toggle("unavailable", session.transcriptionAvailable === false);
  if (currentMicPhase() === "idle") setMicPhase("idle");

  // The image service, by the rule the two services above follow: its presence
  // in the snapshot is the permission. The placeholder is restated here too,
  // because which one applies depends on the mode as well as on the surface.
  const images = state.images as AnyRecord | undefined;
  session.imageService = images !== undefined && images !== null;
  session.imageServiceAvailable = typeof images?.available === "boolean" ? images.available : undefined;
  session.imageServiceShared = images?.shared === true;
  syncImageMode();

  const speech = state.speech as AnyRecord | undefined;
  session.speechAutoplay =
    speech &&
    (speech.autoplay === "voice" ||
      speech.autoplay === "always" ||
      speech.autoplay === "never")
      ? speech.autoplay
      : undefined;
  // The same promise running the other way: a profile switch can take the voice
  // away while it is talking, and what is being read aloud would then be read by
  // a service the active profile does not declare.
  if (speakingEngine() === "server" && session.speechAutoplay === undefined) stopSpeaking();
  syncSpeakButtons();

  const profiles = Array.isArray(state.profiles) ? state.profiles : [];
  profileSelect.replaceChildren();
  for (const profile of profiles) {
    const option = document.createElement("option");
    option.value = profile.name;
    option.textContent = profile.name;
    if (profile.model) option.title = profile.model;
    profileSelect.appendChild(option);
  }
  profileSelect.value = state.profile ?? "";
  permissionSelect.value = state.permissionMode ?? "profile";
  sshSelect.value = state.sshMode ?? "profile";

  policyList.replaceChildren();
  for (const [name, value] of Object.entries(state.policies ?? {})) {
    const item = document.createElement("span");
    item.textContent = `${name} · ${value}`;
    policyList.appendChild(item);
  }
  statusPills.replaceChildren();
  if (state.connected === false) statusPills.appendChild(chip(t("statusOffline"), ICON.offline, "warn", state.endpoint ?? ""));
  if (session.supportsImages) statusPills.appendChild(chip(t("capVision"), ICON.eye, "good"));
  if (session.transcriptionMaxSeconds !== undefined) {
    statusPills.appendChild(
      session.transcriptionAvailable === false
        ? chip(t("capDictationDown"), ICON.mic, "warn", t("transcriptionDown"))
        : chip(t("capDictation"), ICON.mic),
    );
  }
  if (activeVoiceEngine() !== undefined) statusPills.appendChild(chip(t("capSpeech"), ICON.speaker));
  if (session.imageService) {
    statusPills.appendChild(
      session.imageServiceAvailable === false
        ? chip(t("capImagesDown"), ICON.wand, "warn", t("imagesDown"))
        : chip(t("capImages"), ICON.wand),
    );
  }
  const kind = endpointKind(typeof state.endpoint === "string" ? state.endpoint : "");
  if (kind) {
    statusPills.appendChild(
      chip(kind === "local" ? t("capLocal") : kind === "private" ? t("capPrivate") : t("capCloud"), undefined, "", state.endpoint ?? ""),
    );
  }
  updateContext(undefined, typeof state.contextSize === "number" ? state.contextSize : undefined);
  setBusy(state.busy === true);
  if (state.recovery && !session.recoveryNoted) {
    session.recoveryNoted = true;
    note(state.recovery, "warning");
  }
}

function greeting(): string {
  const hour = new Date().getHours();
  if (hour >= 5 && hour < 13) return t("greetingMorning");
  if (hour >= 13 && hour < 18) return t("greetingAfternoon");
  return t("greetingEvening");
}

function renderWelcome(chatOnly: boolean): void {
  const suggestions: Array<[StringKey, StringKey, StringKey]> = chatOnly
    ? [
        ["suggestExplainTitle", "suggestExplainText", "suggestExplainPrompt"],
        ["suggestCodeTitle", "suggestCodeText", "suggestCodePrompt"],
        ["suggestImageTitle", "suggestImageText", "suggestImagePrompt"],
        ["suggestArtifactTitle", "suggestArtifactText", "suggestArtifactPrompt"],
      ]
    : [
        ["suggestMapTitle", "suggestMapText", "suggestMapPrompt"],
        ["suggestWeakTitle", "suggestWeakText", "suggestWeakPrompt"],
        ["suggestCheckTitle", "suggestCheckText", "suggestCheckPrompt"],
        ["suggestExplainCodeTitle", "suggestExplainCodeText", "suggestExplainCodePrompt"],
      ];
  welcomeMode.textContent = greeting();
  welcomeTitle.textContent = chatOnly ? t("welcomeTitleChat") : t("welcomeTitleWorkspace");
  welcomeText.textContent = chatOnly ? t("welcomeTextChat") : t("welcomeTextWorkspace");
  suggestions.forEach(([title, text, suggestedPrompt], index) => {
    const button = suggestionButtons[index];
    if (!button) return;
    button.dataset.prompt = t(suggestedPrompt);
    button.dataset.attach = chatOnly && index === 2 ? "image" : "";
    const strong = button.querySelector("strong");
    const small = button.querySelector(".suggestion-text > span");
    if (strong) strong.textContent = t(title);
    if (small) small.textContent = t(text);
  });
}

/**
 * Restate the chrome from the host after a control was refused.
 *
 * A 409 leaves a `<select>` showing the mode the user picked and the host never
 * applied. For the permission and SSH selectors that is not cosmetic: the
 * settings would be claiming a policy that a tool call would not actually meet.
 */
export async function resyncState(): Promise<void> {
  try {
    applyState((await api("/api/state")).state ?? {});
  } catch {
    // The stream restates it on the next event; a failed re-read is not worth
    // a second error message on top of the one already shown.
  }
}

/**
 * Ask the host to look at the model again before deciding it cannot see.
 *
 * The host probes its endpoint on its own every half minute, but a vision model
 * may have been started on the workstation a moment ago: refusing a photo on a
 * probe that old would send someone to fix a problem that no longer exists.
 */
export async function refreshCapabilities(): Promise<void> {
  try {
    const payload = await api("/api/probe", { method: "POST", body: "{}" });
    if (payload.state) applyState(payload.state);
  } catch {
    // Keep what the page already knew; the refusal below will explain itself.
  }
}

export function visionRefusal(): string {
  const lastState = session.lastState;
  const served = typeof lastState.servedModel === "string" && lastState.servedModel !== ""
    ? lastState.servedModel
    : lastState.model ?? lastState.profile ?? "";
  return t("visionUnavailable", { model: served || t("modelProfile") });
}

/**
 * Each of these three refuses during a turn. On a refusal the control is
 * restated from the host rather than left showing the choice that was not
 * applied — settings claiming a permission mode the session is not running
 * under are worse than no settings at all.
 */
export function wireSessionControls(): void {
  permissionSelect.addEventListener("change", () => {
    const mode = permissionSelect.value;
    permissionSelect.disabled = true;
    void api("/api/permissions", { method: "POST", body: JSON.stringify({ mode }) })
      .then((payload) => applyState(payload.state))
      .catch(async (error) => {
        showToast(errorMessage(error), "error");
        await resyncState();
      })
      .finally(() => { permissionSelect.disabled = session.busy; });
  });
  sshSelect.addEventListener("change", () => {
    const mode = sshSelect.value;
    sshSelect.disabled = true;
    void api("/api/ssh", { method: "POST", body: JSON.stringify({ mode }) })
      .then((payload) => applyState(payload.state))
      .catch(async (error) => {
        showToast(errorMessage(error), "error");
        await resyncState();
      })
      .finally(() => { sshSelect.disabled = session.busy; });
  });
  profileSelect.addEventListener("change", () => {
    const name = profileSelect.value;
    profileSelect.disabled = true;
    stopSpeaking();
    void api("/api/profile", { method: "POST", body: JSON.stringify({ name }) })
      .then((payload) => applyState(payload.state))
      .catch(async (error) => {
        showToast(errorMessage(error), "error");
        await resyncState();
      })
      .finally(() => { profileSelect.disabled = session.busy || profileSelect.options.length < 2; });
  });
}
