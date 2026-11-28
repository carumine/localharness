/**
 * The bridge to the profile's speech-to-text service: one upload, one string.
 *
 * It exists as its own module because it is the only part of the web host that
 * dials something other than the model endpoint, and that deserves to be read
 * in one place. Three properties hold here:
 *
 *   - the audio never reaches the filesystem. It arrives in a request body,
 *     becomes a buffer, and is forwarded; nothing writes a recording of someone
 *     speaking to disk, not even in a temporary directory;
 *   - the page never dials the service itself. The browser posts to this host
 *     and the host posts onward, which is what keeps `connect-src 'self'` in
 *     the page's CSP true and works from a browser that cannot reach the
 *     service's network at all;
 *   - what comes back is text, and text from a service is untrusted input. It
 *     is returned as a string to be rendered as a text node in the composer,
 *     never as markup.
 */

/** Ceiling on one decoded upload: two minutes of 16 kHz mono PCM is under 4 MB. */
export const MAX_AUDIO_BYTES = 12 * 1024 * 1024;

export interface TranscriptionService {
  apiBase: string;
  language?: string;
  timeoutMs: number;
}

/**
 * Decode the base64 audio of a request body into the bytes to forward.
 *
 * A result object rather than a throw: every failure here is a 400 whose
 * message is safe to hand back, and the caller turns it into one.
 *
 * The RIFF check is not ceremony. This host forwards the bytes to another
 * service, so it is the last place that can decline to be a generic relay for
 * whatever a page chose to base64-encode. The client converts to WAV before
 * uploading — every recording, from every browser — so anything else arriving
 * here is a bug or an abuse, and both are better refused.
 */
export function wavFromBase64(value: unknown): { audio: Buffer } | { error: string } {
  if (typeof value !== "string" || value === "") {
    return { error: "audio must be a base64 string" };
  }
  // Ceiling before decoding: base64 is 4 bytes per 3, so the encoded length
  // bounds the decoded one without allocating anything first.
  if (value.length > Math.ceil(MAX_AUDIO_BYTES / 3) * 4) {
    return { error: "the recording is too large to transcribe" };
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    return { error: "audio must be a base64 string" };
  }
  const audio = Buffer.from(value, "base64");
  if (audio.length > MAX_AUDIO_BYTES) {
    return { error: "the recording is too large to transcribe" };
  }
  // 44 bytes is the shortest canonical WAV header; anything below it cannot
  // carry one, whatever its first four bytes say.
  if (
    audio.length < 44 ||
    audio.toString("ascii", 0, 4) !== "RIFF" ||
    audio.toString("ascii", 8, 12) !== "WAVE"
  ) {
    return { error: "audio must be a WAV recording" };
  }
  return { audio };
}

/**
 * Compose a multipart/form-data body by hand.
 *
 * `FormData` with a `Blob` would also work on Node 22, but it would copy the
 * recording twice more and hide the exact bytes on the wire — and the wire
 * format is the thing being matched against another project's server. Text
 * fields come first so the parser on the far side meets the small parts before
 * the megabytes.
 */
export function multipartBody(
  boundary: string,
  fields: Readonly<Record<string, string>>,
  file: { field: string; filename: string; contentType: string; bytes: Buffer },
  // The return type is spelled out: only an array buffer this function owns is a
  // body `fetch` will take, and neither a Buffer nor a bare Uint8Array says so.
): Uint8Array<ArrayBuffer> {
  const parts: Uint8Array[] = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\ncontent-disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
        "utf8",
      ),
    );
  }
  parts.push(
    Buffer.from(
      `--${boundary}\r\ncontent-disposition: form-data; name="${file.field}"; ` +
        `filename="${file.filename}"\r\ncontent-type: ${file.contentType}\r\n\r\n`,
      "utf8",
    ),
    file.bytes,
    Buffer.from(`\r\n--${boundary}--\r\n`, "utf8"),
  );
  // Assembled into an array buffer this function owns rather than returned as a
  // Buffer: a Buffer can be a view onto pooled memory, which is not a body
  // `fetch` accepts, and copying it afterwards would copy the recording one more
  // time than this does.
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const body = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    body.set(part, offset);
    offset += part.byteLength;
  }
  return body;
}

/**
 * Read the transcript out of whatever the service answered.
 *
 * Deliberately generous about the envelope and strict about the result. Across
 * whisper.cpp builds the same request has answered with `{"text": …}`, with a
 * verbose object carrying the text alongside segments, and with the bare
 * transcript as plain text; none of those is worth a failure, because all three
 * carry the one thing the composer needs. A body that carries no usable string
 * returns undefined and becomes a 502 upstream — never an empty transcript
 * presented as a successful one, which would look like a microphone that heard
 * nothing.
 */
export function transcriptFrom(body: string): string | undefined {
  const trimmed = body.trim();
  if (trimmed === "") return undefined;
  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") {
        const text = (parsed as Record<string, unknown>).text;
        if (typeof text === "string" && text.trim() !== "") return oneLine(text);
      }
      return undefined;
    } catch {
      return undefined;
    }
  }
  return oneLine(trimmed);
}

/**
 * Join whisper's segments into one line.
 *
 * The newlines in a transcript are where the decoder's window happened to end,
 * not where the speaker paused, and each one is followed by a leading space. In
 * a composer that is a message someone dictated in one breath arriving in three
 * lines with ragged indents. The words are untouched; only the whitespace
 * between them is.
 */
function oneLine(text: string): string {
  return text.replace(/\s*\n+\s*/g, " ").trim();
}

/**
 * Upload one recording and return what was said.
 *
 * `response_format=json` is asked for and a non-JSON answer is still accepted:
 * see `transcriptFrom`. The timeout is the profile's, and it is enforced here
 * rather than left to the socket, because a transcription service that has
 * stopped answering must not hold the browser's request open — the page is
 * showing a spinner over someone's recording while it waits.
 */
export async function transcribe(
  service: TranscriptionService,
  audio: Buffer,
): Promise<string> {
  const boundary = `----localharness${Date.now().toString(36)}`;
  const body = multipartBody(
    boundary,
    {
      response_format: "json",
      // 0 makes the decode deterministic: the same recording transcribes the
      // same way twice, which is what makes a bad transcript reproducible.
      temperature: "0.0",
      ...(service.language ? { language: service.language } : {}),
    },
    {
      field: "file",
      filename: "recording.wav",
      contentType: "audio/wav",
      bytes: audio,
    },
  );

  const response = await fetch(`${service.apiBase}/inference`, {
    method: "POST",
    // Only the content type: the length is the runtime's to set, and a second
    // opinion about it is how a body gets truncated.
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
    body,
    signal: AbortSignal.timeout(service.timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`transcription service answered ${response.status}`);
  }
  const transcript = transcriptFrom(await response.text());
  if (transcript === undefined) {
    throw new Error("transcription service returned no text");
  }
  return transcript;
}
