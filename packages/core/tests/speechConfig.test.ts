/**
 * The `speech:` section decides whether any surface can read an answer aloud,
 * so — like `transcription:` — it is tested for what it REFUSES. The case that
 * is not style is the first one: an absent section must mean no voice rather
 * than a default endpoint, because the text a voice speaks is the text of
 * someone's conversation and the host has no business choosing who hears it.
 */

import { describe, expect, it } from "vitest";
import { ConfigError, validateConfig } from "../src/config.js";

const speech = (body: Record<string, unknown>) =>
  validateConfig({ speech: body }).speech;

describe("speech section", () => {
  it("is absent by default: no section, no voice", () => {
    expect(validateConfig({}).speech).toBeUndefined();
  });

  it("defaults the budget, the reading ceiling and autoplay around a given endpoint", () => {
    expect(speech({ apiBase: "http://127.0.0.1:8101" })).toEqual({
      apiBase: "http://127.0.0.1:8101",
      timeoutMs: 20_000,
      maxChars: 1_500,
      autoplay: "voice",
    });
  });

  it("refuses a section with no endpoint instead of picking a service", () => {
    expect(() => speech({})).toThrow(/apiBase/);
    expect(() => speech({ voice: "it_IT-paola-medium" })).toThrow(
      /will not pick a speech service/,
    );
  });

  it("refuses an endpoint that is not http", () => {
    expect(() => speech({ apiBase: "ws://127.0.0.1:8101" })).toThrow(
      /http or https/,
    );
    expect(() => speech({ apiBase: "not a url" })).toThrow(/valid URL/);
  });

  it("drops the trailing slash so a path can be appended", () => {
    expect(speech({ apiBase: "http://127.0.0.1:8101/" })?.apiBase).toBe(
      "http://127.0.0.1:8101",
    );
  });

  it("keeps a voice name and refuses one carrying more than a name", () => {
    expect(speech({ apiBase: "http://x.test", voice: "it_IT-paola-medium" })?.voice)
      .toBe("it_IT-paola-medium");
    expect(speech({ apiBase: "http://x.test", voice: "voice.onnx" })?.voice)
      .toBe("voice.onnx");
    // The name travels in a request body to another service, so a value that
    // could open a field or a path is refused here rather than forwarded.
    expect(() =>
      speech({ apiBase: "http://x.test", voice: 'a"b' }),
    ).toThrow(/voice name/);
    expect(() => speech({ apiBase: "http://x.test", voice: "../etc" })).toThrow(
      /voice name/,
    );
    expect(() => speech({ apiBase: "http://x.test", voice: "a b" })).toThrow(
      /voice name/,
    );
    expect(() => speech({ apiBase: "http://x.test", voice: "v".repeat(65) }))
      .toThrow(/voice name/);
  });

  it("treats an absent voice as the service's own choice", () => {
    expect(speech({ apiBase: "http://x.test" })?.voice).toBeUndefined();
  });

  it("accepts the three autoplay choices and refuses a fourth", () => {
    for (const autoplay of ["voice", "always", "never"]) {
      expect(speech({ apiBase: "http://x.test", autoplay })?.autoplay).toBe(autoplay);
    }
    // A misspelling here must not degrade into the default: "alwayss" would
    // otherwise read as "voice" and speak answers nobody asked to hear.
    expect(() => speech({ apiBase: "http://x.test", autoplay: "alwayss" })).toThrow(
      /voice, always, never/,
    );
    expect(() => speech({ apiBase: "http://x.test", autoplay: true })).toThrow(
      ConfigError,
    );
  });

  it("bounds the numbers a profile may ask for", () => {
    expect(
      speech({ apiBase: "http://x.test", timeoutMs: 8_000, maxChars: 400 }),
    ).toMatchObject({ timeoutMs: 8_000, maxChars: 400 });
    expect(() => speech({ apiBase: "http://x.test", timeoutMs: 10 })).toThrow(
      />= 1000/,
    );
    expect(() => speech({ apiBase: "http://x.test", timeoutMs: 600_000 })).toThrow(
      /<= 120000/,
    );
    expect(() => speech({ apiBase: "http://x.test", maxChars: 10 })).toThrow(
      />= 100/,
    );
    expect(() => speech({ apiBase: "http://x.test", maxChars: 100_000 })).toThrow(
      /<= 8000/,
    );
    expect(() => speech({ apiBase: "http://x.test", maxChars: 1.5 })).toThrow(
      /integer/,
    );
  });

  it("rejects an unknown key rather than ignoring a typo", () => {
    expect(() => speech({ apiBase: "http://x.test", apiBass: "y" })).toThrow(
      ConfigError,
    );
  });

  it("leaves the transcription section alone beside it", () => {
    const config = validateConfig({
      transcription: { apiBase: "http://127.0.0.1:8100" },
      speech: { apiBase: "http://127.0.0.1:8101" },
    });
    expect(config.transcription?.apiBase).toBe("http://127.0.0.1:8100");
    expect(config.speech?.apiBase).toBe("http://127.0.0.1:8101");
  });
});
