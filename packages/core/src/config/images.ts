/**
 * Validation of the `images:` section — the profile's image service, and
 * therefore the switch that decides whether a surface can make or edit a
 * picture at all.
 *
 * It follows `transcription:` and `speech:` and inherits both of their rules.
 * Absence must mean "no image mode", never "a service the user never wrote":
 * there is no built-in endpoint here, because a host that guessed one would be
 * sending someone's photographs to a service it chose. And `images: {}` is a
 * user saying "I want this" without saying where, so it fails loudly instead of
 * quietly disabling the feature they just asked for.
 *
 * This is not `model.supportsImages`. That one says the chat model can LOOK at
 * a picture; this one names a second service that PRODUCES one, and a profile
 * may have either, both or neither.
 */

import { ConfigError, optionalNumber, optionalString } from "./primitives.js";
import type { ImagesConfig } from "./types.js";

export const IMAGES_KEYS = ["apiBase", "timeoutMs"] as const;

/**
 * Build the section, or `undefined` when the profile does not declare one.
 *
 * `present` rather than an emptiness test, for the reason `buildTranscription`
 * gives: an empty section is a request, not a deactivation.
 */
export function buildImages(
  images: Record<string, unknown>,
  present: boolean,
): ImagesConfig | undefined {
  if (!present) return undefined;

  const apiBase = optionalString(images, "images", "apiBase");
  if (apiBase === undefined) {
    throw new ConfigError(
      `"images.apiBase" is required: the host will not pick an image service for you`,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(apiBase);
  } catch {
    throw new ConfigError(`"images.apiBase" is not a valid URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConfigError(`"images.apiBase" must be http or https`);
  }

  return {
    // Stored without its trailing slash so callers can append a path without
    // producing "//v1", which the servers this talks to answer with a 404.
    apiBase: parsed.toString().replace(/\/$/, ""),
    // Three minutes, where speech has twenty seconds: a diffusion model on a
    // laptop GPU takes tens of seconds for one picture when it is warm, and the
    // first request after a start also pays for loading the weights. The floor
    // is higher than the other services' for the same reason — a budget of one
    // second here could only ever produce a timeout.
    timeoutMs:
      optionalNumber(images, "images", "timeoutMs", {
        integer: true,
        min: 5_000,
        max: 900_000,
      }) ?? 180_000,
  };
}
