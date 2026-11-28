/**
 * The bridge to the profile's text-to-speech service: one answer, one WAV.
 *
 * It is the mirror image of `transcription.ts` and exists for the same reason:
 * this and that module are the only parts of the web host that dial something
 * other than the model endpoint, and each deserves to be read in one place.
 * Three properties hold here, and they are the same three:
 *
 *   - the audio never reaches the filesystem. It arrives in a response body,
 *     becomes a buffer, and is written straight to the browser; nothing writes a
 *     recording of a conversation to disk, not even in a temporary directory;
 *   - the page never dials the service itself. The browser posts to this host
 *     and the host posts onward, which is what keeps `connect-src 'self'` in the
 *     page's CSP true and works from a browser that cannot reach the service's
 *     network at all;
 *   - what comes back is bytes from a service, so it is checked before it is
 *     forwarded. This host is not a generic relay for whatever a synthesiser
 *     answers with, and the page is not a place to discover that it answered
 *     with an HTML error page.
 *
 * The one thing on this route that has no counterpart on the way in is
 * `speakableText`: an answer is Markdown, and Markdown read aloud is a list of
 * punctuation. It lives in `speakable.ts` so that the page's on-device voice
 * follows the same rule, and is re-exported here for the route that uses it.
 */

/**
 * Ceiling on the text a page may ask to have read, before any rewriting.
 *
 * Generous rather than tight: it exists to stop this route from being useful as
 * an open synthesis service for arbitrary documents, not to second-guess the
 * profile's own `maxChars`, which is the number that actually decides how much
 * gets spoken.
 */
export const MAX_SPEECH_REQUEST_CHARS = 32 * 1024;

/**
 * Ceiling on one synthesised answer.
 *
 * Twenty megabytes is many minutes of speech at the rates a local synthesiser
 * produces, so this is never reached by an answer that was worth reading. It is
 * here because the alternative is a service that answers with a gigabyte and a
 * host that buffers it.
 */
export const MAX_TTS_AUDIO_BYTES = 20 * 1024 * 1024;

export interface SpeechService {
  apiBase: string;
  voice?: string;
  timeoutMs: number;
  maxChars: number;
}

/**
 * The rewrite from Markdown to speech lives in `speakable.ts`, shared with the
 * page: a profile without a synthesiser can still be read aloud by a voice on
 * the device, and both voices must say the same thing about the same answer.
 */
export { speakableText } from "./speakable.js";

/** Read a short ASCII tag out of a byte range, without allocating a Buffer. */
function asciiTag(bytes: Uint8Array, start: number, end: number): string {
  let tag = "";
  for (let index = start; index < end; index += 1) tag += String.fromCharCode(bytes[index]!);
  return tag;
}

/**
 * Check what the service answered with before any of it is forwarded.
 *
 * A result object rather than a throw, matching `wavFromBase64` on the way in:
 * every failure here is a 502 whose message is safe to hand back, and the
 * caller turns it into one while the service's own words stay on the host's
 * console.
 *
 * The RIFF check is not ceremony, and it is the same argument as the one on the
 * upload. This host forwards bytes to a browser that will decode them as audio;
 * a service that answers with an HTML error page, a JSON envelope or a partial
 * write is a failure worth reporting as one, not a `decodeAudioData` exception
 * in a tab nobody is watching.
 */
export function wavFromTts(bytes: Uint8Array): { audio: Buffer } | { error: string } {
  if (bytes.byteLength > MAX_TTS_AUDIO_BYTES) {
    return { error: "the speech service answered with too much audio" };
  }
  // 44 bytes is the shortest canonical WAV header; anything below it cannot
  // carry one, whatever its first four bytes say.
  if (
    bytes.byteLength < 44 ||
    asciiTag(bytes, 0, 4) !== "RIFF" ||
    asciiTag(bytes, 8, 12) !== "WAVE"
  ) {
    return { error: "the speech service did not answer with a WAV" };
  }
  // Copied rather than viewed: the bytes belong to this host from here on, and
  // a view onto a buffer `fetch` may reuse is not ownership.
  return { audio: Buffer.from(bytes) };
}

/**
 * Synthesise one answer and return its WAV.
 *
 * The request shape is the part of this module that is a guess, and it is
 * isolated here for exactly that reason. It was written against Piper's HTTP
 * server — `POST /` with a JSON body carrying `text`, answering `audio/wav` —
 * which is the same posture whisper.cpp's `/inference` has on the way in, and it
 * must be re-measured against the running service the way the transcription
 * contract was measured. Changing the shape of one request
 * is the whole cost of being wrong.
 *
 * The voice travels as a query parameter rather than as a field in the body.
 * Both are guesses about a server this host does not control, but an unknown
 * query parameter is ignored by almost anything, while an unknown body field is
 * a 400 on a server that validates its input — and a 400 here would silence a
 * voice that was configured correctly. `speech.voice` is validated to
 * `[A-Za-z0-9_.-]` in the config for the same reason, so the name is already
 * URL-safe before it is encoded.
 *
 * The timeout is the profile's and is enforced here rather than left to the
 * socket: a synthesiser that has stopped answering must not hold the browser's
 * request open while someone waits to hear an answer they have already read.
 */
export async function synthesize(
  service: SpeechService,
  text: string,
): Promise<Buffer> {
  const target = new URL(`${service.apiBase}/`);
  if (service.voice) target.searchParams.set("voice", service.voice);
  const response = await fetch(target.toString(), {
    method: "POST",
    // Only the content type: the length is the runtime's to set, and a second
    // opinion about it is how a body gets truncated.
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text }),
    signal: AbortSignal.timeout(service.timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`speech service answered ${response.status}`);
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.startsWith("audio/")) {
    throw new Error(
      `speech service answered ${contentType === "" ? "no content type" : contentType}, not audio`,
    );
  }
  const checked = wavFromTts(new Uint8Array(await response.arrayBuffer()));
  if ("error" in checked) {
    throw new Error(checked.error);
  }
  return checked.audio;
}
