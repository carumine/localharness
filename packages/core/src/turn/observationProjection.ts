/**
 * Deterministic projection of heavy tool observations (P2).
 *
 * ## Where the compaction happens, and why it must be here
 *
 * An A/B run on transaction receipts measured what retroactive
 * compaction costs: rewriting old, already-cached exchanges reclaimed 13,789
 * provider bytes and forced roughly 34,112 tokens of re-prefill, because the
 * reusable prefix that carried a ~95% cache hit was destroyed to free window
 * space nothing needed. The verdict was REJECT, and the lesson is narrow and
 * reusable: a projection that touches text the provider has ALREADY seen pays
 * for its savings with prefill.
 *
 * This module therefore projects at FIRST EMISSION only. The compact form is
 * the one that enters the provider history in the first place, so the prefix
 * is never rewritten, the KV cache is never invalidated, and the saving is
 * paid once — in tokens that are never sent rather than tokens sent twice.
 * The canonical transcript keeps the complete outcome: `tool_call_finished`
 * stores what the tool actually produced, and only the message pushed into
 * chat history is narrowed.
 *
 * ## What is never projected
 *
 * - Failed and cancelled outcomes. Error evidence is the most expensive thing
 *   to lose and the cheapest thing to keep; it also makes the "never compact a
 *   failed batch" rule structural rather than a condition somebody must
 *   remember to check.
 * - `system` and `notice` observations. Those are the HOST speaking:
 *   anchors for the next edit, digests, relaxed-match repairs,
 *   advisories. They are short, they are the only record that the host changed
 *   what the model asked for, and eliding an anchor would directly break the
 *   following patch. Only `stdout`/`stderr` — the process's own bytes — can be
 *   projected.
 * - Any tool without an explicit budget. There is no implicit default: turning
 *   the projection on for `read_file` must not silently reshape `run_command`.
 * - `changedPaths` and `verification`, which never travel through here.
 *
 * ## What the model is told
 *
 * The kept head and tail are verbatim, and the marker between them states the
 * exact number of elided bytes and lines plus how to get them back. The
 * retrieval hint is per tool and deliberately honest: `read_file` can be
 * re-read at an exact line range, while a `run_command` middle is gone from
 * the provider history and can only be re-obtained by running a narrower
 * command. A pointer promising recoverable content the provider cannot reach
 * would be worse than the truncation it replaces.
 */

import type { Observation, ToolOutcome } from "@localharness/protocol";
import { utf8Bytes } from "../bytes.js";
import { ConfigError } from "../config/primitives.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Provider-visible ceilings for tool observation text, in UTF-8 bytes, keyed
 * by tool name. A tool absent from the map keeps its output verbatim.
 */
export interface ObservationProjectionPolicy {
  budgetsByTool: Readonly<Record<string, number>>;
}

/** What one projection actually did, for the transcript event and the ledger. */
export interface ObservationProjectionResult {
  /** Observation messages in original order; only projected ones differ. */
  messages: readonly string[];
  /** UTF-8 bytes of the original messages. */
  originalBytes: number;
  /** UTF-8 bytes of the messages as the provider will see them. */
  projectedBytes: number;
  /** originalBytes - projectedBytes; always > 0 when a result is returned. */
  reclaimedBytes: number;
  /** Lines dropped from the middle, summed over projected observations. */
  elidedLines: number;
  /**
   * Which streams were narrowed, in first-appearance order. Only the process's
   * own output can appear here — the type says so, because "the host's words
   * are never compacted" is the invariant this module exists to keep.
   */
  sources: readonly ProjectableSource[];
}

/** The observation sources a projection may touch. */
export type ProjectableSource = Extract<
  Observation["source"],
  "stdout" | "stderr"
>;

/**
 * The lowest budget that still leaves a usable head and tail around the
 * marker. Below this the projection would be all marker and no evidence, so
 * configuration refuses the value instead of producing a useless message.
 */
export const MINIMUM_OBSERVATION_BUDGET_BYTES = 512;

/**
 * How the budget is split. The tail is the larger share on purpose: a build
 * log, a test run and a stack trace all put the actionable line last, and the
 * head is kept only so the model can still see what it started.
 */
const HEAD_SHARE = 0.3;

/** Refuse destructive churn for a negligible provider saving. */
const MINIMUM_RECLAIM_SHARE = 0.05;

/**
 * Per-tool retrieval routes. Each one names an action the model can actually
 * take; a tool with no honest route says so rather than implying one exists.
 */
const RETRIEVAL_HINTS: Readonly<Record<string, string>> = {
  read_file:
    "re-read the missing region with read_file using start_line/end_line",
  search_text: "re-run search_text with a narrower pattern or path",
  run_command:
    "the elided middle is not stored: re-run with a narrower command if it is needed",
};

const DEFAULT_HINT = "the elided middle is not stored in the provider history";

/**
 * Refuse a budget that names a tool the host does not register.
 *
 * A misspelled budget is inert: it changes nothing the model can do, which is
 * exactly why it has to fail loudly. Its silent effect is that the saving
 * never happens, and the measurement that follows would report "the
 * projection does not help" about a typo. Called once, when the orchestrator
 * is built, where the live catalog is known.
 *
 * @throws ConfigError when a budget names a tool that is not registered.
 */
export function assertProjectableTools(
  policy: ObservationProjectionPolicy | undefined,
  catalogNames: Iterable<string>,
): void {
  if (policy === undefined) return;
  const catalog = new Set(catalogNames);
  const entries = Object.entries(policy.budgetsByTool);
  if (entries.length === 0) {
    throw new ConfigError("agent.observationProjection.tools must not be empty");
  }
  for (const [name, budget] of entries) {
    if (name.trim() === "") {
      throw new ConfigError(
        "agent.observationProjection.tools keys must be non-empty tool names",
      );
    }
    if (
      typeof budget !== "number" ||
      !Number.isInteger(budget) ||
      budget < MINIMUM_OBSERVATION_BUDGET_BYTES
    ) {
      throw new ConfigError(
        `agent.observationProjection.tools.${name} must be an integer >= ${MINIMUM_OBSERVATION_BUDGET_BYTES}`,
      );
    }
    if (!catalog.has(name)) {
      throw new ConfigError(
        `agent.observationProjection.tools names "${name}", which is not in the tool catalog`,
      );
    }
  }
}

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
 * left out. The single cut every host-side narrowing of a tool result uses,
 * so a projected observation and a capped result read the same way.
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

/**
 * Project one observation message. Returns undefined when the text fits the
 * budget, or when the projection would not be strictly shorter than what it
 * replaces — the marker itself costs bytes, so a "compaction" that grows the
 * message is refused here instead of being discovered in the ledger later.
 */
export function projectObservationMessage(
  text: string,
  budgetBytes: number,
  toolName: string | undefined,
): string | undefined {
  const originalBytes = utf8Bytes(text);
  if (originalBytes <= budgetBytes) return undefined;
  const hint =
    (toolName === undefined ? undefined : RETRIEVAL_HINTS[toolName]) ??
    DEFAULT_HINT;

  const candidate = (retainedBudget: number): string | undefined => {
    const kept = keepHeadAndTail(text, retainedBudget);
    if (kept === undefined) return undefined;
    const { head, tail, elidedBytes, elidedLines } = kept;
    const marker =
      `[... localharness elided ${elidedBytes} bytes (${elidedLines} lines) ` +
      `between the kept head and tail; ${hint}]`;
    return `${head}\n${marker}\n${tail}`;
  };

  // `budgetBytes` is a real provider-visible ceiling, marker included. Find
  // the largest retained slice that fits instead of treating the marker as
  // free overhead. Binary search is deterministic and bounded even for very
  // large observations.
  let low = 0;
  let high = budgetBytes;
  let best: string | undefined;
  while (low <= high) {
    const retained = Math.floor((low + high) / 2);
    const projected = candidate(retained);
    if (
      projected !== undefined &&
      utf8Bytes(projected) <= budgetBytes &&
      utf8Bytes(projected) <= originalBytes * (1 - MINIMUM_RECLAIM_SHARE)
    ) {
      best = projected;
      low = retained + 1;
    } else {
      high = retained - 1;
    }
  }
  return best;
}

/**
 * Project the observations of one outcome, or return undefined when nothing
 * changed. Purity matters more than convenience here: the live loop and
 * transcript replay both call this, and a resumed chat must rebuild the exact
 * bytes the provider originally received.
 */
export function projectObservations(
  outcome: ToolOutcome,
  toolName: string | undefined,
  policy: ObservationProjectionPolicy | undefined,
): ObservationProjectionResult | undefined {
  if (policy === undefined || toolName === undefined) return undefined;
  // Only a verified success is compacted. A failure or a cancellation is the
  // evidence the next step is built on, so a batch that failed keeps every
  // byte by construction rather than by a rule somebody has to apply.
  if (outcome.status !== "succeeded") return undefined;
  const budget = policy.budgetsByTool[toolName];
  if (budget === undefined) return undefined;

  const messages: string[] = [];
  const sources: ProjectableSource[] = [];
  let originalBytes = 0;
  let projectedBytes = 0;
  let elidedLines = 0;
  let changed = false;
  for (const observation of outcome.observations) {
    const original = observation.message;
    const source = observation.source;
    originalBytes += utf8Bytes(original);
    const keepVerbatim = (): void => {
      messages.push(original);
      projectedBytes += utf8Bytes(original);
    };
    // The host's own words — anchors, digests, declared repairs — are never
    // compacted, so anything that is not process output leaves here.
    if (source !== "stdout" && source !== "stderr") {
      keepVerbatim();
      continue;
    }
    const projected = projectObservationMessage(original, budget, toolName);
    if (projected === undefined) {
      keepVerbatim();
      continue;
    }
    changed = true;
    if (!sources.includes(source)) sources.push(source);
    // The marker replaces the elided run and adds one line of its own, so the
    // dropped-line count is the difference minus that line.
    elidedLines += Math.max(
      0,
      countLines(original) - countLines(projected) + 1,
    );
    messages.push(projected);
    projectedBytes += utf8Bytes(projected);
  }
  if (!changed) return undefined;
  return {
    messages,
    originalBytes,
    projectedBytes,
    reclaimedBytes: originalBytes - projectedBytes,
    elidedLines,
    sources,
  };
}
