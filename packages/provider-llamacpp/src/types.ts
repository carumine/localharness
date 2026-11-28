/**
 * The provider's public shapes for llama.cpp and ik_llama servers.
 * Declarations only - the transport lives in
 * ./transport.ts and each endpoint in its own module.
 */

import type {
  ChatMessage,
  GenerationMetrics,
  MessageUsage,
  ToolDefinition,
} from "@localharness/protocol";

export interface LlamaCppClientOptions {
  /** e.g. "http://127.0.0.1:8080/v1" */
  apiBase: string;
  apiKey?: string;
  /** llama-server ignores the model name, but the API requires one. */
  model?: string;
  /** Per-request timeout for non-streaming calls (default 30 seconds). */
  requestTimeoutMs?: number;
}

/** Capabilities advertised by llama-server's OpenAI-compatible model list. */
export interface ModelProbe {
  ids: string[];
  supportsImages: boolean;
  /** Whether the model list actually carried capability metadata. */
  capabilitiesReported: boolean;
}

/** Exact capabilities exposed by a running single-model llama-server. */
export interface ServerProbe {
  contextSize?: number;
  supportsImages?: boolean;
  /** llama-server chat-template admission facts; absent on generic endpoints. */
  supportsTools?: boolean;
  supportsToolCalls?: boolean;
  /**
   * llama-server's own build string (e.g. "b9787-1a2b3c4"). Two runs against
   * different builds are not the same experiment even with identical
   * configuration: sampling, grammar handling and tool-call parsing all move
   * between builds.
   */
  buildInfo?: string;
  /**
   * Digest of the chat template the server will apply. The template decides
   * how messages and tool calls reach the model, so a template change
   * re-routes every trajectory while every other field stays equal. Hashed
   * rather than stored: the template itself is kilobytes of Jinja.
   */
  chatTemplateFingerprint?: string;
}

export interface ChatRequest {
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  temperature?: number;
  maxTokens?: number;
  stop?: string[];
  /**
   * llama-server sampling extensions (unknown to strict OpenAI backends,
   * accepted and merged into sampler params by llama-server). Unset fields
   * are omitted from the request so server launch flags keep authority.
   */
  topK?: number;
  topP?: number;
  repeatPenalty?: number;
  repeatLastN?: number;
  dryMultiplier?: number;
  /**
   * Forwarded both as a native setting and as chat template kwargs for older
   * ik_llama builds. "none" sets enable_thinking=false in the template;
   * other values set reasoning_effort. Unset leaves server defaults intact.
   */
  reasoningEffort?: "none" | "low" | "medium" | "high" | "xhigh";
  /** Qwen-compatible preservation of reasoning_content in history. */
  preserveThinking?: boolean;
  /**
   * Further variables for the server's chat template, merged last into
   * `chat_template_kwargs` and sent nowhere else: a key here wins over the
   * one derived from `reasoningEffort` or `preserveThinking`.
   */
  chatTemplateKwargs?: Readonly<Record<string, string | boolean | number>>;
  /** Sampling RNG seed; equal seed + prompt + sampler settings reproduce a generation. */
  seed?: number;
  signal?: AbortSignal;
}

/** Fully assembled assistant response, produced when the stream ends. */
export interface AssistantTurn {
  message: ChatMessage;
  finishReason: string;
  usage?: MessageUsage;
  metrics?: GenerationMetrics;
}

/** llama-server prompt ingestion progress before the first decoded token. */
export interface PromptProgress {
  total: number;
  cached: number;
  processed: number;
  elapsedMs: number;
}

export type StreamEvent =
  | { type: "text_delta"; text: string }
  /** Reasoning channel (llama-server `reasoning_content`), never workspace-relevant. */
  | { type: "reasoning_delta"; text: string }
  /** Native tool-call fragments, exposed so hosts can stop a degenerating argument stream. */
  | {
      type: "tool_call_delta";
      index: number;
      id?: string;
      name?: string;
      arguments?: string;
    }
  /** Ephemeral live telemetry; the final metrics remain authoritative. */
  | { type: "prompt_progress"; progress: PromptProgress }
  | { type: "generation_progress"; metrics: GenerationMetrics }
  | { type: "done"; turn: AssistantTurn };
