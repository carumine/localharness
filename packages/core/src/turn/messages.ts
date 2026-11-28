/**
 * How host state becomes provider-bound message content. Shared by the live
 * orchestrator and transcript replay so a resumed chat rebuilds byte-identical
 * messages to the ones the provider originally saw.
 */

import type { ContentPart, ToolOutcome } from "@localharness/protocol";
import type { ObservationProjectionResult } from "./observationProjection.js";

/**
 * Serialize the host's complete verdict back into the conversation. Keeping
 * status, observations and verification together prevents the model from
 * treating an optimistic stdout line as success when execution or the
 * postcondition actually failed.
 *
 * `projection` carries an already-computed first-emission compaction of the
 * observation text (see observationProjection.ts). It is passed in rather than
 * computed here so the live loop and replay run the same pure function once
 * and cannot drift: status, verification and error are never projected, and
 * without it the outcome is serialized verbatim exactly as before.
 */
export function outcomeForModel(
  outcome: ToolOutcome,
  projection?: ObservationProjectionResult,
): string {
  const messages =
    projection?.messages ?? outcome.observations.map((o) => o.message);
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
