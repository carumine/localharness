/**
 * The voice out: read an answer aloud, and stop reading it.
 *
 * Two voices, one behaviour. When the profile declares a speech service the
 * page posts the answer to this host, which synthesises it and answers with a
 * WAV that is played through Web Audio — `connect-src 'self'` stays true and the
 * CSP needs no `media-src`, because `decodeAudioData` is covered by the fetch
 * that produced the bytes. When it does not, a voice installed on the device
 * reads it through the Web Speech API, restricted to on-device voices: those
 * send the text nowhere, which is the same promise the service path keeps.
 * Nothing is written to disk on either path.
 */
import { icon } from "@localharness/markdown";
import { speakableText, speechChunks } from "../../voice/speakable.js";
import { ICON } from "../core/icons.js";
import { currentLocale, settings, t } from "../core/preferences.js";
import { type AnyRecord, session } from "../core/state.js";
import { errorMessage, showToast } from "../core/ui.js";
import { renderVoiceOptions } from "../chrome/settings.js";
import { applyState } from "../chrome/topbar.js";
import { answerText } from "./transcript.js";

type VoiceEngine = "server" | "device";

/**
 * One context for the page, created by the first gesture that needs it.
 *
 * Shared rather than per-answer: a browser limits how many contexts it hands
 * out, and the thing that makes unprompted playback work at all is a context
 * that was already running before the answer arrived.
 */
let audioContext: AudioContext | undefined;
/** What is playing, or being fetched to play, and the control that asked for it. */
let speaking: { button?: HTMLElement; source?: AudioBufferSourceNode; engine: VoiceEngine } | undefined;
/**
 * Identifies the current request to speak.
 *
 * Every step of `speak` awaits, and the world can move during any of them: a
 * barge-in, a profile switch, a second answer. The token is what separates a
 * synthesis that finished late from one that is still wanted, so the answer to
 * the previous question cannot start talking over the one just asked.
 */
let speakToken = 0;
let deviceSpeechUnlocked = false;
/** On-device speech is read in full up to this length; beyond it, cut on a sentence. */
const DEVICE_SPEECH_MAX_CHARS = 6000;

export function audioContextForPlayback(): AudioContext | undefined {
  if (typeof AudioContext === "undefined") return undefined;
  audioContext ??= new AudioContext();
  return audioContext;
}

function speechSynthesisAvailable(): boolean {
  return typeof window.speechSynthesis !== "undefined" && typeof SpeechSynthesisUtterance !== "undefined";
}

/** Voices that run on this device. Network voices would send the answer away. */
export function deviceVoices(): SpeechSynthesisVoice[] {
  if (!speechSynthesisAvailable()) return [];
  return window.speechSynthesis.getVoices().filter((voice) => voice.localService);
}

/**
 * The device voice to read with, or undefined when none fits.
 *
 * A voice the reader picked wins. Otherwise the best voice for the page's
 * language — "premium", "enhanced" and "natural" voices first — and, failing
 * one, nothing at all: an English voice reading Italian is not a voice anyone
 * would choose, it is a bug that talks.
 */
function pickDeviceVoice(): SpeechSynthesisVoice | undefined {
  const voices = deviceVoices();
  if (settings.deviceVoice) {
    const chosen = voices.find((voice) => voice.voiceURI === settings.deviceVoice);
    if (chosen) return chosen;
  }
  const matching = voices.filter((voice) => voice.lang.toLowerCase().replace("_", "-").startsWith(currentLocale()));
  return (
    matching.find((voice) => /premium|enhanced|natural|neural/i.test(voice.name)) ??
    matching.find((voice) => voice.default) ??
    matching[0]
  );
}

/** Which voice reads answers right now, or undefined when none may. */
export function activeVoiceEngine(): VoiceEngine | undefined {
  if (settings.voiceEngine === "off") return undefined;
  if (settings.voiceEngine === "auto" && session.speechAutoplay !== undefined) return "server";
  return pickDeviceVoice() ? "device" : undefined;
}

/** When an answer is read without being asked: the reader's rule, else the profile's. */
export function autoplayRule(): "voice" | "always" | "never" {
  if (settings.autoplay !== "profile") return settings.autoplay;
  return session.speechAutoplay ?? "voice";
}

/** Whether something is being read, or fetched to be read. */
export function isSpeaking(): boolean {
  return speaking !== undefined;
}

/** Which voice is reading right now, if any. */
export function speakingEngine(): VoiceEngine | undefined {
  return speaking?.engine;
}

/**
 * Unlock playback from inside a user gesture.
 *
 * A browser will not start an audio context that no gesture ever opened, and
 * the moment an answer finishes is not a gesture: it is the end of a turn,
 * seconds after the click that caused it. So the context is opened and resumed
 * where the gestures actually are — the microphone, the send button, the 🔊 —
 * and by the time `turn_done` arrives it is already running. On iPhone this is
 * the difference between a voice that works and one that silently does not.
 * Speech synthesis has the same rule on iOS, and the same answer: one silent
 * utterance spoken inside the first gesture.
 */
export function unlockAudio(): void {
  const context = audioContextForPlayback();
  if (context && context.state === "suspended") {
    context.resume().catch(() => {
      // A refusal here is not worth a message of its own: `speak` reports it at
      // the moment there is actually an answer waiting to be heard.
    });
  }
  if (!deviceSpeechUnlocked && speechSynthesisAvailable() && activeVoiceEngine() === "device") {
    deviceSpeechUnlocked = true;
    try {
      const silent = new SpeechSynthesisUtterance(" ");
      silent.volume = 0;
      window.speechSynthesis.speak(silent);
    } catch {
      // Not every browser accepts an empty utterance; the real one will tell.
    }
  }
}

/**
 * The 🔊 control on one assistant turn.
 *
 * It exists beside the autoplay rule rather than instead of it: an answer to a
 * message typed by hand is not spoken unprompted, and it is still an answer
 * someone may want to hear — on a phone in a pocket, or because reading a long
 * reply aloud is easier than reading it.
 */
export function createSpeakButton(turn: HTMLElement): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "action-button speak-button";
  // Hidden until some voice can read, and shown again when one can: like the
  // microphone, the control belongs to a voice rather than to the page.
  button.hidden = activeVoiceEngine() === undefined;
  setSpeakControl(button, false);
  button.addEventListener("click", () => {
    // This click is itself the gesture, so the context is unlocked here even
    // when nothing was playing: the next answer can then be spoken unprompted.
    unlockAudio();
    const wasSpeaking = speaking?.button === button;
    // Cancels a synthesis in flight as well as one already sounding, so a
    // second press cannot queue a voice behind the one it just stopped.
    stopSpeaking();
    if (wasSpeaking) return;
    const text = answerText(turn);
    if (text !== undefined && text !== "") void speak(text, button);
  });
  return button;
}

/** One control, two meanings, told apart by the glyph and by the label. */
function setSpeakControl(button: HTMLElement | undefined, active: boolean): void {
  if (!button) return;
  button.classList.toggle("speaking", active);
  button.replaceChildren(icon(active ? ICON.stop : ICON.speaker));
  const label = active ? t("stopReading") : t("readAloud");
  button.title = label;
  button.setAttribute("aria-label", label);
}

/**
 * Show or hide every 🔊 at once, when a voice comes or goes.
 *
 * Queried rather than tracked in a list: the log is emptied wholesale on every
 * redraw, and a list of buttons would then hold rows that no longer exist.
 */
export function syncSpeakButtons(): void {
  const hidden = activeVoiceEngine() === undefined;
  for (const button of document.querySelectorAll<HTMLButtonElement>(".speak-button")) {
    button.hidden = hidden;
  }
}

/**
 * Stop the voice, wherever it is.
 *
 * One function rather than a call at each site, because the sites are the point:
 * recording, sending, stopping a turn, switching chat and switching profile all
 * mean "what is being said is no longer what anyone is doing". A voice that
 * keeps talking over the thing someone just did is the one failure this feature
 * must not have — it is the audio equivalent of a tool that runs after its
 * approval was withdrawn.
 */
export function stopSpeaking(): void {
  // Invalidates a synthesis in flight as well as one already playing: both are
  // awaited, and both check the token before they make a sound.
  speakToken += 1;
  const current = speaking;
  speaking = undefined;
  if (current?.source) {
    try {
      current.source.stop();
    } catch {
      // Already ended; resetting the control below is what matters.
    }
  }
  if (current?.engine === "device" && speechSynthesisAvailable()) {
    try {
      window.speechSynthesis.cancel();
    } catch {
      // Nothing was queued.
    }
  }
  setSpeakControl(current?.button, false);
}

/**
 * Read one answer, with whichever voice is active.
 *
 * `button` is present for the manual control and for an answer read unprompted
 * (it is that turn's own 🔊, which then shows ⏹ and can stop it).
 */
export async function speak(text: string, button?: HTMLElement): Promise<void> {
  const engine = activeVoiceEngine();
  if (engine === undefined) return;
  // One voice at a time: an answer arriving while a 🔊 is still reading an
  // older one replaces it rather than talking over it.
  stopSpeaking();
  speakToken += 1;
  const token = speakToken;
  speaking = { button, engine };
  setSpeakControl(button, true);
  if (engine === "device") {
    speakOnDevice(text, token);
    return;
  }
  const context = audioContextForPlayback();
  if (context === undefined) {
    stopSpeaking();
    return;
  }
  try {
    const response = await fetch("/api/speak", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text, lang: currentLocale() }),
    });
    // 204 is the host saying the answer had nothing to read — a reply made only
    // of a code block. Not an error, and not a silence to apologise for, so it
    // is the one non-2xx that shows no toast.
    if (response.status === 204) {
      if (token === speakToken) stopSpeaking();
      return;
    }
    if (!response.ok) {
      const payload: AnyRecord = await response.json().catch(() => ({}));
      throw new Error(response.status === 502 ? t("speechDown") : payload.error ?? `${response.status} ${response.statusText}`);
    }
    const decoded = await context.decodeAudioData(await response.arrayBuffer());
    if (token !== speakToken) return;
    if (context.state === "suspended") {
      // No gesture is in flight when a turn ends, so a context nobody ever
      // unlocked is still suspended. Saying so turns "the voice is broken" into
      // "tap once", which on a phone is the whole of the difference.
      stopSpeaking();
      showToast(t("tapToAllowAudio"));
      return;
    }
    const source = context.createBufferSource();
    source.buffer = decoded;
    source.connect(context.destination);
    source.addEventListener("ended", () => {
      // Only the playback this source belongs to; a later one has its own.
      if (speaking?.source === source) stopSpeaking();
    });
    speaking = { button, source, engine };
    source.start();
  } catch (error) {
    // A failure that has been superseded is not reported: the newer request
    // owns the page now, and its outcome is the one worth a message.
    if (token === speakToken) {
      stopSpeaking();
      showToast(errorMessage(error), "error");
    }
  }
}

/**
 * Read an answer with a voice installed on this device.
 *
 * Sentence by sentence rather than in one utterance: some browsers stop a long
 * utterance part-way without saying so, and a queue of short ones also lets
 * Stop land between sentences. Each step checks the token, so a barge-in ends
 * the queue as well as the sentence in progress.
 */
function speakOnDevice(text: string, token: number): void {
  const spoken = speakableText(text, DEVICE_SPEECH_MAX_CHARS, currentLocale());
  const voice = pickDeviceVoice();
  if (spoken === undefined || voice === undefined) {
    stopSpeaking();
    return;
  }
  const chunks = speechChunks(spoken);
  const synth = window.speechSynthesis;
  let index = 0;
  const next = (): void => {
    if (token !== speakToken) return;
    const chunk = chunks[index];
    index += 1;
    if (chunk === undefined) {
      stopSpeaking();
      return;
    }
    const utterance = new SpeechSynthesisUtterance(chunk);
    utterance.voice = voice;
    utterance.lang = voice.lang;
    utterance.rate = settings.rate;
    utterance.addEventListener("end", next);
    utterance.addEventListener("error", (event) => {
      if (token !== speakToken) return;
      if (event.error !== "interrupted" && event.error !== "canceled") showToast(t("speechDown"), "error");
      stopSpeaking();
    });
    synth.speak(utterance);
  };
  // Chrome can leave the queue paused after a tab was hidden; resuming an idle
  // queue is harmless everywhere else.
  synth.resume();
  next();
}

/** Device voices load late in some browsers: redraw what depends on them. */
export function wireVoices(): void {
  if (speechSynthesisAvailable()) {
    window.speechSynthesis.addEventListener?.("voiceschanged", () => {
      renderVoiceOptions();
      syncSpeakButtons();
      if (Object.keys(session.lastState).length > 0) applyState(session.lastState);
    });
  }
}
