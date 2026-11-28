/**
 * The streaming chat transport. It reports exactly what the server sent: text
 * and reasoning deltas as they arrive, live telemetry, and one final assembled
 * turn. Tool-call fragments are accumulated by index because a provider may
 * split one call's arguments across many chunks.
 */

import type { ChatMessage, MessageUsage, ToolCall } from "@localharness/protocol";
import { computeMetrics, type ServerTimings } from "./metrics.js";
import { readSseJson } from "./sse.js";
import {
  boundedErrorBody,
  classifyTransportFailure,
  ProviderError,
  STREAM_DISPATCHER,
  type Transport,
} from "./transport.js";
import type { ChatRequest, StreamEvent } from "./types.js";

/** Shape of one OpenAI-compatible streaming chunk (loosely typed on purpose). */
interface StreamChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: Array<{
        index: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: MessageUsage | null;
  /** llama-server extension: performance timings in the final chunk. */
  timings?: ServerTimings | null;
  prompt_progress?: {
    total?: number;
    cache?: number;
    processed?: number;
    time_ms?: number;
  } | null;
}

/**
 * Stream one generation, with connection failures named: a refused
 * connection or a socket that died mid-stream becomes PROVIDER_NETWORK, a
 * stream that went silent past undici's limit PROVIDER_STALLED. Both are what
 * the orchestrator may retry; everything else passes through unchanged.
 */
export async function* streamChat(
  transport: Transport,
  request: ChatRequest,
): AsyncGenerator<StreamEvent> {
  try {
    yield* streamChatUnclassified(transport, request);
  } catch (error) {
    throw classifyTransportFailure(error, request.signal);
  }
}

async function* streamChatUnclassified(
  transport: Transport,
  request: ChatRequest,
): AsyncGenerator<StreamEvent> {
  const templateKwargs: Record<string, boolean | string | number> = {};
  if (request.reasoningEffort === "none") {
    templateKwargs.enable_thinking = false;
  } else if (request.reasoningEffort !== undefined) {
    templateKwargs.reasoning_effort = request.reasoningEffort;
  }
  if (request.preserveThinking !== undefined) {
    templateKwargs.preserve_thinking = request.preserveThinking;
  }
  // The profile's own template variables come last: they name what the
  // template reads, where the two above only guess at a common convention.
  Object.assign(templateKwargs, request.chatTemplateKwargs);
  const startMs = performance.now();
  // Node's fetch takes an undici dispatcher; the DOM RequestInit type does not name it.
  const init: RequestInit & { dispatcher: typeof STREAM_DISPATCHER } = {
    method: "POST",
    headers: transport.jsonHeaders(),
    signal: request.signal ?? null,
    dispatcher: STREAM_DISPATCHER,
    body: JSON.stringify({
      model: transport.model ?? "local",
      messages: request.messages,
      tools: request.tools?.length ? request.tools : undefined,
      temperature: request.temperature,
      max_tokens: request.maxTokens,
      stop: request.stop,
      top_k: request.topK,
      top_p: request.topP,
      repeat_penalty: request.repeatPenalty,
      repeat_last_n: request.repeatLastN,
      dry_multiplier: request.dryMultiplier,
      reasoning_effort: request.reasoningEffort,
      preserve_thinking: request.preserveThinking,
      // Older ik servers only forward template kwargs, not reasoning_effort.
      // "none" is a transport setting, not a valid Qwen template effort.
      chat_template_kwargs:
        Object.keys(templateKwargs).length ? templateKwargs : undefined,
      seed: request.seed,
      stream: true,
      stream_options: { include_usage: true },
      // llama-server extensions. Older builds safely ignore unknown fields;
      // current builds return exact prefill and per-token timing updates.
      timings_per_token: true,
      return_progress: true,
    }),
  };
  const response = await fetch(`${transport.apiBase}/chat/completions`, init);
  if (!response.ok || !response.body) {
    const body = await boundedErrorBody(response, "POST /chat/completions");
    const code = malformedToolCallError(body)
      ? "PROVIDER_MALFORMED_TOOL_CALL"
      : contextExceededError(body)
        ? "PROVIDER_CONTEXT_EXCEEDED"
        : "PROVIDER_ERROR";
    throw new ProviderError(
      `POST /chat/completions failed: ${response.status} ${body}`,
      response.status,
      code,
      code === "PROVIDER_CONTEXT_EXCEEDED" ? contextOverflow(body) : undefined,
    );
  }

  let firstTokenAtMs: number | undefined;
  let text = "";
  let reasoning = "";
  // "unknown", not "stop": a server that never reports finish_reason must
  // not be read as having closed the generation naturally. llama-server
  // always sends one, so this default only guards non-conforming endpoints.
  let finishReason = "unknown";
  let usage: MessageUsage | undefined;
  let timings: ServerTimings | undefined;
  // Tool call fragments arrive as deltas keyed by index; assemble them here.
  const toolCallsByIndex = new Map<
    number,
    { id: string; name: string; args: string }
  >();

  for await (const raw of readSseJson(response.body)) {
    const chunk = raw as StreamChunk;
    if (chunk.usage) usage = chunk.usage;
    if (chunk.prompt_progress) {
      const progress = chunk.prompt_progress;
      if (
        progress.total !== undefined &&
        progress.processed !== undefined &&
        progress.time_ms !== undefined
      ) {
        yield {
          type: "prompt_progress",
          progress: {
            total: progress.total,
            cached: progress.cache ?? 0,
            processed: progress.processed,
            elapsedMs: progress.time_ms,
          },
        };
      }
    }
    if (chunk.timings) {
      timings = chunk.timings;
      yield {
        type: "generation_progress",
        metrics: computeMetrics(undefined, timings, {
          startMs,
          firstTokenAtMs,
          endMs: performance.now(),
        }),
      };
    }

    const choice = chunk.choices?.[0];
    if (!choice) continue;
    if (choice.finish_reason) finishReason = choice.finish_reason;

    const delta = choice.delta;
    if (!delta) continue;

    if (delta.reasoning_content) {
      firstTokenAtMs ??= performance.now();
      reasoning += delta.reasoning_content;
      yield { type: "reasoning_delta", text: delta.reasoning_content };
    }
    if (delta.content) {
      firstTokenAtMs ??= performance.now();
      text += delta.content;
      yield { type: "text_delta", text: delta.content };
    }
    for (const fragment of delta.tool_calls ?? []) {
      firstTokenAtMs ??= performance.now();
      yield {
        type: "tool_call_delta",
        index: fragment.index,
        ...(fragment.id ? { id: fragment.id } : {}),
        ...(fragment.function?.name ? { name: fragment.function.name } : {}),
        ...(fragment.function?.arguments
          ? { arguments: fragment.function.arguments }
          : {}),
      };
      const entry = toolCallsByIndex.get(fragment.index) ?? {
        id: "",
        name: "",
        args: "",
      };
      if (fragment.id) entry.id = fragment.id;
      // First non-empty name wins: a server that resends the name in
      // later fragments must not concatenate it into "read_fileread_file".
      if (fragment.function?.name && !entry.name)
        entry.name = fragment.function.name;
      if (fragment.function?.arguments)
        entry.args += fragment.function.arguments;
      toolCallsByIndex.set(fragment.index, entry);
    }
  }

  const toolCalls: ToolCall[] = [...toolCallsByIndex.entries()]
    .sort(([a], [b]) => a - b)
    .map(([index, entry]) => ({
      id: entry.id || `call_${index}`,
      type: "function" as const,
      function: { name: entry.name, arguments: entry.args },
    }));

  const message: ChatMessage = {
    role: "assistant",
    content: text,
    ...(reasoning ? { reasoning_content: reasoning } : {}),
    ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
  };
  const metrics = computeMetrics(usage, timings, {
    startMs,
    firstTokenAtMs,
    endMs: performance.now(),
  });
  yield { type: "done", turn: { message, finishReason, usage, metrics } };
}

/** Provider-specific spellings of the same physical context-window limit. */
function contextExceededError(body: string): boolean {
  return /exceed_context_size_error|exceeds? the available context size|context (?:window|size).*(?:exceed|too (?:large|long))|n_prompt_tokens.*n_ctx/iu.test(
    body,
  );
}

/**
 * The two numbers llama-server puts in a context rejection: how many tokens
 * the request was and the window it was held against. Matched in the text
 * rather than parsed out of it, because the body is bounded and an oversized
 * one arrives cut; the sentence is the fallback for a build that sends only
 * that. Undefined when the provider stated neither.
 */
function contextOverflow(
  body: string,
): { promptTokens?: number; contextSize?: number } | undefined {
  const count = (field: RegExp, sentence: RegExp): number | undefined => {
    const digits = field.exec(body)?.[1] ?? sentence.exec(body)?.[1];
    const value = digits === undefined ? Number.NaN : Number.parseInt(digits, 10);
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  };
  const promptTokens = count(
    /"n_prompt_tokens"\s*:\s*(\d+)/u,
    /request \((\d+) tokens\)/iu,
  );
  const contextSize = count(
    /"n_ctx"\s*:\s*(\d+)/u,
    /context size \((\d+) tokens\)/iu,
  );
  if (promptTokens === undefined && contextSize === undefined) return undefined;
  return {
    ...(promptTokens === undefined ? {} : { promptTokens }),
    ...(contextSize === undefined ? {} : { contextSize }),
  };
}

/**
 * llama-server rejects a generation whose tool call it could not parse. The
 * orchestrator retries these with explicit guidance, so they need their own
 * code rather than a generic transport failure.
 */
function malformedToolCallError(body: string): boolean {
  return /failed to parse tool call arguments as json|malformed tool call|tool[_ -]call.*(?:truncated|incomplete)/iu.test(
    body,
  );
}
