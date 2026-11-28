/** Deterministic UTF-8 length shared by request and transcript accounting. */
const encoder = new TextEncoder();

export function utf8Bytes(value: string): number {
  return encoder.encode(value).byteLength;
}
