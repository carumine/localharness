/**
 * Content-Length framing for the LSP base protocol: a header block
 * terminated by \r\n\r\n, then exactly Content-Length bytes of UTF-8 JSON.
 * Unknown headers (Content-Type) are tolerated; a missing or unparseable
 * Content-Length, malformed JSON, or an oversized message is fatal — once
 * byte counting is lost there is no safe resynchronization point.
 */

import { LspStdioError } from "./types.js";

/** Language servers legitimately send multi-megabyte payloads (tsserver). */
export const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
/** A header block beyond this size is not an LSP peer. */
const MAX_HEADER_BYTES = 4 * 1024;
const HEADER_TERMINATOR = Buffer.from("\r\n\r\n", "ascii");

export class LspFrameDecoder {
  private pending: Buffer = Buffer.alloc(0);
  /** Body length parsed from the current header block, when inside a body. */
  private expectedBody: number | undefined;

  constructor(private readonly maxMessageBytes: number = MAX_MESSAGE_BYTES) {}

  /** Consume one stdout chunk; return every complete message it finishes. */
  push(chunk: Buffer): unknown[] {
    this.pending =
      this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk]);
    const messages: unknown[] = [];
    for (;;) {
      if (this.expectedBody === undefined) {
        const terminator = this.pending.indexOf(HEADER_TERMINATOR);
        if (terminator === -1) {
          if (this.pending.length > MAX_HEADER_BYTES) {
            throw new LspStdioError(
              "LSP_PROTOCOL_ERROR",
              "header block exceeded 4 KiB without a terminator",
            );
          }
          break;
        }
        if (terminator > MAX_HEADER_BYTES) {
          // The cap must hold even when the terminator arrives in the same
          // chunk as the oversized header block.
          throw new LspStdioError(
            "LSP_PROTOCOL_ERROR",
            "header block exceeded 4 KiB",
          );
        }
        const header = this.pending
          .subarray(0, terminator)
          .toString("ascii");
        this.pending = this.pending.subarray(
          terminator + HEADER_TERMINATOR.length,
        );
        const match = /content-length:\s*(\d+)/i.exec(header);
        if (!match) {
          throw new LspStdioError(
            "LSP_PROTOCOL_ERROR",
            `header block lacks Content-Length: ${header.slice(0, 200)}`,
          );
        }
        const length = Number(match[1]);
        if (!Number.isInteger(length) || length < 0 || length > this.maxMessageBytes) {
          throw new LspStdioError(
            "LSP_PROTOCOL_ERROR",
            `Content-Length ${match[1]} is outside 0..${this.maxMessageBytes}`,
          );
        }
        this.expectedBody = length;
      }
      if (this.pending.length < this.expectedBody) break;
      const body = this.pending.subarray(0, this.expectedBody);
      this.pending = this.pending.subarray(this.expectedBody);
      this.expectedBody = undefined;
      const text = body.toString("utf8");
      try {
        messages.push(JSON.parse(text));
      } catch (error) {
        throw new LspStdioError(
          "LSP_PROTOCOL_ERROR",
          `message body is not valid JSON (${text.length} chars): ${String(error)}`,
        );
      }
    }
    return messages;
  }
}

/** Encode one JSON-RPC message with the LSP base-protocol header. */
export function encodeFrame(message: Record<string, unknown>): Buffer {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  return Buffer.concat([
    Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"),
    body,
  ]);
}
