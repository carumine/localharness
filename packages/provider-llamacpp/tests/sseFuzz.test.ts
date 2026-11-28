/**
 * SSE framing, against a network that splits wherever it likes.
 *
 * A stream is bytes, not lines: a chunk boundary can fall inside a JSON value,
 * between the `data:` and its payload, between `\r` and `\n`, or inside a
 * multi-byte character. The reader has to produce the same events whatever the
 * split, because the alternative is a delta lost or a chat that breaks only on
 * a slow connection — the least reproducible bug there is.
 *
 * So the assertion is an equivalence, not a shape: however the same body is
 * cut, the parse must equal the parse of the whole body at once.
 */

import { describe, expect, it } from "vitest";
import { readSseJson } from "../src/sse.js";

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A body with the shapes a real llama-server emits, accents included. */
const BODY = [
  'data: {"choices":[{"delta":{"content":"città "}}]}',
  "",
  ": a comment line servers send as a keep-alive",
  'data: {"choices":[{"delta":{"content":"perché è "}}]}',
  "",
  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"path\\":"}}]}}]}',
  "",
  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"a.ts\\"}"}}]}}]}',
  "",
  'data: {"choices":[{"finish_reason":"stop"}],"usage":{"total_tokens":42}}',
  "",
  "data: [DONE]",
  "",
].join("\n");

function streamOfBytes(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index]!);
        index += 1;
      } else {
        controller.close();
      }
    },
  });
}

async function parse(chunks: Uint8Array[]): Promise<unknown[]> {
  const out: unknown[] = [];
  for await (const value of readSseJson(streamOfBytes(chunks))) out.push(value);
  return out;
}

describe("SSE reader under arbitrary chunking", () => {
  it("parses the same events however the bytes are split", async () => {
    const bytes = new TextEncoder().encode(BODY);
    const whole = await parse([bytes]);
    expect(whole.length).toBeGreaterThan(0);

    const random = mulberry32(20260815);
    for (let round = 0; round < 200; round += 1) {
      const cuts = new Set<number>();
      const pieces = 1 + Math.floor(random() * 12);
      for (let cut = 0; cut < pieces; cut += 1) {
        cuts.add(1 + Math.floor(random() * (bytes.length - 1)));
      }
      const offsets = [0, ...[...cuts].sort((a, b) => a - b), bytes.length];
      const chunks: Uint8Array[] = [];
      for (let index = 0; index < offsets.length - 1; index += 1) {
        // Byte slices, deliberately: cutting a multi-byte character in half is
        // exactly the case a string-based test would never produce.
        chunks.push(bytes.subarray(offsets[index]!, offsets[index + 1]!));
      }
      expect(await parse(chunks), `round ${round}`).toEqual(whole);
    }
  }, 60_000);

  it("ignores a truncated tail instead of yielding half a value", async () => {
    const bytes = new TextEncoder().encode(
      'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"choices":[{"del',
    );
    const events = await parse([bytes]);
    // The complete event survives; the severed one is not guessed at. A reader
    // that emitted a partial object would hand the host a delta the server
    // never finished sending.
    expect(events).toHaveLength(1);
  });
});
