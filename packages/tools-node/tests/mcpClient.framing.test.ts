import { describe, expect, it } from "vitest";
import { NdjsonDecoder } from "../src/mcp/client/framing.js";
import { McpError } from "../src/mcp/client/types.js";

describe("NdjsonDecoder", () => {
  it("parses multiple messages arriving in one chunk", () => {
    const decoder = new NdjsonDecoder();
    const messages = decoder.push(Buffer.from('{"a":1}\n{"b":2}\n', "utf8"));
    expect(messages).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it("reassembles a message fragmented across chunks, even mid-codepoint", () => {
    const decoder = new NdjsonDecoder();
    // "è" is 0xC3 0xA8 in UTF-8; split between the two bytes.
    const whole = Buffer.from('{"text":"perché"}\n', "utf8");
    const splitAt = whole.indexOf(0xc3) + 1;
    expect(decoder.push(whole.subarray(0, splitAt))).toEqual([]);
    const messages = decoder.push(whole.subarray(splitAt));
    expect(messages).toEqual([{ text: "perché" }]);
  });

  it("tolerates CRLF line endings and blank lines", () => {
    const decoder = new NdjsonDecoder();
    const messages = decoder.push(Buffer.from('{"a":1}\r\n\r\n{"b":2}\n', "utf8"));
    expect(messages).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it("throws a typed protocol error on a non-JSON line", () => {
    const decoder = new NdjsonDecoder();
    try {
      decoder.push(Buffer.from("not json\n", "utf8"));
      expect.unreachable("push must throw");
    } catch (error) {
      expect(error).toBeInstanceOf(McpError);
      expect((error as McpError).code).toBe("MCP_PROTOCOL_ERROR");
    }
  });

  it("throws when an unterminated line exceeds the byte cap", () => {
    const decoder = new NdjsonDecoder(64);
    expect(decoder.push(Buffer.from("x".repeat(64), "utf8"))).toEqual([]);
    try {
      decoder.push(Buffer.from("x", "utf8"));
      expect.unreachable("push must throw");
    } catch (error) {
      expect((error as McpError).code).toBe("MCP_PROTOCOL_ERROR");
      expect((error as McpError).message).toContain("line cap");
    }
  });
});
