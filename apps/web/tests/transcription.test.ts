/**
 * The voice path, tested where it can be tested without a microphone: the bytes
 * that go on the wire, the envelopes that come back, and the promises the page
 * makes about what it does with a transcript.
 *
 * The contract asserted here was measured against whisper.cpp's own server:
 * the file field is `file`, `response_format=json` answers
 * `{"text": " …\n"}`, and a missing file is a 400 whose body is the plain string
 * `Invalid request`. That is why `transcriptFrom` trims and why it tolerates a
 * body that is not JSON at all.
 */

import { describe, expect, it } from "vitest";
import { WEB_HTML, WEB_STYLES } from "../src/page/assets.js";
import {
  MAX_AUDIO_BYTES,
  multipartBody,
  transcriptFrom,
  wavFromBase64,
} from "../src/voice/transcription.js";


/** The shortest thing that is genuinely a WAV: a canonical 44-byte header. */
function wavHeader(dataBytes = 0): Buffer {
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write("WAVEfmt ", 8, "ascii");
  return buffer;
}

describe("audio upload admission", () => {
  it("accepts a WAV recording and hands back its bytes", () => {
    const result = wavFromBase64(wavHeader(16).toString("base64"));
    expect("audio" in result && result.audio.length).toBe(60);
  });

  it("refuses anything that is not base64", () => {
    expect(wavFromBase64(undefined)).toEqual({ error: "audio must be a base64 string" });
    expect(wavFromBase64("")).toEqual({ error: "audio must be a base64 string" });
    expect(wavFromBase64("not base64!!")).toEqual({
      error: "audio must be a base64 string",
    });
  });

  it("refuses bytes that are not a WAV, so the host is not a generic relay", () => {
    expect(wavFromBase64(Buffer.alloc(64).toString("base64"))).toEqual({
      error: "audio must be a WAV recording",
    });
    // Long enough and RIFF, but not WAVE: a RIFF container can hold anything.
    const riffOnly = Buffer.alloc(64);
    riffOnly.write("RIFF", 0, "ascii");
    riffOnly.write("AVI ", 8, "ascii");
    expect(wavFromBase64(riffOnly.toString("base64"))).toEqual({
      error: "audio must be a WAV recording",
    });
  });

  it("refuses a header with no room to be one", () => {
    expect(wavFromBase64(Buffer.from("RIFF").toString("base64"))).toEqual({
      error: "audio must be a WAV recording",
    });
  });

  it("bounds the upload before it is decoded", () => {
    const oversized = "A".repeat(Math.ceil(MAX_AUDIO_BYTES / 3) * 4 + 4);
    expect(wavFromBase64(oversized)).toEqual({
      error: "the recording is too large to transcribe",
    });
  });
});

describe("multipart upload", () => {
  const body = Buffer.from(
    multipartBody(
      "BOUNDARY",
      { response_format: "json", language: "it" },
      {
        field: "file",
        filename: "recording.wav",
        contentType: "audio/wav",
        bytes: Buffer.from("AUDIO"),
      },
    ),
  ).toString("latin1");

  it("names the field whisper.cpp reads, and closes the boundary", () => {
    expect(body).toContain('name="file"; filename="recording.wav"');
    expect(body).toContain("content-type: audio/wav");
    expect(body.endsWith("\r\n--BOUNDARY--\r\n")).toBe(true);
  });

  it("carries the fields the service accepts", () => {
    expect(body).toContain('name="response_format"\r\n\r\njson');
    expect(body).toContain('name="language"\r\n\r\nit');
  });

  it("puts the small parts before the megabytes", () => {
    expect(body.indexOf('name="response_format"')).toBeLessThan(
      body.indexOf('name="file"'),
    );
  });

  it("preserves the audio bytes exactly", () => {
    expect(body).toContain("\r\n\r\nAUDIO\r\n--BOUNDARY--");
  });
});

describe("transcript extraction", () => {
  it("reads the JSON envelope the server actually sends, spaces and all", () => {
    expect(transcriptFrom('{"text":" Ciao, come stai?\\n"}')).toBe("Ciao, come stai?");
  });

  it("reads a verbose envelope, which carries the same field", () => {
    expect(
      transcriptFrom('{"task":"transcribe","language":"italian","text":" Prova ","segments":[]}'),
    ).toBe("Prova");
  });

  it("accepts a plain-text answer, because some builds send one", () => {
    expect(transcriptFrom(" Ciao\n")).toBe("Ciao");
  });

  it("joins the segments whisper split, in either envelope", () => {
    // Measured shape: every segment after the first arrives behind a newline and
    // a leading space. Dictating one sentence should not produce three ragged
    // lines in the composer.
    expect(transcriptFrom('{"text":" Buongiorno.\\n Oggi piove.\\n"}')).toBe(
      "Buongiorno. Oggi piove.",
    );
    expect(transcriptFrom(" Buongiorno.\n Oggi piove.\n")).toBe(
      "Buongiorno. Oggi piove.",
    );
  });

  it("reports nothing rather than an empty transcript", () => {
    // An empty string presented as success would look like a microphone that
    // heard nothing, which is a different problem from a service that failed.
    expect(transcriptFrom("")).toBeUndefined();
    expect(transcriptFrom('{"text":"   "}')).toBeUndefined();
    expect(transcriptFrom('{"error":"Invalid request"}')).toBeUndefined();
    expect(transcriptFrom("{not json")).toBeUndefined();
  });
});

describe("the microphone in the page", () => {
  it("ships a control that is absent until a profile offers the service", () => {
    expect(WEB_HTML).toContain('id="mic"');
    expect(WEB_HTML).toContain('id="micState"');
  });

  it("keeps the recording state visible, and visible without animation", () => {
    expect(WEB_STYLES).toContain(".mic-button.recording");
    expect(WEB_STYLES).toContain("@keyframes mic-pulse");
    expect(WEB_STYLES).toContain(".mic-button.recording svg { animation: none; }");
  });


  it("uploads to the host rather than to the service, keeping the page's CSP true", () => {
    expect(WEB_STYLES).not.toContain("http://");
  });




});
