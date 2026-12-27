/**
 * A ceiling on one tool result, tied to the context window.
 *
 * ## Why a ceiling nobody configured
 *
 * A single tool result can be large enough to exhaust the context window.
 * Measured with GLM-5.3-Flash and a 48K window: one repository-wide status
 * result on a folder of 24 repositories returned 107 KB — about 32K tokens on top of the 28K
 * already in the window. The provider refused the request, the context was
 * handed over with a host-written note, and ten minutes of reading were done
 * again. No single result is worth the whole conversation, so the host bounds
 * every one of them to a share of the window.
 *
 * ## Where the cut happens
 *
 * At first emission, for the same reason: text the provider has already cached
 * is never rewritten. The one exception is a
 * request the provider REFUSED for its size — its new results are in no cache,
 * so they can be cut further and the same request sent again (see
 * TurnExecution.recutUnseenResults).
 *
 * The cut works on the serialized tool message, the JSON outcomeForModel
 * wrote: status, verification and error stay as they are, and only `output` —
 * and an error message that is itself oversized — loses its middle. A
 * `tool_result_capped` event records the ceiling, so replay repeats the cut
 * without knowing the window the session ran against.
 */

import { utf8Bytes } from "../bytes.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * How the budget is split. The tail is the larger share on purpose: a build
 * log, a test run and a stack trace all put the actionable line last, and the
 * head is kept only so the model can still see what it started.
 */
const HEAD_SHARE = 0.3;

/** Cut a UTF-8-safe prefix: never split a multi-byte sequence. */
function utf8Prefix(text: string, maxBytes: number): string {
  const bytes = encoder.encode(text);
  if (bytes.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0b1100_0000) === 0b1000_0000) end -= 1;
  return decoder.decode(bytes.subarray(0, end));
}

/** Cut a UTF-8-safe suffix: never start inside a multi-byte sequence. */
function utf8Suffix(text: string, maxBytes: number): string {
  const bytes = encoder.encode(text);
  if (bytes.length <= maxBytes) return text;
  let start = bytes.length - maxBytes;
  while (start < bytes.length && (bytes[start]! & 0b1100_0000) === 0b1000_0000) {
    start += 1;
  }
  return decoder.decode(bytes.subarray(start));
}

/**
 * Prefer a line boundary, but only when one is close enough that snapping to
 * it keeps most of the slice. Command output and file content are read by
 * line, and half a first line reads as corruption; a single enormous line
 * (minified bundle, one-line JSON) has no boundary to snap to and keeps its
 * raw cut rather than losing the whole slice.
 */
function snapHead(text: string): string {
  const cut = text.lastIndexOf("\n");
  return cut >= 0 && cut >= text.length / 2 ? text.slice(0, cut) : text;
}

function snapTail(text: string): string {
  const cut = text.indexOf("\n");
  return cut >= 0 && cut <= text.length / 2 ? text.slice(cut + 1) : text;
}

function countLines(text: string): number {
  if (text === "") return 0;
  let lines = 1;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "\n") lines += 1;
  }
  return lines;
}

/** The two ends of a text kept verbatim, and what lies between them. */
export interface KeptHeadAndTail {
  head: string;
  tail: string;
  /** UTF-8 bytes left out between the two. */
  elidedBytes: number;
  /** Lines left out between the two. */
  elidedLines: number;
}

/**
 * Keep the start and the end of `text` within `retainedBytes` UTF-8 bytes,
 * cut at line boundaries where one is near. Undefined when nothing would be
 * left out. The head/tail cut is now only the shape of the cap on a tool
 * result; it keeps both ends verbatim and reports what was left out.
 */
export function keepHeadAndTail(
  text: string,
  retainedBytes: number,
): KeptHeadAndTail | undefined {
  const headBudget = Math.floor(retainedBytes * HEAD_SHARE);
  const head = snapHead(utf8Prefix(text, headBudget));
  const tail = snapTail(utf8Suffix(text, retainedBytes - headBudget));
  const elidedBytes = utf8Bytes(text) - utf8Bytes(head) - utf8Bytes(tail);
  if (elidedBytes <= 0) return undefined;
  return {
    head,
    tail,
    elidedBytes,
    elidedLines: Math.max(0, countLines(text) - countLines(head) - countLines(tail)),
  };
}

/** The share of the window one result may take when the profile says nothing. */
export const DEFAULT_TOOL_RESULT_CONTEXT_SHARE = 0.2;

/**
 * UTF-8 bytes of ordinary code and prose per token. The same figure
 * TurnExecution.charsPerToken falls back to; file paths and JSON measured
 * 3.3-3.9, so a share stated in tokens is not overshot by much.
 */
export const TOOL_RESULT_BYTES_PER_TOKEN = 3.5;

/** Below this a result would be all marker and no evidence. */
export const MINIMUM_TOOL_RESULT_CAP_BYTES = 1024;

/**
 * How to get the part that was left out, per tool. Each names an action the
 * model can take; the default says the same thing without knowing the tool.
 */
const REST_HINTS: Readonly<Record<string, string>> = {
  read_file: "read the missing region with read_file using start_line/end_line",
  search_text: "re-run search_text with a narrower pattern or path",
  find_files: "re-run find_files with a narrower pattern or directory",
  run_command:
    "it is not stored: re-run the command with a filter (grep, head, tail), or redirect " +
    "its output to a file and read the part that is needed",
  read_process_output:
    "it is not stored: the process output that is still buffered can be read again in smaller steps",
  await_process_output:
    "it is not stored: the process output that is still buffered can be read again in smaller steps",
  browser_snapshot: "call browser_snapshot again with scope (a ref) or filter (text) for the part that is needed",
  browser_logs: "call browser_logs again with a filter, or kind/level narrower",
};

const DEFAULT_REST_HINT =
  "call the tool again with narrower arguments (a path, a line range, a filter) for the part that is needed";

/**
 * The ceiling for one tool message, in UTF-8 bytes, or undefined when there
 * is nothing to hold it against: no window is known, or the profile turned
 * the share off with 0.
 */
export function toolResultCapBytes(
  contextSize: number | undefined,
  share: number | undefined,
): number | undefined {
  if (!contextSize || contextSize <= 0 || share === undefined || share <= 0) return undefined;
  return Math.max(
    MINIMUM_TOOL_RESULT_CAP_BYTES,
    Math.floor(contextSize * share * TOOL_RESULT_BYTES_PER_TOKEN),
  );
}

export interface CappedToolMessage {
  /** The tool message as the provider will receive it. */
  content: string;
  originalBytes: number;
  cappedBytes: number;
}

/** The fields outcomeForModel writes, as far as the cut needs to know them. */
interface SerializedOutcome {
  status?: unknown;
  output?: unknown;
  error?: { code?: unknown; message?: unknown } & Record<string, unknown>;
  [key: string]: unknown;
}

function marker(
  elidedBytes: number,
  elidedLines: number,
  originalBytes: number,
  capBytes: number,
  toolName: string | undefined,
): string {
  const hint = (toolName === undefined ? undefined : REST_HINTS[toolName]) ?? DEFAULT_REST_HINT;
  return (
    `[... LocalHarness host: ${elidedBytes} bytes (${elidedLines} lines) of this result were left out ` +
    `between the kept head and tail. The whole result is ${originalBytes} bytes; one result may take ` +
    `${capBytes} bytes of the context window. To get the rest: ${hint}]`
  );
}

/** `text` with its middle left out so that it fits `budget` bytes, marker included. */
function cutMiddle(
  text: string,
  budget: number,
  originalBytes: number,
  capBytes: number,
  toolName: string | undefined,
): string {
  const cut = (retained: number): string | undefined => {
    const kept = keepHeadAndTail(text, retained);
    if (kept === undefined) return undefined;
    return (
      `${kept.head}\n` +
      `${marker(kept.elidedBytes, kept.elidedLines, originalBytes, capBytes, toolName)}\n` +
      kept.tail
    );
  };
  // The marker's own length depends on the counts it states, so it cannot be
  // subtracted up front: search for the largest kept slice that fits with it.
  // Deterministic and bounded, even for very large results.
  let low = 0;
  let high = Math.max(0, budget);
  let best: string | undefined;
  while (low <= high) {
    const retained = Math.floor((low + high) / 2);
    const candidate = cut(retained);
    if (candidate !== undefined && utf8Bytes(candidate) <= budget) {
      best = candidate;
      low = retained + 1;
    } else {
      high = retained - 1;
    }
  }
  // No room even for the marker and nothing else: the marker alone still
  // says what happened and how to get the text.
  return best ?? cut(0) ?? text;
}

/**
 * Cut one serialized tool message to `capBytes`. Undefined when it already
 * fits, or when it is not the JSON outcomeForModel writes — a message the host
 * did not serialize is not the host's to reshape.
 *
 * Pure: the live loop and replay both call it, and a resumed chat must
 * rebuild the bytes the provider received.
 */
export function capToolMessage(
  content: string,
  capBytes: number,
  toolName: string | undefined,
): CappedToolMessage | undefined {
  const originalBytes = utf8Bytes(content);
  if (originalBytes <= capBytes) return undefined;
  let parsed: SerializedOutcome;
  try {
    const value: unknown = JSON.parse(content);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    parsed = value as SerializedOutcome;
  } catch {
    return undefined;
  }
  const output = typeof parsed.output === "string" ? parsed.output : "";
  // An error message is normally a line. One that is not gets a quarter of
  // the ceiling, so the output below it still has room for evidence.
  const errorMessage = typeof parsed.error?.message === "string" ? parsed.error.message : undefined;
  const errorBudget = Math.floor(capBytes / 4);
  const error =
    parsed.error !== undefined && errorMessage !== undefined && utf8Bytes(errorMessage) > errorBudget
      ? {
          ...parsed.error,
          message: cutMiddle(errorMessage, errorBudget, originalBytes, capBytes, toolName),
        }
      : parsed.error;
  const serialize = (text: string): string =>
    JSON.stringify({ ...parsed, output: text, ...(error === undefined ? {} : { error }) });

  // JSON escaping makes the serialized output longer than its text by an
  // amount that depends on the text: the budget is scaled by what the last
  // attempt actually took until the message fits.
  const envelopeBytes = utf8Bytes(serialize(""));
  let budget = capBytes - envelopeBytes;
  let capped = serialize(cutMiddle(output, budget, originalBytes, capBytes, toolName));
  for (let attempt = 0; attempt < 40 && utf8Bytes(capped) > capBytes && budget > 0; attempt += 1) {
    const taken = utf8Bytes(capped) - envelopeBytes;
    budget = Math.max(0, Math.floor((budget * (capBytes - envelopeBytes)) / taken) - 8);
    capped = serialize(cutMiddle(output, budget, originalBytes, capBytes, toolName));
  }
  const cappedBytes = utf8Bytes(capped);
  // A cut that saves nothing is not worth a different message.
  if (cappedBytes >= originalBytes) return undefined;
  return { content: capped, originalBytes, cappedBytes };
}
