/**
 * Minimal Server-Sent-Events reader for OpenAI-compatible streams.
 * Yields the JSON payload of each `data:` line; stops at `[DONE]`.
 */

/**
 * A single SSE line larger than this is not a chat delta from a working
 * server; refusing it bounds the memory one misbehaving stream can take.
 */
const MAX_PENDING_LINE_CHARS = 4 * 1024 * 1024;

/**
 * Incrementally decode an SSE body without assuming network chunks align with
 * lines or JSON values. Incomplete data remains buffered until a newline is
 * observed, non-data fields are ignored, and the reader lock is released even
 * when the consumer stops early or JSON parsing throws.
 */
export async function* readSseJson(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      // SSE events are separated by a blank line; process complete lines only.
      // The for-update recomputes the index so every `continue` stays safe.
      for (
        let newlineIndex = buffer.indexOf("\n");
        newlineIndex >= 0;
        newlineIndex = buffer.indexOf("\n")
      ) {
        const line = buffer.slice(0, newlineIndex).replace(/\r$/, "");
        buffer = buffer.slice(newlineIndex + 1);

        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (payload === "" || payload === "[DONE]") {
          if (payload === "[DONE]") return;
          continue;
        }
        yield JSON.parse(payload);
      }

      // Whatever remains has no newline; an ever-growing fragment is a
      // misbehaving stream, not a chat delta worth buffering forever.
      if (buffer.length > MAX_PENDING_LINE_CHARS) {
        throw new Error(
          `SSE stream sent a line longer than ${MAX_PENDING_LINE_CHARS} chars without a newline`,
        );
      }
    }
  } finally {
    // Release the lock even if the consumer abandons the generator early.
    reader.releaseLock();
  }
}
