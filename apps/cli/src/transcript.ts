/**
 * `localharness transcript` — reading a run's own record, and nothing else.
 *
 * Audit replay is the only replay this command performs: it decodes a
 * RunEventV1 JSONL file, checks the schema and the lifecycle, and re-emits a
 * canonical form. It never calls the model, never runs a tool, never touches
 * the workspace. That restraint is the whole point — evidence you have to
 * execute in order to read is not evidence.
 *
 * The other two things called "replay" elsewhere are deliberately not here:
 * execution replay (re-running the model and the tools, which is not
 * deterministic and is out of scope for this release) and conversational
 * resume (rebuilding provider-facing history from the internal transcript,
 * which the interactive CLI and VS Code already do).
 */

import { resolve } from "node:path";
import { stderr, stdout } from "node:process";
import {
  canonicalRunTranscript,
  parseRunJsonl,
  RunContractValidationError,
  validateRunTranscript,
  type RunEventV1,
} from "@localharness/protocol";
import { createChatStorage, type ChatStorage } from "@localharness/tools-node";
import type { TranscriptOptions } from "./options.js";

/** Exit codes for the read-only transcript commands. */
export const TRANSCRIPT_EXIT = {
  /** The file is a valid transcript (complete, or incomplete when allowed). */
  valid: 0,
  /** The file was read but is not a valid transcript. */
  invalid: 1,
  /** The file could not be read at all: nothing was verified. */
  unreadable: 2,
} as const;

interface TranscriptReport {
  path: string;
  events: RunEventV1[];
  /** False when the stream carries no run_finished: crash evidence. */
  complete: boolean;
}

/**
 * Parse and validate, tolerating a missing run_finished so the caller can tell
 * a crashed run from a corrupt one. Everything else still has to hold: a
 * killed process leaves a short transcript, not an inconsistent one.
 */
function read(path: string, text: string): TranscriptReport {
  const events = parseRunJsonl(text);
  const complete = events.at(-1)?.type === "run_finished";
  return { path, events, complete };
}

function summarize(report: TranscriptReport): string {
  const first = report.events[0];
  const last = report.events.at(-1);
  const runId = first?.runId ?? "unknown";
  const lines = [
    `transcript: ${report.path}`,
    `runId: ${runId}`,
    `events: ${report.events.length}`,
  ];
  if (report.complete && last?.type === "run_finished") {
    lines.push(
      `state: complete`,
      `outcome: ${last.outcome} (${last.reason}), exit code ${last.exitCode}`,
    );
  } else {
    // Say what this is, in the words a reader needs: the run did not close.
    // The mutation journal, not this file, is what recovers the workspace.
    lines.push(
      `state: incomplete — the run never wrote run_finished`,
      `this is crash evidence: the process died or was killed mid-run`,
      `workspace recovery runs from the mutation journal, not from this file`,
    );
  }
  const mutations = report.events.filter((event) => event.type === "mutation_applied");
  const unresolved = mutations.filter(
    (applied) =>
      !report.events.some(
        (event) =>
          (event.type === "mutation_verified" || event.type === "rollback_finished") &&
          event.transactionId === applied.transactionId,
      ),
  );
  if (unresolved.length > 0) {
    lines.push(
      `unresolved mutations: ${unresolved.map((event) => event.transactionId).join(", ")}`,
    );
  }
  return lines.join("\n");
}

/**
 * Run one transcript subcommand. Returns the process exit code; nothing here
 * writes to the filesystem or starts a process.
 */
export async function runTranscriptCommand(
  options: TranscriptOptions,
  storage: ChatStorage = createChatStorage(),
): Promise<number> {
  const path = resolve(options.input);
  let text: string;
  try {
    text = await storage.readRunText(path);
  } catch (error) {
    stderr.write(`cannot read transcript ${path}: ${String(error)}\n`);
    return TRANSCRIPT_EXIT.unreadable;
  }

  let report: TranscriptReport;
  try {
    report = read(path, text);
  } catch (error) {
    const where =
      error instanceof RunContractValidationError && error.line !== undefined
        ? ` (line ${error.line})`
        : "";
    stderr.write(`invalid transcript${where}: ${error instanceof Error ? error.message : String(error)}\n`);
    return TRANSCRIPT_EXIT.invalid;
  }

  if (options.subcommand === "validate") {
    if (options.requireFinished && !report.complete) {
      stderr.write(`${summarize(report)}\n`);
      stderr.write("--require-finished was given and this run never finished\n");
      return TRANSCRIPT_EXIT.invalid;
    }
    stdout.write(`${summarize(report)}\n`);
    return TRANSCRIPT_EXIT.valid;
  }

  // replay re-emits what the file holds, including a short stream from a run
  // that was killed: withholding it would hide exactly what an investigation
  // came to read. The lifecycle rules have already been applied by `read`.
  validateRunTranscript(report.events);
  if (options.format === "canonical") {
    stdout.write(`${canonicalRunTranscript(report.events)}\n`);
    return TRANSCRIPT_EXIT.valid;
  }
  for (const event of report.events) stdout.write(`${JSON.stringify(event)}\n`);
  return TRANSCRIPT_EXIT.valid;
}
