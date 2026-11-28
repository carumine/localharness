import type { ToolCall } from "@localharness/protocol";

/**
 * Parse the provider's argument string. Valid JSON that is not an object
 * ("[1,2]", "42", "null") must fail here: adapters index into args and would
 * misread a primitive. A failure yields empty arguments plus the reason, so
 * callers can still record an honest proposal.
 */
export function parseToolArguments(rawArguments: string): {
  arguments: Record<string, unknown>;
  error?: string;
} {
  const text = rawArguments.trim();
  if (text === "") return { arguments: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { arguments: {}, error: `arguments are not valid JSON: ${String(error)}` };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { arguments: {}, error: "arguments must be a JSON object" };
  }
  return { arguments: parsed as Record<string, unknown> };
}

/**
 * Return tool calls that are always legal to replay through a strict provider.
 * Execution still receives the original calls and therefore records the real
 * INVALID_ARGS failure; only the provider-facing history is canonicalized.
 */
export function providerSafeToolCalls(calls: readonly ToolCall[]): {
  calls: readonly ToolCall[];
  sanitized: boolean;
} {
  let sanitized = false;
  const safe = calls.map((call) => {
    const parsed = parseToolArguments(call.function.arguments);
    if (!parsed.error) return call;
    sanitized = true;
    return {
      ...call,
      function: {
        ...call.function,
        arguments: JSON.stringify(parsed.arguments),
      },
    };
  });
  return { calls: sanitized ? safe : calls, sanitized };
}
