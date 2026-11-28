/**
 * Validation of the `transcription:` section — the profile's speech-to-text
 * service, and therefore the switch that decides whether a surface has a
 * microphone at all.
 *
 * The section is validated for what it REFUSES, like `web:`, and for the same
 * reason: absence must mean "no microphone", never "a microphone pointed at a
 * default the user never wrote". There is no built-in endpoint here, because a
 * host that guessed one would be sending someone's voice to a service it chose.
 */

import { ConfigError, optionalNumber, optionalString } from "./primitives.js";
import type { TranscriptionConfig } from "./types.js";

export const TRANSCRIPTION_KEYS = [
  "apiBase",
  "language",
  "timeoutMs",
  "maxSeconds",
] as const;

/**
 * The languages whisper actually knows, as a closed set.
 *
 * A pattern would have been enough to catch a shape mistake, and not enough to
 * catch the mistake that matters: measured against whisper.cpp, an unknown
 * code is not refused. The server answers 200 and transcribes
 * the audio as though it were that language, which produces fluent, confident,
 * wrong text — the worst kind of failure, because nothing anywhere reports it.
 * So the vocabulary lives here, and a typo fails at startup like every other
 * typo in this file.
 */
const WHISPER_LANGUAGES = new Set([
  "af", "am", "ar", "as", "az", "ba", "be", "bg", "bn", "bo", "br", "bs", "ca",
  "cs", "cy", "da", "de", "el", "en", "es", "et", "eu", "fa", "fi", "fo", "fr",
  "gl", "gu", "ha", "haw", "he", "hi", "hr", "ht", "hu", "hy", "id", "is", "it",
  "ja", "jw", "ka", "kk", "km", "kn", "ko", "la", "lb", "ln", "lo", "lt", "lv",
  "mg", "mi", "mk", "ml", "mn", "mr", "ms", "mt", "my", "ne", "nl", "nn", "no",
  "oc", "pa", "pl", "ps", "pt", "ro", "ru", "sa", "sd", "si", "sk", "sl", "sn",
  "so", "sq", "sr", "su", "sv", "sw", "ta", "te", "tg", "th", "tk", "tl", "tr",
  "tt", "uk", "ur", "uz", "vi", "yi", "yo", "yue", "zh",
]);

/**
 * Build the section, or `undefined` when the profile does not declare one.
 *
 * `present` rather than an emptiness test: `transcription: {}` is a user saying
 * "I want this" without saying where, and that has to fail loudly instead of
 * quietly disabling the feature they just asked for.
 */
export function buildTranscription(
  transcription: Record<string, unknown>,
  present: boolean,
): TranscriptionConfig | undefined {
  if (!present) return undefined;

  const apiBase = optionalString(transcription, "transcription", "apiBase");
  if (apiBase === undefined) {
    throw new ConfigError(
      `"transcription.apiBase" is required: the host will not pick a transcription service for you`,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(apiBase);
  } catch {
    throw new ConfigError(`"transcription.apiBase" is not a valid URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConfigError(`"transcription.apiBase" must be http or https`);
  }

  const language = optionalString(transcription, "transcription", "language");
  if (
    language !== undefined &&
    language !== "auto" &&
    !WHISPER_LANGUAGES.has(language)
  ) {
    throw new ConfigError(
      `"transcription.language" must be a language whisper knows, such as "it", or "auto" to detect it`,
    );
  }

  return {
    // Stored without its trailing slash so callers can append a path without
    // producing "//inference", which whisper.cpp answers with a 404.
    apiBase: parsed.toString().replace(/\/$/, ""),
    ...(language === undefined || language === "auto" ? {} : { language }),
    timeoutMs:
      optionalNumber(transcription, "transcription", "timeoutMs", {
        integer: true,
        min: 1_000,
        max: 300_000,
      }) ?? 60_000,
    // Two minutes: past that a "voice note" is a recording, and a transcript
    // that long is better produced by a file than by holding a button.
    maxSeconds:
      optionalNumber(transcription, "transcription", "maxSeconds", {
        integer: true,
        min: 5,
        max: 600,
      }) ?? 120,
  };
}
