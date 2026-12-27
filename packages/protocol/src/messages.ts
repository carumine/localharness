/**
 * Chat message shapes exchanged with an OpenAI-compatible endpoint
 * (llama-server). Provider- and host-agnostic: no VS Code, Node or vendor
 * types may leak in here.
 */

export type Role = "system" | "user" | "assistant" | "tool";

/** A tool invocation as emitted by the model inside an assistant message. */
export interface ToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    /** JSON-encoded arguments, exactly as produced by the model. */
    arguments: string;
  };
}

export interface MessageUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  /** Prefix reuse reported by OpenAI-compatible servers, including ik_llama. */
  prompt_tokens_details?: { cached_tokens?: number };
}

/** A plain-text segment of a multimodal message. */
export interface TextContentPart {
  type: "text";
  text: string;
}

/**
 * An image segment of a multimodal message. `url` is a self-contained
 * `data:` URL (e.g. a pasted screenshot); llama-server accepts these when it
 * was started with a vision projector (`--mmproj`). No external URL is ever
 * sent — the host only forwards inline bytes the user attached locally.
 */
export interface ImageContentPart {
  type: "image_url";
  image_url: { url: string; detail?: "auto" | "low" | "high" };
}

/** One segment of an OpenAI-shaped multimodal `content` array. */
export type ContentPart = TextContentPart | ImageContentPart;

export interface ChatMessage {
  role: Role;
  /**
   * Plain text, or an ordered array of multimodal parts. User messages become
   * a part array when they carry attached images; a tool message may likewise
   * carry text plus images returned by a read-only adapter. The persistent
   * transcript keeps only the textual form of a tool result.
   */
  content: string | ContentPart[];
  /** Provider reasoning channel, preserved for Qwen-style thinking history. */
  reasoning_content?: string;
  /** Present on assistant messages that request tool executions. */
  tool_calls?: ToolCall[];
  /** Present on `tool` messages: links the result to the originating call. */
  tool_call_id?: string;
  name?: string;
  usage?: MessageUsage;
}

/** OpenAI-shaped tool schema advertised to the model. */
export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    /** JSON Schema for the arguments object. */
    parameters: Record<string, unknown>;
  };
}
