/**
 * Claude as a LocalHarness generation provider.
 *
 * The orchestrator speaks one shape — `ChatMessage[]` + `ToolDefinition[]` in,
 * one assistant `ChatMessage` out (`GenerateFn`) — and `provider-llamacpp`
 * fills it from an OpenAI-compatible endpoint. This package fills the same
 * shape from the Anthropic Messages API through the official SDK, so a Claude
 * model can be a profile like any other: a consultant, a worker a delegation
 * runs on, or (once the hosts route on `model.provider`) the chat model.
 *
 * What is translated:
 * - the system message becomes `system` with a cache breakpoint, and the last
 *   tool carries one too: the stable prefix is cached, the conversation after
 *   it is what varies;
 * - assistant tool calls become `tool_use` blocks, tool results become
 *   `tool_result` blocks grouped into one user message (parallel results split
 *   across messages teach the model to stop calling tools in parallel);
 * - the assistant message handed back carries the raw Anthropic content in a
 *   marked `reasoning_content`, so the next request can replay thinking blocks
 *   unchanged, as preserved thinking requires; the text is never shown to a
 *   human by the workers this provider serves today.
 *
 * Thinking is left to the model (adaptive, the default on current models) and
 * depth is set with `output_config.effort`. Sampling fields of the OpenAI shape
 * have no equivalent and are not sent.
 */

import Anthropic from "@anthropic-ai/sdk";
import type { GenerateFn, GenerateResult } from "@localharness/core";
import type { ChatMessage, ToolCall, ToolDefinition } from "@localharness/protocol";

export const DEFAULT_ANTHROPIC_MODEL = "claude-opus-5-5";
export type AnthropicEffort = "low" | "medium" | "high" | "xhigh" | "max";

/** Marker before the raw content blocks stashed in `reasoning_content`. */
export const CONTENT_STASH_MARKER = "⁣anthropic-content:";

/** The one SDK surface this provider uses; a test replaces it with a fake. */
export interface AnthropicMessagesClient {
  messages: {
    stream(
      params: Anthropic.MessageCreateParamsStreaming,
      options?: { signal?: AbortSignal; timeout?: number },
    ): { finalMessage(): Promise<Anthropic.Message> };
  };
}

export interface AnthropicGenerateOptions {
  /** Model id; default claude-opus-5-5. */
  model?: string;
  /** API key; absent, the SDK resolves ANTHROPIC_API_KEY or an `ant auth login` profile. */
  apiKey?: string;
  /** Alternative base URL (a gateway); absent, the Anthropic API. */
  baseUrl?: string;
  /** Output cap per generation; default 16000. */
  maxTokens?: number;
  /** Thinking depth; absent, the model's default. */
  effort?: AnthropicEffort;
  /** Per-request timeout, milliseconds; default 10 minutes. */
  requestTimeoutMs?: number;
  /** Injected in tests: no network. */
  client?: AnthropicMessagesClient;
}

export function createAnthropicGenerate(options: AnthropicGenerateOptions = {}): GenerateFn {
  const model = options.model ?? DEFAULT_ANTHROPIC_MODEL;
  const maxTokens = options.maxTokens ?? 16_000;
  const timeout = options.requestTimeoutMs ?? 600_000;
  const client: AnthropicMessagesClient =
    options.client ??
    new Anthropic({
      ...(options.apiKey ? { apiKey: options.apiKey } : {}),
      ...(options.baseUrl ? { baseURL: options.baseUrl } : {}),
      timeout,
      maxRetries: 2,
    });

  return async (messages, tools, signal): Promise<GenerateResult> => {
    const { system, turns } = toAnthropicMessages(messages);
    const params: Anthropic.MessageCreateParamsStreaming = {
      model,
      max_tokens: maxTokens,
      stream: true,
      messages: turns,
      ...(system ? { system } : {}),
      ...(tools.length > 0 ? { tools: toAnthropicTools(tools) } : {}),
      ...(options.effort ? { output_config: { effort: options.effort } } : {}),
    };
    const started = Date.now();
    const response = await client.messages
      .stream(params, { ...(signal ? { signal } : {}), timeout })
      .finalMessage();
    return fromAnthropicMessage(response, Date.now() - started);
  };
}

/** The OpenAI-shaped history as Anthropic `system` + `messages`. Exported for tests. */
export function toAnthropicMessages(messages: readonly ChatMessage[]): {
  system?: Anthropic.TextBlockParam[];
  turns: Anthropic.MessageParam[];
} {
  const systemText = messages
    .filter((m) => m.role === "system")
    .map((m) => textOf(m.content))
    .filter((t) => t !== "")
    .join("\n\n");
  const system: Anthropic.TextBlockParam[] | undefined =
    systemText === ""
      ? undefined
      : [{ type: "text", text: systemText, cache_control: { type: "ephemeral" } }];

  const turns: Anthropic.MessageParam[] = [];
  let pendingResults: Anthropic.ToolResultBlockParam[] = [];
  const flushResults = (): void => {
    if (pendingResults.length === 0) return;
    turns.push({ role: "user", content: pendingResults });
    pendingResults = [];
  };

  for (const message of messages) {
    if (message.role === "system") continue;
    if (message.role === "tool") {
      pendingResults.push({
        type: "tool_result",
        tool_use_id: message.tool_call_id ?? "",
        content: textOf(message.content),
      });
      continue;
    }
    flushResults();
    if (message.role === "user") {
      turns.push({ role: "user", content: userContent(message) });
      continue;
    }
    // assistant
    const stashed = unstash(message.reasoning_content);
    if (stashed) {
      turns.push({ role: "assistant", content: stashed });
      continue;
    }
    const blocks: Anthropic.ContentBlockParam[] = [];
    const text = textOf(message.content);
    if (text !== "") blocks.push({ type: "text", text });
    for (const call of message.tool_calls ?? []) {
      blocks.push({
        type: "tool_use",
        id: call.id,
        name: call.function.name,
        input: parseArguments(call.function.arguments),
      });
    }
    if (blocks.length === 0) blocks.push({ type: "text", text: "(empty)" });
    turns.push({ role: "assistant", content: blocks });
  }
  flushResults();
  // The API wants the first turn from the user.
  if (turns.length === 0 || turns[0]!.role !== "user") {
    turns.unshift({ role: "user", content: "(conversation start)" });
  }
  return { ...(system ? { system } : {}), turns };
}

export function toAnthropicTools(tools: readonly ToolDefinition[]): Anthropic.Tool[] {
  return tools.map((tool, index) => {
    const parameters = tool.function.parameters as Anthropic.Tool.InputSchema;
    const out: Anthropic.Tool = {
      name: tool.function.name,
      description: tool.function.description,
      input_schema: { ...parameters, type: "object" },
    };
    // One breakpoint after the last tool: tools and system are the stable prefix.
    if (index === tools.length - 1) out.cache_control = { type: "ephemeral" };
    return out;
  });
}

/** The Anthropic response as the orchestrator's assistant message. Exported for tests. */
export function fromAnthropicMessage(response: Anthropic.Message, elapsedMs: number): GenerateResult {
  const texts: string[] = [];
  const thoughts: string[] = [];
  const toolCalls: ToolCall[] = [];
  for (const block of response.content) {
    if (block.type === "text") texts.push(block.text);
    else if (block.type === "thinking") thoughts.push(block.thinking);
    else if (block.type === "tool_use") {
      toolCalls.push({
        id: block.id,
        type: "function",
        function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
      });
    }
  }
  const stopReason = response.stop_reason;
  let content = texts.join("");
  if (stopReason === "refusal") {
    const details = (response as { stop_details?: { category?: string | null; explanation?: string } }).stop_details;
    content =
      `${content}${content ? "\n" : ""}[The model declined this request` +
      (details?.category ? ` (${details.category})` : "") +
      (details?.explanation ? `: ${details.explanation}` : "") +
      "]";
  }
  const message: ChatMessage = {
    role: "assistant",
    content,
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
    // Raw blocks for an unchanged replay: thinking blocks are bound to the
    // conversation that produced them.
    reasoning_content: CONTENT_STASH_MARKER + JSON.stringify(response.content),
  };
  const usage = response.usage;
  const cached = usage.cache_read_input_tokens ?? 0;
  const created = usage.cache_creation_input_tokens ?? 0;
  const prompt = usage.input_tokens + cached + created;
  return {
    message,
    // The readable thinking for a transcript record; reasoning_content holds
    // the raw blocks for replay, signatures included, and is no record.
    reasoning: thoughts.filter((thought) => thought !== "").join("\n\n"),
    finishReason: finishReasonOf(stopReason, toolCalls.length > 0),
    metrics: {
      promptTokens: prompt,
      completionTokens: usage.output_tokens,
      totalTokens: prompt + usage.output_tokens,
      cachedPromptTokens: cached,
      elapsedMs,
      ...(elapsedMs > 0 ? { tokensPerSecond: (usage.output_tokens * 1000) / elapsedMs } : {}),
    },
  };
}

function finishReasonOf(stop: Anthropic.Message["stop_reason"], hasTools: boolean): string {
  if (hasTools || stop === "tool_use") return "tool_calls";
  switch (stop) {
    case "max_tokens":
      return "length";
    case "refusal":
      return "refusal";
    default:
      return "stop";
  }
}

function textOf(content: ChatMessage["content"]): string {
  if (typeof content === "string") return content;
  return content
    .map((part) => (part.type === "text" ? part.text : ""))
    .filter((t) => t !== "")
    .join("\n");
}

function userContent(message: ChatMessage): string | Anthropic.ContentBlockParam[] {
  if (typeof message.content === "string") return message.content === "" ? "(empty)" : message.content;
  const blocks: Anthropic.ContentBlockParam[] = [];
  for (const part of message.content) {
    if (part.type === "text") {
      if (part.text !== "") blocks.push({ type: "text", text: part.text });
      continue;
    }
    const image = imageBlock(part.image_url.url);
    if (image) blocks.push(image);
  }
  return blocks.length === 0 ? "(empty)" : blocks;
}

const DATA_URL = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=]+)$/u;

function imageBlock(url: string): Anthropic.ImageBlockParam | undefined {
  const match = DATA_URL.exec(url);
  if (match) {
    return {
      type: "image",
      source: {
        type: "base64",
        media_type: match[1] as "image/png" | "image/jpeg" | "image/gif" | "image/webp",
        data: match[2]!,
      },
    };
  }
  if (/^https?:\/\//u.test(url)) return { type: "image", source: { type: "url", url } };
  return undefined;
}

function parseArguments(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function unstash(reasoning: string | undefined): Anthropic.ContentBlockParam[] | undefined {
  if (!reasoning || !reasoning.startsWith(CONTENT_STASH_MARKER)) return undefined;
  try {
    const parsed: unknown = JSON.parse(reasoning.slice(CONTENT_STASH_MARKER.length));
    return Array.isArray(parsed) && parsed.length > 0
      ? (parsed as Anthropic.ContentBlockParam[])
      : undefined;
  } catch {
    return undefined;
  }
}

// The private consultation's transport: the approved bytes, one request.
export {
  createConsultTransport,
  type ConsultSendRequest,
  type ConsultSendResult,
  type ConsultTransport,
  type ConsultTransportOptions,
} from "./consult.js";
