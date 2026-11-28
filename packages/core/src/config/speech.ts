/**
 * Validation of the `speech:` section — the profile's text-to-speech service,
 * and therefore the switch that decides whether a surface can read an answer
 * aloud at all.
 *
 * It is the mirror image of `transcription:` and inherits both of its rules.
 * Absence must mean "no voice", never "a voice pointed at a default the user
 * never wrote": there is no built-in endpoint here, because a host that guessed
 * one would be sending the text of someone's conversation to a service it chose.
 * And `speech: {}` is a user saying "I want this" without saying where, so it
 * fails loudly instead of quietly disabling the feature they just asked for.
 */

import {
  ConfigError,
  optionalLiteral,
  optionalNumber,
  optionalString,
} from "./primitives.js";
import type { SpeechAutoplay, SpeechConfig } from "./types.js";

export const SPEECH_KEYS = [
  "apiBase",
  "voice",
  "timeoutMs",
  "maxChars",
  "autoplay",
] as const;

/**
 * The autoplay choices, typed against the union rather than spelled freely.
 *
 * "voice" is the default and the only one that answers a question with a
 * question's own medium: an answer is read aloud when the message that provoked
 * it was dictated. "always" is for a screen nobody is looking at, and "never"
 * keeps the service configured for the manual control alone — which is also how
 * a surface stays quiet on a shared machine without giving up the voice.
 */
const SPEECH_AUTOPLAY: readonly SpeechAutoplay[] = ["voice", "always", "never"];

/**
 * The shape of a voice name.
 *
 * Unlike `transcription.language`, this cannot be checked against a vocabulary:
 * which voices exist is a property of the service the profile named, and of the
 * models someone downloaded onto it, so the host has no list to consult. What it
 * can do is refuse the characters that would make the name something other than
 * a name. It travels in a request body to another service, and a value carrying
 * a slash, a space or a quote is a path or a field someone tried to smuggle
 * through a configuration file.
 */
const VOICE_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * Build the section, or `undefined` when the profile does not declare one.
 *
 * `present` rather than an emptiness test, for the reason `buildTranscription`
 * gives: an empty section is a request, not a deactivation.
 */
export function buildSpeech(
  speech: Record<string, unknown>,
  present: boolean,
): SpeechConfig | undefined {
  if (!present) return undefined;

  const apiBase = optionalString(speech, "speech", "apiBase");
  if (apiBase === undefined) {
    throw new ConfigError(
      `"speech.apiBase" is required: the host will not pick a speech service for you`,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(apiBase);
  } catch {
    throw new ConfigError(`"speech.apiBase" is not a valid URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConfigError(`"speech.apiBase" must be http or https`);
  }

  const voice = optionalString(speech, "speech", "voice");
  if (voice !== undefined && !VOICE_PATTERN.test(voice)) {
    throw new ConfigError(
      `"speech.voice" must be a voice name: letters, digits, dot, dash and underscore, up to 64 characters`,
    );
  }

  return {
    // Stored without its trailing slash so callers can append a path without
    // producing "//", which the servers this talks to answer with a 404.
    apiBase: parsed.toString().replace(/\/$/, ""),
    ...(voice === undefined ? {} : { voice }),
    // Twenty seconds rather than transcription's minute: synthesising a
    // sentence is a fraction of the work of decoding audio, and this budget is
    // spent while someone is waiting to hear the answer they already read.
    timeoutMs:
      optionalNumber(speech, "speech", "timeoutMs", {
        integer: true,
        min: 1_000,
        max: 120_000,
      }) ?? 20_000,
    // What one answer may read aloud. Past it the page says the rest is in the
    // chat, because a long answer heard is a long answer nobody finishes.
    maxChars:
      optionalNumber(speech, "speech", "maxChars", {
        integer: true,
        min: 100,
        max: 8_000,
      }) ?? 1_500,
    autoplay:
      optionalLiteral(speech, "speech", "autoplay", SPEECH_AUTOPLAY) ?? "voice",
  };
}
