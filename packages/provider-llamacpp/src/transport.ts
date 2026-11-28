/**
 * The HTTP substrate every endpoint shares: where the server is, how requests
 * are authenticated, and how a response body is read without trusting its size.
 *
 * Transport only — nothing here interprets a result as workspace state, and
 * every failure keeps the protocol fact (HTTP status, error code) that lets a
 * caller decide whether it is recoverable.
 */

import { Agent } from "undici";
import type { LlamaCppClientOptions } from "./types.js";

export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const MAX_REQUEST_TIMEOUT_MS = 10 * 60_000;
export const MAX_ERROR_BODY_CHARS = 2_000;

export class ProviderError extends Error {
  /**
   * Preserve the HTTP status beside the human-readable transport error. The
   * provider layer reports protocol facts only; callers decide whether an
   * authentication failure, overload or missing endpoint is recoverable.
   */
  constructor(
    message: string,
    public readonly status?: number,
    public readonly code = "PROVIDER_ERROR",
    /**
     * What the provider counted when it refused a request for its size: the
     * tokens of that request and the window it was held against. Present only
     * on PROVIDER_CONTEXT_EXCEEDED, and only the numbers the provider stated —
     * a hosted API that says no more than "too long" leaves both out.
     */
    public readonly contextOverflow?: {
      promptTokens?: number;
      contextSize?: number;
    },
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

/**
 * One resolved endpoint identity. `nativeBase` is llama-server's own root
 * (/props lives there, beside the OpenAI-compatible /v1), so
 * the "strip /v1" rule is applied once here instead of at every call site.
 */
export interface Transport {
  readonly apiBase: string;
  readonly nativeBase: string;
  readonly model: string | undefined;
  /**
   * Raw, unvalidated option. It stays raw on purpose: the endpoint that uses it
   * rejects an out-of-range budget explicitly, and clamping here would silently
   * accept a configuration the caller got wrong.
   */
  readonly requestTimeoutMs: number | undefined;
  headers(): Record<string, string>;
  jsonHeaders(): Record<string, string>;
}

export function transportFor(options: LlamaCppClientOptions): Transport {
  const headers = (): Record<string, string> => ({
    ...(options.apiKey ? { Authorization: `Bearer ${options.apiKey}` } : {}),
  });
  return {
    apiBase: options.apiBase,
    nativeBase: options.apiBase.replace(/\/v1\/?$/, ""),
    model: options.model,
    requestTimeoutMs: options.requestTimeoutMs,
    headers,
    jsonHeaders: () => ({ "Content-Type": "application/json", ...headers() }),
  };
}

/**
 * llama-server sends the response head of a streaming request only after the
 * first token, that is after the whole prompt has been processed: a long fresh
 * prompt takes minutes, and undici's default 300 s limit abandoned it as
 * stalled. Thirty minutes cover a full 262K-token prompt at ~270 t/s; a stream
 * that goes silent during generation is still caught after ten.
 */
export const STREAM_DISPATCHER = new Agent({
  headersTimeout: 30 * 60_000,
  bodyTimeout: 10 * 60_000,
});

/** undici's own silence limits: no response head, or no body data, for too long. */
const STALL_CAUSES: ReadonlySet<string> = new Set([
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

/**
 * Name a failure of the connection, as opposed to an answer from the server.
 *
 * Node's fetch reports a refused connection ("fetch failed") and a socket that
 * died mid-stream ("terminated") as a bare TypeError whose only useful fact is
 * its cause, and the orchestrator needs a code to decide whether the same
 * request is worth sending again. The caller's own abort — the user's Stop, or
 * the loop guard — is returned untouched: it is theirs to interpret, and it is
 * not a provider failure. Anything else is returned as it came.
 */
export function classifyTransportFailure(
  error: unknown,
  signal?: AbortSignal,
): unknown {
  if (signal?.aborted) return error;
  if (!(error instanceof TypeError)) return error;
  if (error.message !== "fetch failed" && error.message !== "terminated") {
    return error;
  }
  const cause = (error as { cause?: { code?: unknown; message?: unknown } }).cause;
  const causeCode = typeof cause?.code === "string" ? cause.code : undefined;
  const causeMessage = typeof cause?.message === "string" ? cause.message : undefined;
  const stalled = causeCode !== undefined && STALL_CAUSES.has(causeCode);
  const why = [causeCode, causeMessage].filter(Boolean).join(": ");
  return new ProviderError(
    stalled
      ? `the provider sent nothing for too long (${why}); the stream was abandoned`
      : `connection to the provider failed: ${error.message}${why ? ` (${why})` : ""}`,
    undefined,
    stalled ? "PROVIDER_STALLED" : "PROVIDER_NETWORK",
  );
}

/** Combine the caller's cancellation with a hard per-request budget. */
export function timeoutSignal(
  ms: number,
  signal?: AbortSignal,
): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export function optionalFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Best-effort bounded error body for failure messages; never throws.
 *
 * Error payloads are untrusted too, but their prefix often carries the only
 * machine-readable clue the caller has (for example llama-server's malformed
 * tool-call marker). Unlike normal endpoint responses, keep that prefix when
 * the body is oversized instead of replacing the whole thing with
 * "unavailable".
 */
export async function boundedErrorBody(
  response: Response,
  _label: string,
): Promise<string> {
  try {
    if (!response.body) return "";
    const reader = response.body.getReader();
    const maxBytes = MAX_ERROR_BODY_CHARS * 4;
    const chunks: Uint8Array[] = [];
    let total = 0;
    let truncated = false;

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = maxBytes - total;
      if (remaining === 0) {
        truncated = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
      const kept = value.byteLength > remaining ? value.slice(0, remaining) : value;
      chunks.push(kept);
      total += kept.byteLength;
      if (kept.byteLength < value.byteLength) {
        truncated = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const prefix = new TextDecoder().decode(bytes).slice(0, MAX_ERROR_BODY_CHARS);
    return truncated ? `${prefix}\n[error body truncated]` : prefix;
  } catch {
    return "(error body unavailable)";
  }
}
