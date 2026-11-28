/**
 * The microphone: record, convert, transcribe, and put the words in the box.
 *
 * Four properties are deliberate, and each is a decision this surface makes
 * differently from a voice assistant:
 *
 *   - the transcript is not sent on its own. It lands in the composer, where it
 *     can be read and corrected before anything leaves — whisper is confident
 *     about the proper nouns it gets wrong, and this is the only moment anyone
 *     can catch that. Sending straight away is a setting the reader can turn
 *     on, never a default;
 *   - the audio goes to the host, not to the service. The page therefore keeps
 *     `connect-src 'self'`, and a browser that cannot reach the transcription
 *     service's network still records perfectly well;
 *   - the conversion happens here. Every browser's recorder produces a different
 *     container — webm/opus, mp4/aac — and the service accepts WAV, so the page
 *     hands over one format and the host stays free of an audio decoder;
 *   - recording is allowed while the model is answering, for the same reason the
 *     textarea is: composing the next message costs the host nothing, and
 *     sending is what a running turn refuses.
 */
import { api } from "../core/api.js";
import { micButton, micCancel, micLevel, micState, recordingBar } from "../core/dom.js";
import { settings, t } from "../core/preferences.js";
import { session } from "../core/state.js";
import { errorMessage, showToast } from "../core/ui.js";
import { audioContextForPlayback, stopSpeaking, unlockAudio } from "../conversation/speaker.js";
import { insertDictation, submit } from "./composer.js";
import { base64FromBytes, encodeWav, TARGET_SAMPLE_RATE } from "./wav.js";

type MicPhase = "idle" | "recording" | "transcribing";

/** Containers to ask the recorder for, best first; Safari only offers the last. */
export const RECORDER_TYPES = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"];

let micPhase: MicPhase = "idle";
let recorder: MediaRecorder | undefined;
let recorderStream: MediaStream | undefined;
let recorderChunks: Blob[] = [];
let recordingTicker: number | undefined;
let recordingStartedAt = 0;
// Set while a recording is being thrown away, so the recorder's own stop event
// does not go on to transcribe it. `stop()` is asynchronous: this flag is what
// makes cancelling and stopping two different outcomes of the same event.
let recordingDiscarded = false;
/** The live input level, drawn while recording so a silent mic is visible. */
let levelMeter: { analyser: AnalyserNode; source: MediaStreamAudioSourceNode; frame: number; history: number[] } | undefined;

export function currentMicPhase(): MicPhase {
  return micPhase;
}

export function setMicPhase(phase: MicPhase, label = ""): void {
  micPhase = phase;
  micButton.classList.toggle("recording", phase === "recording");
  micButton.setAttribute("aria-pressed", String(phase === "recording"));
  micButton.disabled = phase === "transcribing";
  const title =
    phase === "recording"
      ? t("stopRecording")
      : phase === "transcribing"
        ? t("transcribing")
        : session.transcriptionAvailable === false
          ? `${t("recordVoice")} — ${t("capDictationDown")}`
          : t("recordVoice");
  micButton.title = title;
  micButton.setAttribute("aria-label", title);
  micState.classList.toggle("recording", phase === "recording");
  micState.textContent = label;
  micState.hidden = label === "";
  recordingBar.hidden = phase === "idle";
  micCancel.hidden = phase !== "recording";
}

function startLevelMeter(stream: MediaStream): void {
  const context = audioContextForPlayback();
  if (!context) return;
  try {
    const source = context.createMediaStreamSource(stream);
    const analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    // Connected to the analyser only, never to the speakers: hearing yourself
    // with a delay is the fastest way to stop talking.
    source.connect(analyser);
    levelMeter = { analyser, source, frame: 0, history: [] };
    const samples = new Uint8Array(analyser.fftSize);
    const accent = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#8b7cff";
    const draw = (): void => {
      if (!levelMeter) return;
      levelMeter.analyser.getByteTimeDomainData(samples);
      let sum = 0;
      for (const sample of samples) sum += ((sample - 128) / 128) ** 2;
      const level = Math.min(1, Math.sqrt(sum / samples.length) * 4);
      const ratio = window.devicePixelRatio || 1;
      const width = Math.max(1, Math.round(micLevel.clientWidth * ratio));
      const height = Math.max(1, Math.round(micLevel.clientHeight * ratio));
      if (micLevel.width !== width || micLevel.height !== height) {
        micLevel.width = width;
        micLevel.height = height;
      }
      const bar = 3 * ratio;
      const gap = 2 * ratio;
      const capacity = Math.max(1, Math.floor(width / (bar + gap)));
      levelMeter.history.push(level);
      if (levelMeter.history.length > capacity) levelMeter.history.splice(0, levelMeter.history.length - capacity);
      const canvas = micLevel.getContext("2d");
      if (canvas) {
        const history = levelMeter.history;
        canvas.clearRect(0, 0, width, height);
        canvas.fillStyle = accent;
        history.forEach((value, index) => {
          const barHeight = Math.max(2 * ratio, value * height);
          const x = width - (history.length - index) * (bar + gap);
          canvas.globalAlpha = 0.35 + value * 0.65;
          canvas.fillRect(x, (height - barHeight) / 2, bar, barHeight);
        });
        canvas.globalAlpha = 1;
      }
      levelMeter.frame = window.requestAnimationFrame(draw);
    };
    levelMeter.frame = window.requestAnimationFrame(draw);
  } catch {
    levelMeter = undefined;
  }
}

function stopLevelMeter(): void {
  if (!levelMeter) return;
  window.cancelAnimationFrame(levelMeter.frame);
  try {
    levelMeter.source.disconnect();
  } catch {
    // Already disconnected.
  }
  levelMeter = undefined;
  micLevel.getContext("2d")?.clearRect(0, 0, micLevel.width, micLevel.height);
}

/** Release the OS-level capture. Until this runs, the browser shows a live mic. */
function releaseRecorder(): void {
  if (recordingTicker !== undefined) window.clearInterval(recordingTicker);
  recordingTicker = undefined;
  stopLevelMeter();
  for (const track of recorderStream?.getTracks() ?? []) track.stop();
  recorderStream = undefined;
  recorder = undefined;
}

/** Throw the current recording away instead of transcribing it. */
export function discardRecording(): void {
  if (micPhase === "idle") return;
  recordingDiscarded = true;
  try {
    if (recorder?.state === "recording") recorder.stop();
  } catch {
    // Already stopped; releasing the capture below is what matters.
  }
  recorderChunks = [];
  releaseRecorder();
  setMicPhase("idle");
}

export async function startRecording(): Promise<void> {
  const limit = session.transcriptionMaxSeconds;
  if (limit === undefined) return;
  // A page served over plain HTTP that is not loopback has no microphone at
  // all, and the browser's own refusal does not say why. Saying it here is the
  // difference between a bug report and a proxy that needs a certificate.
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
    showToast(window.isSecureContext ? t("cannotRecord") : t("needHttps"), "error");
    return;
  }
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
  } catch (error) {
    // A refusal and a missing device are different problems, and the browser
    // already knows which one it is: its reason is passed through rather than
    // replaced by a guess.
    showToast(
      error instanceof DOMException && error.name === "NotAllowedError"
        ? t("micDenied")
        : t("noMic", { detail: errorMessage(error) }),
      "error",
    );
    return;
  }

  recordingDiscarded = false;
  recorderChunks = [];
  recorderStream = stream;
  const mimeType = RECORDER_TYPES.find((type) => MediaRecorder.isTypeSupported?.(type));
  recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
  recorder.addEventListener("dataavailable", (event) => {
    if (event.data.size > 0) recorderChunks.push(event.data);
  });
  recorder.addEventListener("stop", () => {
    const captured = recorderChunks;
    recorderChunks = [];
    const discarded = recordingDiscarded;
    releaseRecorder();
    if (discarded || captured.length === 0) {
      setMicPhase("idle");
      return;
    }
    void transcribeRecording(new Blob(captured, { type: captured[0]!.type })).then(sendDictationIfChosen);
  });
  // An error from the recorder leaves nothing worth transcribing, and silence
  // here would leave the button lit over a capture nobody can stop.
  recorder.addEventListener("error", () => {
    showToast(t("recordingFailed"), "error");
    discardRecording();
  });

  recordingStartedAt = Date.now();
  recorder.start();
  setMicPhase("recording", "0:00");
  startLevelMeter(stream);
  recordingTicker = window.setInterval(() => {
    const seconds = Math.floor((Date.now() - recordingStartedAt) / 1000);
    micState.textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
    // The ceiling stops the recorder and keeps what was said rather than
    // discarding it: someone who talked past the limit still meant the part
    // that fitted inside it.
    if (seconds >= limit) {
      showToast(t("recordingLimit", { limit }));
      stopRecording();
    }
  }, 250);
}

export function stopRecording(): void {
  if (micPhase !== "recording") return;
  if (recordingTicker !== undefined) window.clearInterval(recordingTicker);
  recordingTicker = undefined;
  stopLevelMeter();
  setMicPhase("transcribing", t("transcribing"));
  try {
    recorder?.stop();
  } catch (error) {
    showToast(errorMessage(error), "error");
    discardRecording();
  }
}

/**
 * Decode whatever the recorder produced and re-encode it as 16 kHz mono WAV.
 *
 * `decodeAudioData` is the browser's own decoder, so one path covers every
 * container without shipping one. `OfflineAudioContext` then does the downmix
 * and the resample the way the audio pipeline does them — hand-rolled
 * decimation would alias, and whisper hears aliasing as words that were never
 * said. Where a browser refuses a 16 kHz context (older Safari did), the
 * decoded rate is kept and the service resamples on its side: a larger upload
 * is better than no recording.
 */
async function wavFromRecording(blob: Blob): Promise<Uint8Array> {
  const context = new AudioContext();
  let decoded: AudioBuffer;
  try {
    decoded = await context.decodeAudioData(await blob.arrayBuffer());
  } finally {
    void context.close();
  }
  try {
    const frames = Math.max(1, Math.round(decoded.duration * TARGET_SAMPLE_RATE));
    const offline = new OfflineAudioContext(1, frames, TARGET_SAMPLE_RATE);
    const source = offline.createBufferSource();
    source.buffer = decoded;
    source.connect(offline.destination);
    source.start();
    const rendered = await offline.startRendering();
    return encodeWav(rendered.getChannelData(0), TARGET_SAMPLE_RATE);
  } catch {
    return encodeWav(decoded.getChannelData(0), decoded.sampleRate);
  }
}

/**
 * Convert, upload, and put the transcript in the composer.
 *
 * On failure nothing is inserted and the reason is shown: an empty transcript
 * presented as a success would look like a microphone that heard nothing.
 * Resolves to whether words were inserted.
 */
async function transcribeRecording(blob: Blob): Promise<boolean> {
  try {
    const wav = await wavFromRecording(blob);
    const payload = await api("/api/transcribe", {
      method: "POST",
      body: JSON.stringify({ audio: base64FromBytes(wav) }),
    });
    const text = typeof payload.text === "string" ? payload.text.trim() : "";
    if (text === "") {
      showToast(t("nothingTranscribed"));
      return false;
    }
    insertDictation(text);
    return true;
  } catch (error) {
    const status = (error as { status?: number }).status;
    showToast(status === 502 ? t("transcriptionDown") : errorMessage(error), "error");
    return false;
  } finally {
    setMicPhase("idle");
  }
}

/** The one opt-in path from a transcript to a sent message: the reader's setting. */
function sendDictationIfChosen(inserted: boolean): void {
  if (inserted && settings.autoSend && !session.busy) void submit();
}

/**
 * One control, two actions, decided by the phase. A separate stop button would
 * be dead weight whenever nothing is recording, and this one already shows
 * which state it is in.
 */
export function wireMicrophone(): void {
  micButton.addEventListener("click", () => {
    // Recording over a voice that is still talking means recording the voice, so
    // pressing the microphone is a barge-in. Unlocking here as well is what lets a
    // later answer be spoken on a phone where the send button was never tapped.
    unlockAudio();
    stopSpeaking();
    if (micPhase === "recording") stopRecording();
    else if (micPhase === "idle") void startRecording();
  });
  micCancel.addEventListener("click", discardRecording);
}
