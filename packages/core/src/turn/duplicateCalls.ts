/**
 * The two host guards that shape the tool calls of ONE assistant message
 * before anything else sees them: exact-duplicate collapse, then a ceiling on
 * how many unique calls a single generation may request.
 *
 * The loop budget already counts identical calls across a turn, but it can
 * only charge a call the host has recorded first. Measured in a benchmark run: a
 * single generation returned 628 copies of the same read-only status call; three ran,
 * 625 were cancelled — and every one of them still cost a proposal, a
 * cancelled outcome and a `tool` message in the provider history. The next
 * prompt reached 38,245 tokens against an n_ctx of 32,768 and the turn died
 * with exceed_context_size_error. The breaker fired and the turn still
 * drowned, because the flood is paid for before the breaker can see it.
 *
 * ## What collapsing a duplicate assumes — and what it does not
 *
 * This is NOT a lossless transformation, and calling it one would hide the
 * trade-off. What is actually true is narrower: the model chose every call of
 * a single response before seeing the result of ANY of them, so the second
 * copy cannot have been informed by the first. The collapse is a deliberate
 * safety choice on top of that fact — the host decides that a request the
 * model could not have justified is not worth the context it would cost.
 *
 * For a readonly tool the two readings would agree anyway. For a MUTATING or
 * otherwise stateful tool they could genuinely differ: appending a line twice
 * writes two lines, and running the same command twice can leave a different
 * workspace than running it once. The host executes it once and accepts that
 * difference, because a model that emitted the same mutation twice without
 * evidence is far more likely to be looping than to be counting.
 *
 * A model that intends a repetition can still have it: it must ask again in a
 * LATER generation, having seen the first outcome. That path stays open and
 * stays governed by the cross-generation identical-call budget, which answers
 * the different question of whether the model keeps asking for the same thing
 * after the answer is already in front of it.
 */

import type { ToolCall } from "@localharness/protocol";

/**
 * Ceiling on unique calls one generation may request. Sixteen is far above
 * every healthy trajectory measured on the bench (6-15 calls close a whole
 * agentic turn, and those are spread over many generations) and far below the
 * hundreds that only appear when a model has lost the thread.
 */
export const DEFAULT_MAX_TOOL_CALLS_PER_GENERATION = 16;

/** Aggregated evidence for one generation whose calls contained duplicates. */
export interface DuplicateCallReport {
  received: number;
  unique: number;
  dropped: number;
  /** Tools that lost at least one copy, in first-appearance order. */
  tools: string[];
}

export interface DedupedToolCalls {
  /** The kept calls, in the order the model first proposed each identity. */
  calls: readonly ToolCall[];
  /** Present only when at least one copy was dropped. */
  report?: DuplicateCallReport;
}

/** Aggregated evidence for one generation that asked for more than the cap. */
export interface ExcessCallReport {
  /** Distinct calls that survived the duplicate collapse. */
  receivedUnique: number;
  kept: number;
  dropped: number;
  limit: number;
  /** Tools that lost at least one call to the ceiling, first-appearance order. */
  tools: string[];
}

export interface LimitedToolCalls {
  calls: readonly ToolCall[];
  /** Present only when the ceiling actually cut something. */
  report?: ExcessCallReport;
}

/**
 * Render a parsed JSON value with object keys sorted at every depth, so that
 * property order — which no tool can distinguish — cannot make two identical
 * calls look different. Array order is preserved: it is meaningful to every
 * tool that takes one.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
    .join(",")}}`;
}

/**
 * Canonical identity of one proposed call: the tool name plus a deterministic
 * rendering of its arguments.
 *
 * The input is the RAW provider text, never host-normalized arguments:
 * identity has to be decided before the host rewrites anything, otherwise a
 * normalizer that maps two genuinely different requests onto one call would
 * have its work silently discarded here.
 *
 * Arguments the host cannot parse fall back to their verbatim text under a
 * separate prefix. Two malformed calls collapse only when the model emitted
 * the very same bytes, and a raw string can never collide with a canonical
 * JSON rendering.
 */
export function toolCallIdentity(name: string, rawArguments: string): string {
  const text = rawArguments.trim();
  // An absent argument string and "{}" reach the adapters as the same empty
  // object, so they are the same call.
  if (text === "") return `${name}\u0000json:{}`;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return `${name}\u0000raw:${text}`;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return `${name}\u0000raw:${text}`;
  }
  return `${name}\u0000json:${canonicalJson(parsed)}`;
}

/**
 * Keep the first call of every identity and drop the later exact copies.
 *
 * The same tool with different arguments is never collapsed: a model reading
 * three files in one response is doing real work, and only byte-equivalent
 * repetition is treated as a loop. When nothing is dropped the input array is
 * returned as is and no report is produced, so a well-behaved generation stays
 * on exactly the path it took before this guard existed.
 */
export function dedupeToolCalls(
  calls: readonly ToolCall[],
): DedupedToolCalls {
  const seen = new Set<string>();
  const kept: ToolCall[] = [];
  const tools: string[] = [];
  for (const call of calls) {
    const identity = toolCallIdentity(
      call.function.name,
      call.function.arguments,
    );
    if (seen.has(identity)) {
      if (!tools.includes(call.function.name)) tools.push(call.function.name);
      continue;
    }
    seen.add(identity);
    kept.push(call);
  }
  if (kept.length === calls.length) return { calls };
  return {
    calls: kept,
    report: {
      received: calls.length,
      unique: kept.length,
      dropped: calls.length - kept.length,
      tools,
    },
  };
}

/**
 * Cap how many calls one generation may request, keeping the first `limit` in
 * order. Runs AFTER the duplicate collapse, so a flood of one repeated call
 * spends a single slot and is never reported as a truncation: the two guards
 * answer different questions and must stay separately measurable.
 *
 * The dropped calls are not queued for later. A model whose plan really needs
 * the seventeenth call still has it available — in the next generation, this
 * time chosen with the first sixteen outcomes in hand, which is strictly more
 * information than it had when it emitted them blind.
 */
export function limitToolCalls(
  calls: readonly ToolCall[],
  limit: number,
): LimitedToolCalls {
  if (calls.length <= limit) return { calls };
  const kept = calls.slice(0, limit);
  const tools: string[] = [];
  for (const call of calls.slice(limit)) {
    if (!tools.includes(call.function.name)) tools.push(call.function.name);
  }
  return {
    calls: kept,
    report: {
      receivedUnique: calls.length,
      kept: kept.length,
      dropped: calls.length - kept.length,
      limit,
      tools,
    },
  };
}
