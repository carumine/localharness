/**
 * Newline-delimited JSON framing for the MCP stdio transport. The spec
 * requires one JSON-RPC message per line with no embedded newlines; this
 * decoder tolerates CRLF and blank lines but treats an unparseable line or
 * an unbounded one as fatal: once framing is lost there is no safe way to
 * resynchronize, so the connection must fail loudly instead of silently
 * misattributing later responses.
 */

import { McpError } from "./types.js";

/** Same per-line cap as the SSE reader: one message must stay in memory bounds. */
export const MAX_LINE_BYTES = 4 * 1024 * 1024;

export class NdjsonDecoder {
  private pending: Buffer = Buffer.alloc(0);

  constructor(private readonly maxLineBytes: number = MAX_LINE_BYTES) {}

  /**
   * Consume one stdout chunk and return every complete message it finishes.
   * Throws McpError("MCP_PROTOCOL_ERROR") on malformed JSON or when the
   * unterminated tail exceeds the byte cap; callers must treat that as a
   * dead connection.
   */
  push(chunk: Buffer): unknown[] {
    this.pending =
      this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk]);
    const messages: unknown[] = [];
    for (;;) {
      const newline = this.pending.indexOf(0x0a);
      if (newline === -1) break;
      const line = this.pending.subarray(0, newline);
      this.pending = this.pending.subarray(newline + 1);
      const text = line.toString("utf8").replace(/\r$/, "").trim();
      if (text === "") continue;
      try {
        messages.push(JSON.parse(text));
      } catch (error) {
        throw new McpError(
          "MCP_PROTOCOL_ERROR",
          `server wrote a non-JSON line to stdout (${text.length} chars): ${String(error)}`,
        );
      }
    }
    if (this.pending.length > this.maxLineBytes) {
      throw new McpError(
        "MCP_PROTOCOL_ERROR",
        `server exceeded the ${this.maxLineBytes}-byte line cap without a newline`,
      );
    }
    return messages;
  }
}
