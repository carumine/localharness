import { describe, expect, it } from "vitest";
import { encodeFrame, LspFrameDecoder } from "../src/lsp/stdio/framing.js";
import type { LspStdioError } from "../src/lsp/stdio/types.js";

describe("LspFrameDecoder", () => {
  it("round-trips encoded frames, including multi-byte UTF-8", () => {
    const decoder = new LspFrameDecoder();
    const first = { jsonrpc: "2.0", id: 1, method: "a", params: { text: "perché" } };
    const second = { jsonrpc: "2.0", id: 2, method: "b" };
    const messages = decoder.push(
      Buffer.concat([encodeFrame(first), encodeFrame(second)]),
    );
    expect(messages).toEqual([first, second]);
  });

  it("reassembles a frame fragmented across header and body boundaries", () => {
    const decoder = new LspFrameDecoder();
    const frame = encodeFrame({ id: 1, result: { value: "è" } });
    const cuts = [3, frame.indexOf("\r\n\r\n") + 2, frame.length - 2];
    let previous = 0;
    const collected: unknown[] = [];
    for (const cut of cuts) {
      collected.push(...decoder.push(frame.subarray(previous, cut)));
      previous = cut;
    }
    expect(collected).toEqual([]);
    collected.push(...decoder.push(frame.subarray(previous)));
    expect(collected).toEqual([{ id: 1, result: { value: "è" } }]);
  });

  it("tolerates extra headers such as Content-Type", () => {
    const decoder = new LspFrameDecoder();
    const body = Buffer.from('{"id":1}', "utf8");
    const raw = Buffer.concat([
      Buffer.from(
        `Content-Type: application/vscode-jsonrpc\r\nContent-Length: ${body.length}\r\n\r\n`,
        "ascii",
      ),
      body,
    ]);
    expect(decoder.push(raw)).toEqual([{ id: 1 }]);
  });

  it("fails typed on a header block without Content-Length", () => {
    const decoder = new LspFrameDecoder();
    try {
      decoder.push(Buffer.from("Nonsense: yes\r\n\r\n{}", "ascii"));
      expect.unreachable("push must throw");
    } catch (error) {
      expect((error as LspStdioError).code).toBe("LSP_PROTOCOL_ERROR");
    }
  });

  it("fails typed on an oversized declared body", () => {
    const decoder = new LspFrameDecoder(1024);
    try {
      decoder.push(Buffer.from("Content-Length: 2048\r\n\r\n", "ascii"));
      expect.unreachable("push must throw");
    } catch (error) {
      expect((error as LspStdioError).code).toBe("LSP_PROTOCOL_ERROR");
    }
  });

  it("fails typed on an oversized header block even with its terminator present", () => {
    const decoder = new LspFrameDecoder();
    const padding = `X-Padding: ${"x".repeat(5000)}\r\n`;
    try {
      decoder.push(
        Buffer.from(`${padding}Content-Length: 2\r\n\r\n{}`, "ascii"),
      );
      expect.unreachable("push must throw");
    } catch (error) {
      expect((error as LspStdioError).code).toBe("LSP_PROTOCOL_ERROR");
    }
  });

  it("fails typed on a body that is not JSON", () => {
    const decoder = new LspFrameDecoder();
    try {
      decoder.push(Buffer.from("Content-Length: 8\r\n\r\nnot-json", "ascii"));
      expect.unreachable("push must throw");
    } catch (error) {
      expect((error as LspStdioError).code).toBe("LSP_PROTOCOL_ERROR");
    }
  });
});
