/**
 * How host state becomes provider-bound message content. Shared by the live
 * orchestrator and transcript replay so a resumed chat rebuilds byte-identical
 * messages to the ones the provider originally saw.
 */

import type { ChatMessage, ContentPart, ToolImage, ToolOutcome } from "@localharness/protocol";

/**
 * Serialize the host's complete verdict back into the conversation. Keeping
 * status, observations and verification together prevents the model from
 * treating an optimistic stdout line as success when execution or the
 * postcondition actually failed. Observations are serialized in their original
 * order, so the model receives the complete outcome.
 */
export function outcomeForModel(outcome: ToolOutcome): string {
  const messages = outcome.observations.map((o) => o.message);
  return JSON.stringify({
    status: outcome.status,
    output: messages.join("\n"),
    ...(outcome.status === "succeeded"
      ? { verification: outcome.verification.details }
      : { error: outcome.error }),
  });
}

/**
 * Build the `content` of a user turn. Text-only turns stay plain strings so
 * nothing downstream has to special-case the common path; a turn carrying
 * attached images becomes the OpenAI-shaped part array.
 */
export function userMessageContent(
  text: string,
  images?: readonly string[],
): string | ContentPart[] {
  if (!images?.length) return text;
  const parts: ContentPart[] = [];
  if (text) parts.push({ type: "text", text });
  for (const url of images) parts.push({ type: "image_url", image_url: { url } });
  return parts;
}

/** Put a tool's textual outcome and any transport-only images on the wire. */
export function toolMessageContent(
  text: string,
  images?: readonly ToolImage[],
): string | ContentPart[] {
  if (!images?.length) return text;
  const parts: ContentPart[] = [{ type: "text", text }];
  for (const image of images) {
    parts.push({ type: "image_url", image_url: { url: image.dataUrl } });
  }
  return parts;
}

/** The textual part of a message, ignoring image payload bytes. */
export function messageText(message: ChatMessage): string {
  if (typeof message.content === "string") return message.content;
  return message.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("");
}

/** Replace a tool message's text while retaining its provider image parts. */
export function replaceToolMessageText(message: ChatMessage, text: string): ChatMessage {
  if (typeof message.content === "string") return { ...message, content: text };
  const images = message.content.filter((part) => part.type === "image_url");
  return {
    ...message,
    content: [{ type: "text", text }, ...images],
  };
}

/**
 * Remove image parts before a compaction carries messages forward. The text
 * observation remains, but no base64 payload can survive the compaction.
 */
export function withoutImageParts(message: ChatMessage): ChatMessage {
  if (typeof message.content === "string") return message;
  return { ...message, content: messageText(message) };
}

/** Read a `code` off an unknown thrown value, for provider error triage. */
export function providerErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

/** Read an HTTP `status` off an unknown thrown value. */
export function providerErrorStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("status" in error)) {
    return undefined;
  }
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" ? status : undefined;
}

/**
 * What the provider counted when it refused a request for its size: the tokens
 * of that request and the window it was held against. Either can be missing —
 * llama-server states both, a hosted API often says only that the request was
 * too long — so a caller gets the numbers that were stated and nothing else.
 */
export function providerContextOverflow(error: unknown): {
  promptTokens?: number;
  contextSize?: number;
} {
  if (typeof error !== "object" || error === null || !("contextOverflow" in error)) {
    return {};
  }
  const stated = (error as { contextOverflow?: unknown }).contextOverflow;
  if (typeof stated !== "object" || stated === null) return {};
  const isCount = (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value > 0;
  const { promptTokens, contextSize } = stated as Record<string, unknown>;
  const overflow: { promptTokens?: number; contextSize?: number } = {};
  if (isCount(promptTokens)) overflow.promptTokens = promptTokens;
  if (isCount(contextSize)) overflow.contextSize = contextSize;
  return overflow;
}

/** Failures of the connection rather than of the request. */
const TRANSIENT_PROVIDER_CODES: ReadonlySet<string> = new Set([
  "PROVIDER_NETWORK",
  "PROVIDER_STALLED",
]);

/** Rate limiting, and a gateway or server that is briefly unavailable. */
const TRANSIENT_PROVIDER_STATUSES: ReadonlySet<number> = new Set([
  429, 502, 503, 504,
]);

/**
 * Whether the same request, sent again, can get a different answer. Narrow on
 * purpose: a 400, a 401 or a plain 500 is the same answer next time, and a
 * context overflow or a malformed tool call have paths of their own.
 */
export function isTransientProviderError(error: unknown): boolean {
  const code = providerErrorCode(error);
  if (code !== undefined && TRANSIENT_PROVIDER_CODES.has(code)) return true;
  const status = providerErrorStatus(error);
  return status !== undefined && TRANSIENT_PROVIDER_STATUSES.has(status);
}
