/**
 * The size a picked image is sent at.
 *
 * Two ceilings, and the smaller one wins. The pixel budget is the one that
 * matters for a photo: Qwen-VL resizes anything above 1280 patches of 28×28
 * (≈1.0 MP) on the server, and llama.cpp's vision encoders see less than that,
 * so pixels beyond the budget are bytes on the uplink the model never looks
 * at. It is not a detail: a phone photo once went out at
 * 1208×1600 (1.4 MB of base64) on a home line losing packets, and the upload
 * alone outlasted the patience of the person waiting. The edge ceiling still
 * catches an extreme aspect ratio — a long receipt — that fits the budget.
 */

/** Longest edge an image is sent at. */
export const MAX_IMAGE_EDGE = 1600;
/** Pixel budget: Qwen-VL's default `max_pixels`, 1280 patches of 28×28. */
export const MAX_IMAGE_PIXELS = 1280 * 28 * 28;

export interface ImageSize {
  width: number;
  height: number;
}

/**
 * Scale `width`×`height` down (never up) to fit both ceilings.
 *
 * `shrink` is the factor a retry applies after an encoding came out too large:
 * 1 on the first attempt, smaller on each one after.
 */
export function fitImage(width: number, height: number, shrink = 1): ImageSize {
  const byEdge = MAX_IMAGE_EDGE / Math.max(width, height);
  const byPixels = Math.sqrt(MAX_IMAGE_PIXELS / (width * height));
  const scale = Math.min(1, byEdge, byPixels) * shrink;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}
