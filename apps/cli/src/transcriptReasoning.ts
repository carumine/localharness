/**
 * `localharness transcript reasoning` — the model's reasoning next to what it
 * then did, generation by generation, for failure analysis.
 *
 * It reads either record a run leaves: the chat transcript (the interactive
 * hosts, the benchmark's per-task `transcript.jsonl`) or the RunEventV1
 * contract (`localharness run --transcript`). Reasoning is there only when the
 * profile had `transcripts.reasoning: true`; without it the command still
 * lists the actions, and says why the reasoning is missing.
 *
 * Read-only like the rest of `transcript`: no model, no tool, no workspace.
 * A torn line (a run killed mid-write) is skipped and counted, not fatal: the
 * crashed runs are the ones an analysis most wants to read.
 */

import { resolve } from "node:path";
import type { TranscriptOptions } from "./options.js";

/** One tool call of a generation, with what became of it. */
export interface ReasoningAction {
  callId: string;
  tool: string;
  arguments: unknown;
  /** Policy ruling, when the host recorded one. */
  policy?: string;
  status?: "succeeded" | "failed" | "cancelled";
  /** Error code and message of a failed or cancelled call. */
  error?: string;
}

/** One generation: what the model thought, said and asked for. */
export interface ReasoningStep {
  generation: number;
  reasoning?: {
    text: string;
    originalBytes: number;
    truncated: boolean;
    redactions: number;
  };
  /** The visible answer of the generation, when it had one. */
  text?: string;
  actions: ReasoningAction[];
}

export interface ReasoningReport {
  /** Which record the file is. */
  source: "chat" | "run";
  /** User messages, in order: the task and any follow-ups. */
  prompts: string[];
  steps: ReasoningStep[];
  /** How the turn or run ended, when the record says so. */
  stop?: string;
  /** Lines that were not JSON objects (a torn tail). */
  skippedLines: number;
}

type AnyRecord = Record<string, unknown>;

const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const num = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

/** The generation number a RunEventV1 `generationId` names. */
function generationOf(id: unknown): number | undefined {
  const match = /^generation-(\d+)$/u.exec(str(id) ?? "");
  return match ? Number(match[1]) : undefined;
}

/** Decode JSONL leniently; the caller reports how many lines were skipped. */
export function parseRecordLines(text: string): { events: AnyRecord[]; skipped: number } {
  const events: AnyRecord[] = [];
  let skipped = 0;
  for (const line of text.split(/\r?\n/u)) {
    if (line.trim() === "") continue;
    try {
      const value = JSON.parse(line) as unknown;
      if (value !== null && typeof value === "object" && !Array.isArray(value)) events.push(value as AnyRecord);
      else skipped += 1;
    } catch {
      skipped += 1;
    }
  }
  return { events, skipped };
}

/**
 * Pair each generation's reasoning with its answer and tool calls.
 *
 * In both records a generation's answer is written before its metrics, and
 * its tool calls after them. The chat transcript opens every generation with
 * `context_accounting`; the run contract does not, so an answer that arrives
 * with no generation open waits for the next metrics event, which is its own.
 */
export function reasoningPairs(events: readonly AnyRecord[], skippedLines = 0): ReasoningReport {
  const source: ReasoningReport["source"] = events.some(
    (event) => event.schemaVersion !== undefined && event.runId !== undefined,
  )
    ? "run"
    : "chat";
  const prompts: string[] = [];
  const steps = new Map<number, ReasoningStep>();
  const measured = new Set<number>();
  const calls = new Map<string, ReasoningAction>();
  let current: number | undefined;
  let pendingText: string[] = [];
  let stop: string | undefined;

  const step = (generation: number): ReasoningStep => {
    let entry = steps.get(generation);
    if (!entry) {
      entry = { generation, actions: [] };
      steps.set(generation, entry);
    }
    return entry;
  };
  const addText = (entry: ReasoningStep, text: string): void => {
    entry.text = entry.text === undefined ? text : `${entry.text}\n${text}`;
  };
  const open = (generation: number): void => {
    current = generation;
    const entry = step(generation);
    for (const text of pendingText) addText(entry, text);
    pendingText = [];
  };
  const answer = (text: string): void => {
    if (current !== undefined && !measured.has(current)) addText(step(current), text);
    else pendingText.push(text);
  };
  const metrics = (generation: number): void => {
    open(generation);
    measured.add(generation);
  };
  const propose = (generation: number | undefined, callId: string, tool: string, args: unknown): void => {
    const action: ReasoningAction = { callId, tool, arguments: args };
    step(generation ?? current ?? 0).actions.push(action);
    // Providers number calls per generation; the newest proposal owns the id.
    calls.set(callId, action);
  };
  const finish = (callId: string, outcome: unknown): void => {
    const action = calls.get(callId);
    if (!action || outcome === null || typeof outcome !== "object") return;
    const record = outcome as AnyRecord;
    const status = str(record.status);
    if (status === "succeeded" || status === "failed" || status === "cancelled") action.status = status;
    const error = record.error as AnyRecord | undefined;
    if (error && typeof error === "object") {
      const code = str(error.code) ?? "";
      const message = str(error.message) ?? "";
      action.error = `${code}${code && message ? ": " : ""}${message}`;
    }
  };

  for (const event of events) {
    const type = str(event.type);
    if (source === "chat") {
      switch (type) {
        case "user_message":
          prompts.push(str(event.text) ?? "");
          current = undefined;
          break;
        case "context_accounting": {
          const generation = num(event.generation);
          if (generation !== undefined) open(generation);
          break;
        }
        case "assistant_reasoning": {
          const generation = num(event.generation);
          if (generation === undefined) break;
          open(generation);
          step(generation).reasoning = {
            text: str(event.text) ?? "",
            originalBytes: num(event.originalBytes) ?? 0,
            truncated: event.truncated === true,
            redactions: num(event.redactions) ?? 0,
          };
          break;
        }
        case "assistant_text":
          answer(str(event.text) ?? "");
          break;
        case "generation_metrics": {
          const generation = num(event.generation);
          if (generation !== undefined) metrics(generation);
          break;
        }
        case "tool_call_proposed": {
          const request = (event.request ?? {}) as AnyRecord;
          propose(undefined, str(request.callId) ?? "?", str(request.name) ?? "?", request.arguments);
          break;
        }
        case "tool_call_policy": {
          const action = calls.get(str(event.callId) ?? "");
          const decision = (event.decision ?? {}) as AnyRecord;
          if (action) action.policy = str(decision.ruling);
          break;
        }
        case "tool_call_finished":
          finish(str(event.callId) ?? "", event.outcome);
          break;
        case "turn_stopped": {
          const reason = str(event.reason) ?? "unknown";
          const detail = str(event.detail);
          stop = detail ? `${reason}: ${detail}` : reason;
          break;
        }
        default:
          break;
      }
      continue;
    }
    switch (type) {
      case "message":
        if (event.role === "user") {
          prompts.push(str(event.text) ?? "");
          current = undefined;
        } else if (event.role === "assistant") answer(str(event.text) ?? "");
        break;
      case "reasoning": {
        const generation = num(event.generation) ?? generationOf(event.generationId);
        if (generation === undefined) break;
        open(generation);
        step(generation).reasoning = {
          text: str(event.text) ?? "",
          originalBytes: num(event.originalBytes) ?? 0,
          truncated: event.truncated === true,
          redactions: num(event.redactions) ?? 0,
        };
        break;
      }
      case "generation_metrics": {
        const generation = num(event.generation) ?? generationOf(event.generationId);
        if (generation !== undefined) metrics(generation);
        break;
      }
      case "tool_proposed":
        propose(generationOf(event.generationId), str(event.callId) ?? "?", str(event.tool) ?? "?", event.arguments);
        break;
      case "tool_policy": {
        const action = calls.get(str(event.callId) ?? "");
        if (action) action.policy = str(event.ruling);
        break;
      }
      case "tool_finished":
        finish(str(event.callId) ?? "", event.outcome);
        break;
      case "run_finished":
        stop = `${str(event.outcome) ?? "unknown"}: ${str(event.reason) ?? ""}`;
        break;
      default:
        break;
    }
  }
  // An answer with no metrics after it (a provider that reports none) still
  // belongs to the last generation rather than to nothing.
  if (pendingText.length > 0) {
    const entry = step(current ?? 0);
    for (const text of pendingText) addText(entry, text);
  }
  return {
    source,
    prompts,
    steps: [...steps.values()]
      .filter((entry) => entry.reasoning !== undefined || entry.text !== undefined || entry.actions.length > 0)
      .sort((left, right) => left.generation - right.generation),
    ...(stop === undefined ? {} : { stop }),
    skippedLines,
  };
}

/** Arguments on one line, bounded: the reader wants the gist, the file has the rest. */
function compactArguments(args: unknown, limit = 300): string {
  let text: string;
  try {
    text = JSON.stringify(args ?? {});
  } catch {
    text = String(args);
  }
  return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

function indent(text: string): string {
  return text
    .split("\n")
    .map((line) => `  ${line}`)
    .join("\n");
}

/** The human-readable form: one block per generation. */
export function formatReasoningText(report: ReasoningReport, path: string): string {
  const withReasoning = report.steps.filter((entry) => entry.reasoning !== undefined).length;
  const lines = [
    `transcript: ${path} (${report.source === "run" ? "run contract" : "chat transcript"})`,
    `generations: ${report.steps.length}, with reasoning: ${withReasoning}`,
  ];
  if (report.skippedLines > 0) lines.push(`skipped lines: ${report.skippedLines} (not JSON: a torn tail?)`);
  for (const [index, prompt] of report.prompts.entries()) {
    lines.push("", index === 0 ? "task:" : "follow-up:", indent(prompt));
  }
  for (const entry of report.steps) {
    lines.push("", `── generation ${entry.generation} ──`);
    if (entry.reasoning) {
      const notes = [
        `${entry.reasoning.originalBytes} bytes`,
        ...(entry.reasoning.truncated ? ["cut"] : []),
        ...(entry.reasoning.redactions > 0 ? [`${entry.reasoning.redactions} masked`] : []),
      ];
      lines.push(`reasoning (${notes.join(", ")}):`, indent(entry.reasoning.text));
    } else {
      lines.push("reasoning: none recorded");
    }
    if (entry.text !== undefined) lines.push("answer:", indent(entry.text));
    for (const action of entry.actions) {
      const result =
        action.policy === "denied"
          ? "denied"
          : action.status === undefined
            ? "no result"
            : action.error
              ? `${action.status}: ${action.error.split("\n")[0]}`
              : action.status;
      lines.push(`action: ${action.tool} ${compactArguments(action.arguments)} -> ${result}`);
    }
  }
  if (report.stop !== undefined) lines.push("", `stop: ${report.stop}`);
  return `${lines.join("\n")}\n`;
}

/** The machine form: a header line, one line per generation, a closing line. */
export function formatReasoningJsonl(report: ReasoningReport, path: string): string {
  const lines: unknown[] = [
    { kind: "transcript", path, source: report.source, prompts: report.prompts, skippedLines: report.skippedLines },
    ...report.steps.map((entry) => ({ kind: "generation", ...entry })),
    { kind: "end", ...(report.stop === undefined ? {} : { stop: report.stop }) },
  ];
  return lines.map((line) => `${JSON.stringify(line)}\n`).join("");
}

/** Output sinks and the decrypting reader, injected so tests need no files of their own. */
export interface ReasoningCommandIo {
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
  /** The plain JSONL of the file, or the exit code of a failure already reported. */
  read(path: string): Promise<string | number>;
}

/** Run `transcript reasoning`. Exit 0 read, 1 not a transcript, 2 unreadable. */
export async function runTranscriptReasoning(
  options: Pick<TranscriptOptions, "input" | "format">,
  io: ReasoningCommandIo,
): Promise<number> {
  const path = resolve(options.input);
  const text = await io.read(path);
  if (typeof text === "number") return text;
  const { events, skipped } = parseRecordLines(text);
  if (events.length === 0) {
    io.stderr.write(`${path}: no transcript events in this file\n`);
    return 1;
  }
  const report = reasoningPairs(events, skipped);
  if (!report.steps.some((entry) => entry.reasoning !== undefined)) {
    io.stderr.write(
      "no reasoning recorded in this file: the profile that produced it did not have transcripts.reasoning: true " +
        "(or the model sent none); the actions are listed anyway\n",
    );
  }
  io.stdout.write(options.format === "jsonl" ? formatReasoningJsonl(report, path) : formatReasoningText(report, path));
  return 0;
}
