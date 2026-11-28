import type { ChatMessage } from "@localharness/protocol";
import { describe, expect, it } from "vitest";
import { withoutImageInputs } from "../src/chat/imageCapabilities.js";

describe("withoutImageInputs", () => {
  it("preserves text and replaces attached images with an explicit marker", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: "system" },
      {
        role: "user",
        content: [
          { type: "text", text: "inspect this" },
          {
            type: "image_url",
            image_url: { url: "data:image/png;base64,AAAA" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "image_url",
            image_url: { url: "data:image/png;base64,BBBB" },
          },
        ],
      },
    ];

    expect(withoutImageInputs(messages)).toEqual([
      { role: "system", content: "system" },
      {
        role: "user",
        content:
          "inspect this\n\n[Attached image omitted: the current server is text-only.]",
      },
      {
        role: "user",
        content: "[Attached image omitted: the current server is text-only.]",
      },
    ]);
    expect(Array.isArray(messages[1]?.content)).toBe(true);
  });
});
