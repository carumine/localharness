/**
 * The translation between the orchestrator's OpenAI-shaped history and the
 * Anthropic Messages API, with a fake client: no network.
 */

import type Anthropic from "@anthropic-ai/sdk";
import type { ChatMessage, ToolDefinition } from "@localharness/protocol";
import { describe, expect, it } from "vitest";
import {
  CONTENT_STASH_MARKER,
  createAnthropicGenerate,
  fromAnthropicMessage,
  toAnthropicMessages,
  toAnthropicTools,
  type AnthropicMessagesClient,
} from "../src/index.js";

const TOOLS: ToolDefinition[] = [
  { type: "function", function: { name: "read_file", description: "Read", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
  { type: "function", function: { name: "find_files", description: "Find", parameters: { type: "object", properties: {} } } },
];

function response(content: Anthropic.ContentBlock[], stop: Anthropic.Message["stop_reason"] = "end_turn"): Anthropic.Message {
  return {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-opus-5-5",
    content,
    stop_reason: stop,
    stop_sequence: null,
    usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 50, cache_creation_input_tokens: 10 } as Anthropic.Usage,
  } as Anthropic.Message;
}

describe("toAnthropicMessages", () => {
  it("puts the system message in `system` with a cache breakpoint and groups tool results", () => {
    const history: ChatMessage[] = [
      { role: "system", content: "You are a worker." },
      { role: "user", content: "Read a and b" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "t1", type: "function", function: { name: "read_file", arguments: '{"path":"a"}' } },
          { id: "t2", type: "function", function: { name: "read_file", arguments: '{"path":"b"}' } },
        ],
      },
      { role: "tool", tool_call_id: "t1", content: "A" },
      { role: "tool", tool_call_id: "t2", content: "B" },
    ];
    const { system, turns } = toAnthropicMessages(history);
    expect(system?.[0]).toMatchObject({ type: "text", text: "You are a worker.", cache_control: { type: "ephemeral" } });
    expect(turns).toHaveLength(3);
    expect(turns[1]!.role).toBe("assistant");
    expect((turns[1]!.content as Anthropic.ContentBlockParam[]).map((b) => b.type)).toEqual(["tool_use", "tool_use"]);
    const results = turns[2]!.content as Anthropic.ToolResultBlockParam[];
    expect(turns[2]!.role).toBe("user");
    expect(results.map((r) => r.tool_use_id)).toEqual(["t1", "t2"]);
  });

  it("replays the stashed raw blocks of an assistant turn unchanged", () => {
    const raw = [{ type: "thinking", thinking: "", signature: "sig" }, { type: "text", text: "hi" }];
    const history: ChatMessage[] = [
      { role: "user", content: "q" },
      { role: "assistant", content: "hi", reasoning_content: CONTENT_STASH_MARKER + JSON.stringify(raw) },
      { role: "user", content: "next" },
    ];
    const { turns } = toAnthropicMessages(history);
    expect(turns[1]!.content).toEqual(raw);
  });

  it("maps a base64 data URL to an image block", () => {
    const history: ChatMessage[] = [
      { role: "user", content: [{ type: "text", text: "look" }, { type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } }] },
    ];
    const { turns } = toAnthropicMessages(history);
    const blocks = turns[0]!.content as Anthropic.ContentBlockParam[];
    expect(blocks[1]).toMatchObject({ type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } });
  });
});

describe("toAnthropicTools", () => {
  it("renames parameters to input_schema and caches after the last tool", () => {
    const tools = toAnthropicTools(TOOLS);
    expect(tools[0]).toMatchObject({ name: "read_file", input_schema: { type: "object", required: ["path"] } });
    expect(tools[0]!.cache_control).toBeUndefined();
    expect(tools[1]!.cache_control).toEqual({ type: "ephemeral" });
  });
});

describe("fromAnthropicMessage", () => {
  it("turns tool_use blocks into tool calls and stashes the raw content", () => {
    const result = fromAnthropicMessage(
      response([{ type: "text", text: "Reading." } as Anthropic.TextBlock, { type: "tool_use", id: "tu1", name: "read_file", input: { path: "x" } } as Anthropic.ToolUseBlock], "tool_use"),
      1200,
    );
    expect(result.finishReason).toBe("tool_calls");
    expect(result.message.tool_calls).toEqual([{ id: "tu1", type: "function", function: { name: "read_file", arguments: '{"path":"x"}' } }]);
    expect(result.message.content).toBe("Reading.");
    expect(result.message.reasoning_content?.startsWith(CONTENT_STASH_MARKER)).toBe(true);
    expect(result.metrics).toMatchObject({ promptTokens: 160, completionTokens: 20, cachedPromptTokens: 50 });
  });

  it("says so when the model declined", () => {
    const declined = response([], "refusal");
    (declined as { stop_details?: unknown }).stop_details = { type: "refusal", category: "cyber", explanation: "no" };
    const result = fromAnthropicMessage(declined, 10);
    expect(result.finishReason).toBe("refusal");
    expect(result.message.content).toMatch(/declined .*cyber.*no/u);
  });
});

describe("createAnthropicGenerate", () => {
  it("sends model, system, tools and effort to the client and returns the translated message", async () => {
    const seen: Anthropic.MessageCreateParamsStreaming[] = [];
    const client: AnthropicMessagesClient = {
      messages: {
        stream(params) {
          seen.push(params);
          return { finalMessage: async () => response([{ type: "text", text: "done" } as Anthropic.TextBlock]) };
        },
      },
    };
    const generate = createAnthropicGenerate({ client, model: "claude-opus-5-5", effort: "medium", maxTokens: 2000 });
    const result = await generate([{ role: "system", content: "S" }, { role: "user", content: "U" }], TOOLS);
    expect(result.message.content).toBe("done");
    expect(result.finishReason).toBe("stop");
    expect(seen[0]).toMatchObject({ model: "claude-opus-5-5", max_tokens: 2000, stream: true, output_config: { effort: "medium" } });
    expect(seen[0]!.tools).toHaveLength(2);
    expect(seen[0]!.system).toHaveLength(1);
  });
});
