import type { AnyRecord } from "./state.js";

/**
 * One fetch helper for the whole API.
 *
 * Sets the JSON content type only when there is a body, because that is exactly
 * when the server requires it. A non-2xx response is turned into a thrown error
 * carrying the server's own message and, when it sends one, a machine-readable
 * `code` the page can put into words; a body that is not JSON degrades to an
 * empty object instead of masking the real failure with a parse error.
 */
export async function api(path: string, init?: RequestInit): Promise<AnyRecord> {
  const response = await fetch(path, {
    ...init,
    headers: init?.body ? { "content-type": "application/json", ...(init.headers ?? {}) } : init?.headers,
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload.error ?? `${response.status} ${response.statusText}`) as Error & {
      code?: string;
      status?: number;
    };
    if (typeof payload.code === "string") error.code = payload.code;
    error.status = response.status;
    throw error;
  }
  return payload;
}

export function errorCode(error: unknown): string | undefined {
  return typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : undefined;
}
