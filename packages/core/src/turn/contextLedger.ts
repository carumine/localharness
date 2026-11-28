/**
 * Deterministic, content-free accounting for one provider-bound generation.
 *
 * The ledger measures the exact messages and tool schemas passed to GenerateFn
 * before the request leaves core. It never estimates tokens and never copies
 * prompt text, tool arguments, observations, paths or attachment data into
 * the event it returns.
 */

import type {
  ChatMessage,
  ContextAccountingEvent,
  MessageRoleBytes,
  SystemPromptSourceBytes,
  ToolDefinition,
} from "@localharness/protocol";
import { utf8Bytes } from "../bytes.js";

function jsonBytes(value: unknown): number {
  return utf8Bytes(JSON.stringify(value));
}

function emptyRoleBytes(): MessageRoleBytes {
  return { system: 0, user: 0, assistant: 0, tool: 0 };
}

function contentBytes(message: ChatMessage): number {
  if (typeof message.content === "string") return utf8Bytes(message.content);
  return message.content.reduce((total, part) => {
    if (part.type === "text") return total + utf8Bytes(part.text);
    return total + utf8Bytes(part.image_url.url);
  }, 0);
}

function imagePayloadBytes(message: ChatMessage): number {
  if (typeof message.content === "string") return 0;
  return message.content.reduce(
    (total, part) =>
      part.type === "image_url"
        ? total + utf8Bytes(part.image_url.url)
        : total,
    0,
  );
}

function toolNamesByCall(messages: readonly ChatMessage[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const message of messages) {
    for (const call of message.tool_calls ?? []) {
      names.set(call.id, call.function.name);
    }
  }
  return names;
}

function sortedRecord(values: Map<string, number>): Record<string, number> {
  return Object.fromEntries([...values].sort(([left], [right]) => left.localeCompare(right)));
}

export interface ContextAccountingInput {
  messages: readonly ChatMessage[];
  tools: readonly ToolDefinition[];
  /** Canonical messages before provider projection. */
  historyMessageCount: number;
  /** Projected history before transient provider-only messages. */
  providerHistoryMessageCount?: number;
  /** Host envelopes in the request; defaults to everything past the provider history. */
  transientMessages?: readonly ChatMessage[];
  generation: number;
  turnGeneration: number;
  transcriptBytesBefore: number;
  systemPromptSources?: SystemPromptSourceBytes;
}

/** Build the unstamped event appended immediately before a provider call. */
export function accountGenerationContext(
  input: ContextAccountingInput,
): Omit<ContextAccountingEvent, "seq" | "timestamp"> {
  const messages = [...input.messages];
  const tools = [...input.tools];
  const messageBytesByRole = emptyRoleBytes();
  const contentBytesByRole = emptyRoleBytes();
  let assistantText = 0;
  let assistantReasoning = 0;
  let assistantToolCalls = 0;
  let toolArgumentTotal = 0;
  const toolArguments = new Map<string, number>();
  let images = 0;

  for (const message of messages) {
    const messageContentBytes = contentBytes(message);
    messageBytesByRole[message.role] += jsonBytes(message);
    contentBytesByRole[message.role] += messageContentBytes;
    images += imagePayloadBytes(message);
    if (message.role !== "assistant") continue;

    assistantText += messageContentBytes;
    if (message.reasoning_content !== undefined) {
      assistantReasoning += utf8Bytes(message.reasoning_content);
    }
    if (message.tool_calls === undefined) continue;

    assistantToolCalls += jsonBytes(message.tool_calls);
    for (const call of message.tool_calls) {
      const bytes = utf8Bytes(call.function.arguments);
      toolArgumentTotal += bytes;
      const name = call.function.name;
      toolArguments.set(name, (toolArguments.get(name) ?? 0) + bytes);
    }
  }

  const callNames = toolNamesByCall(messages);
  const observations = new Map<string, number>();
  let observationTotal = 0;
  let unattributed = 0;
  for (const message of messages) {
    if (message.role !== "tool") continue;
    const bytes = contentBytes(message);
    observationTotal += bytes;
    const name = message.tool_call_id
      ? callNames.get(message.tool_call_id)
      : message.name;
    if (!name) {
      unattributed += bytes;
      continue;
    }
    observations.set(name, (observations.get(name) ?? 0) + bytes);
  }

  const providerHistoryMessageCount =
    input.providerHistoryMessageCount ?? input.historyMessageCount;
  const transient =
    input.transientMessages ?? messages.slice(providerHistoryMessageCount);
  const systemPromptBytes = messages
    .filter((message) => message.role === "system")
    .reduce((total, message) => total + contentBytes(message), 0);

  // Per-tool schema bytes for the tools ACTUALLY sent to the provider. The
  // input list is already the provider-visible catalog (routing narrows it
  // upstream), so a hidden tool never appears here. Each value is the serialized
  // schema alone; array delimiters and commas are excluded, which is why these
  // need not sum to toolSchemaBytes.
  const toolSchemaByTool = new Map<string, number>();
  for (const tool of tools) {
    toolSchemaByTool.set(tool.function.name, jsonBytes(tool));
  }

  return {
    type: "context_accounting",
    generation: input.generation,
    turnGeneration: input.turnGeneration,
    historyMessageCount: input.historyMessageCount,
    providerHistoryMessageCount,
    messageCount: messages.length,
    messagesBytes: jsonBytes(messages),
    messageBytesByRole,
    contentBytesByRole,
    assistantTextBytes: assistantText,
    assistantReasoningBytes: assistantReasoning,
    assistantToolCallBytes: assistantToolCalls,
    toolArgumentBytes: toolArgumentTotal,
    toolArgumentBytesByTool: sortedRecord(toolArguments),
    systemPromptBytes,
    ...(input.systemPromptSources
      ? { systemPromptSources: { ...input.systemPromptSources } }
      : {}),
    transientHostMessageBytes: transient.reduce(
      (total, message) => total + contentBytes(message),
      0,
    ),
    imagePayloadBytes: images,
    toolCount: tools.length,
    toolSchemaBytes: jsonBytes(tools),
    toolSchemaBytesByTool: sortedRecord(toolSchemaByTool),
    requestContextBytes: jsonBytes({ messages, tools }),
    toolObservationBytes: observationTotal,
    toolObservationBytesByTool: sortedRecord(observations),
    unattributedToolObservationBytes: unattributed,
    transcriptBytesBefore: input.transcriptBytesBefore,
  };
}
