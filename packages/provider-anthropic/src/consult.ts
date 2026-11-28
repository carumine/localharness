/**
 * The transport of the private (abstract) consultation: one request to the
 * Messages API, the exact bytes the user approved, nothing else.
 *
 * The request goes through the official SDK, with three constraints the
 * consultation needs and the generation provider does not:
 *
 * - **the approved bytes or nothing:** the SDK's `fetch` is wrapped, and the
 *   wrapper hashes the body it is about to send; a body whose SHA-256 is not
 *   the approved one is refused before any byte leaves (the SDK serializes
 *   with `JSON.stringify`, so a body built the same way hashes the same);
 * - **one request:** `maxRetries: 0`; a failed consultation is reported, not
 *   silently sent again;
 * - **no machine data:** the SDK's platform headers (`x-stainless-*`: OS,
 *   architecture, runtime version) are dropped, and the key comes from the
 *   variable the profile names, never from a login profile on disk.
 */

import { createHash } from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";

export const ANTHROPIC_API_BASE = "https://api.anthropic.com";

export interface ConsultSendRequest {
  /** The exact request body, as the user approved it. */
  body: string;
  /** Its SHA-256, hex. */
  sha256: string;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface ConsultSendResult {
  text: string;
  stopReason?: string;
  model?: string;
  usage?: { inputTokens?: number; outputTokens?: number };
}

export interface ConsultTransportOptions {
  /** The API key, read when a consultation is sent (from `consult.apiKeyEnv`). */
  apiKey: () => string | undefined;
  /** Alternative https base URL; absent, the Anthropic API. */
  baseUrl?: string;
  /** Injected in tests: no network. */
  fetch?: typeof fetch;
}

export class ConsultIntegrityError extends Error {
  readonly code = "CONSULT_INTEGRITY";
}

function bodyText(body: unknown): string | undefined {
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body));
  return undefined;
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** A fetch that sends only the approved body, without platform headers. */
function guardedFetch(
  inner: typeof fetch,
  approved: () => string | undefined,
  refused: (error: ConsultIntegrityError) => void,
): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const expected = approved();
    const text = bodyText(init?.body);
    if (expected === undefined || text === undefined || sha256Hex(text) !== expected) {
      const error = new ConsultIntegrityError("the request body is not the one the user approved: nothing was sent");
      refused(error);
      throw error;
    }
    const headers = new Headers(init?.headers);
    for (const name of [...headers.keys()]) {
      if (name.toLowerCase().startsWith("x-stainless-")) headers.delete(name);
    }
    // The approved bytes go to the previewed endpoint only: a redirect is a failure.
    return inner(input, { ...init, headers, redirect: "error" });
  }) as typeof fetch;
}

export type ConsultTransport = (request: ConsultSendRequest) => Promise<ConsultSendResult>;

export function createConsultTransport(options: ConsultTransportOptions): ConsultTransport {
  return async (request) => {
    const apiKey = options.apiKey();
    if (apiKey === undefined || apiKey === "") {
      throw new Error("the API key variable of consult.apiKeyEnv is not set: nothing was sent");
    }
    let approved: string | undefined = request.sha256;
    // The SDK wraps a fetch failure as a connection error; the refusal is reported as itself.
    let integrity: ConsultIntegrityError | undefined;
    const client = new Anthropic({
      apiKey,
      baseURL: options.baseUrl ?? ANTHROPIC_API_BASE,
      maxRetries: 0,
      timeout: request.timeoutMs,
      fetch: guardedFetch(options.fetch ?? fetch, () => approved, (error) => {
        integrity = error;
      }),
    });
    const params = JSON.parse(request.body) as Anthropic.MessageCreateParamsNonStreaming;
    try {
      const message = await client.messages.create(params, {
        ...(request.signal ? { signal: request.signal } : {}),
      });
      const text = message.content
        .filter((block): block is Anthropic.TextBlock => block.type === "text")
        .map((block) => block.text)
        .join("\n")
        .trim();
      return {
        text,
        ...(message.stop_reason ? { stopReason: message.stop_reason } : {}),
        model: message.model,
        usage: { inputTokens: message.usage.input_tokens, outputTokens: message.usage.output_tokens },
      };
    } catch (error) {
      throw integrity ?? error;
    } finally {
      // One request per approval: a second call through this client would be refused.
      approved = undefined;
    }
  };
}
