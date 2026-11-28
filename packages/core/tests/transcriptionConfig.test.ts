/**
 * The `transcription:` section decides whether any surface has a microphone, so
 * it is tested for what it REFUSES. Two of these cases are not style: an absent
 * section must mean no microphone rather than a default endpoint, and a language
 * whisper does not know must fail here — the server answers 200 and transcribes
 * the audio as if it were that language, so nothing downstream can catch it.
 */

import { describe, expect, it } from "vitest";
import { ConfigError, validateConfig } from "../src/config.js";

const transcription = (body: Record<string, unknown>) =>
  validateConfig({ transcription: body }).transcription;

describe("transcription section", () => {
  it("is absent by default: no section, no microphone", () => {
    expect(validateConfig({}).transcription).toBeUndefined();
  });

  it("defaults the budget and the recording ceiling around a given endpoint", () => {
    expect(transcription({ apiBase: "http://127.0.0.1:8100" })).toEqual({
      apiBase: "http://127.0.0.1:8100",
      timeoutMs: 60_000,
      maxSeconds: 120,
    });
  });

  it("refuses a section with no endpoint instead of picking a service", () => {
    expect(() => transcription({})).toThrow(/apiBase/);
    expect(() => transcription({ language: "it" })).toThrow(
      /will not pick a transcription service/,
    );
  });

  it("refuses an endpoint that is not http", () => {
    expect(() => transcription({ apiBase: "ws://127.0.0.1:8100" })).toThrow(
      /http or https/,
    );
    expect(() => transcription({ apiBase: "not a url" })).toThrow(/valid URL/);
  });

  it("drops the trailing slash so a path can be appended", () => {
    expect(transcription({ apiBase: "http://127.0.0.1:8100/" })?.apiBase).toBe(
      "http://127.0.0.1:8100",
    );
  });

  it("keeps a language whisper knows and refuses one it does not", () => {
    expect(transcription({ apiBase: "http://x.test", language: "it" })?.language)
      .toBe("it");
    expect(() =>
      transcription({ apiBase: "http://x.test", language: "italiano" }),
    ).toThrow(ConfigError);
    // Shape alone would have accepted this one, and whisper would have answered
    // 200 with confident nonsense.
    expect(() => transcription({ apiBase: "http://x.test", language: "xx" }))
      .toThrow(/language whisper knows/);
  });

  it("treats auto as detection rather than as a language", () => {
    const config = transcription({ apiBase: "http://x.test", language: "auto" });
    expect(config?.language).toBeUndefined();
  });

  it("bounds the ceilings a profile may ask for", () => {
    expect(
      transcription({ apiBase: "http://x.test", timeoutMs: 15_000, maxSeconds: 30 }),
    ).toMatchObject({ timeoutMs: 15_000, maxSeconds: 30 });
    expect(() => transcription({ apiBase: "http://x.test", maxSeconds: 1 })).toThrow(
      />= 5/,
    );
    expect(() => transcription({ apiBase: "http://x.test", maxSeconds: 3_600 })).toThrow(
      /<= 600/,
    );
    expect(() => transcription({ apiBase: "http://x.test", timeoutMs: 10 })).toThrow(
      />= 1000/,
    );
  });

  it("rejects an unknown key rather than ignoring a typo", () => {
    expect(() => transcription({ apiBase: "http://x.test", languange: "it" })).toThrow(
      ConfigError,
    );
  });

  it("validates the section in every profile, active or not", () => {
    expect(() =>
      validateConfig({ transcription: { apiBase: "http://x.test" } }),
    ).not.toThrow();
  });
});
