/**
 * SSE reader bounds: chunk-split lines reassemble correctly, and a stream
 * that never terminates a line cannot grow the pending buffer forever.
 */

import { describe, expect, it } from "vitest";
import { readSseJson } from "../src/sse.js";

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let index = 0;
  return new ReadableStream({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(encoder.encode(chunks[index]!));
        index += 1;
      } else {
        controller.close();
      }
    },
  });
}

describe("readSseJson", () => {
  it("reassembles data lines split across network chunks", async () => {
    const events: unknown[] = [];
    const body = streamOf(['data: {"a"', ": 1}\ndata: [DO", "NE]\n"]);
    for await (const event of readSseJson(body)) events.push(event);
    expect(events).toEqual([{ a: 1 }]);
  });

  it("refuses a line that grows past the pending-buffer cap", async () => {
    const chunk = "x".repeat(1024 * 1024); // no newline, ever
    const body = streamOf([chunk, chunk, chunk, chunk, chunk]);
    const consume = async (): Promise<void> => {
      for await (const _ of readSseJson(body)) {
        // no events expected
      }
    };
    await expect(consume()).rejects.toThrow(/longer than \d+ chars without a newline/);
  });
});
