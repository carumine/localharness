/**
 * The audio a recording becomes before it is uploaded: 16-bit mono WAV, and
 * the base64 that carries it in a JSON body. Pure functions, so the format the
 * transcription service receives is pinned by tests rather than by a browser.
 */

/** What whisper models are trained on. Anything else is resampled to it. */
export const TARGET_SAMPLE_RATE = 16_000;

/** A canonical 44-byte header and 16-bit little-endian samples: nothing else. */
export function encodeWav(samples: Float32Array, sampleRate: number): Uint8Array {
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const ascii = (offset: number, value: string): void => {
    for (let index = 0; index < value.length; index += 1) {
      view.setUint8(offset + index, value.charCodeAt(index));
    }
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  ascii(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, samples.length * 2, true);
  for (let index = 0; index < samples.length; index += 1) {
    // Clamped before scaling: a sample outside [-1, 1] wraps into the opposite
    // sign and is heard as a click.
    const sample = Math.max(-1, Math.min(1, samples[index]!));
    view.setInt16(44 + index * 2, Math.round(sample * 32767), true);
  }
  return bytes;
}

/** Base64 in chunks: one spread of a megabyte-sized array overflows the stack. */
export function base64FromBytes(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 8192) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 8192));
  }
  return btoa(binary);
}
