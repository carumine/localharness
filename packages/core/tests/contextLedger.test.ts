import { describe, expect, it } from "vitest";
import type { ChatMessage, ToolDefinition } from "@localharness/protocol";
import {
  accountGenerationContext,
} from "../src/turn/contextLedger.js";
import { utf8Bytes } from "../src/bytes.js";
import { Transcript, transcriptJsonlBytes } from "../src/transcript.js";

const tools: ToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read one file",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
      },
    },
  },
];

describe("Context Ledger", () => {
  it("measures the exact UTF-8 request and attributes observations by tool", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: "regole è" },
      { role: "user", content: "inspect" },
      {
        role: "assistant",
        content: "checking ✓",
        reasoning_content: "private chain è",
        tool_calls: [
          {
            id: "call-1",
            type: "function",
            function: {
              name: "read_file",
              arguments: '{"path":"secret-file.ts"}',
            },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "call-1",
        content: "secret observation ✓",
      },
      {
        role: "user",
        content: "<host-policy-reminder>finish</host-policy-reminder>",
      },
    ];
    const event = accountGenerationContext({
      messages,
      tools,
      historyMessageCount: 4,
      generation: 7,
      turnGeneration: 2,
      transcriptBytesBefore: 321,
      systemPromptSources: {
        baseSystemPrompt: 6,
        projectInstructions: 2,
        workspaceContext: 1,
      },
    });

    expect(event.messagesBytes).toBe(utf8Bytes(JSON.stringify(messages)));
    expect(event.toolSchemaBytes).toBe(utf8Bytes(JSON.stringify(tools)));
    expect(event.toolSchemaBytesByTool).toEqual({
      read_file: utf8Bytes(JSON.stringify(tools[0])),
    });
    expect(event.requestContextBytes).toBe(
      utf8Bytes(JSON.stringify({ messages, tools })),
    );
    expect(event.systemPromptBytes).toBe(utf8Bytes("regole è"));
    expect(event.assistantTextBytes).toBe(utf8Bytes("checking ✓"));
    expect(event.assistantReasoningBytes).toBe(utf8Bytes("private chain è"));
    expect(event.assistantToolCallBytes).toBe(
      utf8Bytes(JSON.stringify(messages[2]?.tool_calls)),
    );
    expect(event.toolArgumentBytes).toBe(
      utf8Bytes('{"path":"secret-file.ts"}'),
    );
    expect(event.toolArgumentBytesByTool).toEqual({
      read_file: utf8Bytes('{"path":"secret-file.ts"}'),
    });
    expect(event.toolObservationBytes).toBe(utf8Bytes("secret observation ✓"));
    expect(event.toolObservationBytesByTool).toEqual({
      read_file: utf8Bytes("secret observation ✓"),
    });
    expect(event.transientHostMessageBytes).toBe(
      utf8Bytes("<host-policy-reminder>finish</host-policy-reminder>"),
    );
    expect(event.transcriptBytesBefore).toBe(321);
    expect(event.providerHistoryMessageCount).toBe(4);

    // The ledger contains measurements and stable tool names, never payloads.
    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain("secret-file.ts");
    expect(serialized).not.toContain("private chain");
    expect(serialized).not.toContain("secret observation");
    expect(serialized).not.toContain("host-policy-reminder");
  });

  it("counts inline image bytes without retaining the attachment", () => {
    const image = "data:image/png;base64,PRIVATE";
    const messages: ChatMessage[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "look" },
          { type: "image_url", image_url: { url: image } },
        ],
      },
    ];
    const event = accountGenerationContext({
      messages,
      tools: [],
      historyMessageCount: 1,
      generation: 1,
      turnGeneration: 1,
      transcriptBytesBefore: 0,
    });

    expect(event.imagePayloadBytes).toBe(utf8Bytes(image));
    expect(event.contentBytesByRole.user).toBe(
      utf8Bytes("look") + utf8Bytes(image),
    );
    expect(JSON.stringify(event)).not.toContain("PRIVATE");
  });

  it("measures per-tool schema bytes exactly and documents the delimiter gap", () => {
    const schema = (name: string, description: string): ToolDefinition => ({
      type: "function",
      function: {
        name,
        description,
        parameters: { type: "object", properties: {} },
      },
    });
    const many: ToolDefinition[] = [
      schema("read_file", "Read one file"),
      schema("search_text", "Search text è ✓"),
      schema("edit_file", "Apply a patch 日本語"),
    ];
    const event = accountGenerationContext({
      messages: [{ role: "user", content: "go" }],
      tools: many,
      historyMessageCount: 1,
      generation: 1,
      turnGeneration: 1,
      transcriptBytesBefore: 0,
    });

    // Exact UTF-8 bytes per serialized schema, unicode included.
    expect(event.toolSchemaBytesByTool).toEqual({
      edit_file: utf8Bytes(JSON.stringify(many[2])),
      read_file: utf8Bytes(JSON.stringify(many[0])),
      search_text: utf8Bytes(JSON.stringify(many[1])),
    });
    // The total is JSON.stringify(tools) with array delimiters and commas, so
    // it exceeds the per-tool sum by exactly those separator bytes.
    const sum = Object.values(event.toolSchemaBytesByTool).reduce(
      (a, b) => a + b,
      0,
    );
    expect(event.toolSchemaBytes).toBe(utf8Bytes(JSON.stringify(many)));
    expect(event.toolSchemaBytes).toBeGreaterThan(sum);
    // Only names and counts are present — no description text leaks.
    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain("Read one file");
    expect(serialized).not.toContain("日本語");
  });

  it("tracks canonical JSONL bytes including a resumed prefix", () => {
    const prefix = [
      {
        type: "user_message" as const,
        seq: 0,
        timestamp: "2026-08-14T00:00:00.000Z",
        text: "ciao è",
      },
    ];
    const prefixBytes = transcriptJsonlBytes(prefix);
    const transcript = new Transcript(undefined, 1, prefixBytes);
    expect(transcript.byteLength()).toBe(prefixBytes);

    const appended = transcript.append({
      type: "assistant_text",
      text: "ok ✓",
    });
    expect(transcript.byteLength()).toBe(
      prefixBytes + transcriptJsonlBytes([appended]),
    );
  });
});
