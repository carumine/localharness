/**
 * Watching a running process, as opposed to polling it. The wait blocks until
 * the host OBSERVES one of four things — the awaited text appeared, the process
 * exited, the output went quiet, or the budget ran out — and always reports
 * which. A wait that gave up is never dressed up as a wait that succeeded.
 */

import { throwIfCancelled, ToolArgumentError } from "../../common.js";
import { RegexLineScanner } from "../../filesystem/regexScan.js";
import { onActivity, type ManagedProcess } from "./manager.js";
import type { RingLog } from "./ringLog.js";

/** Default and hard bounds for one await_process_output call. */
export const DEFAULT_AWAIT_TIMEOUT_MS = 30_000;
export const MIN_AWAIT_TIMEOUT_MS = 100;
/**
 * The longest single wait when the profile states no command ceiling. A wait
 * is never open-ended — the model re-arms the watch instead — but it is no
 * longer held to two minutes whatever was asked: Stop ends a wait within one
 * poll (see watchProcess), so the bound is on an unattended wait, like
 * run_command's, and a host passes `tools.commandTimeouts.maxMs` for it.
 *
 * Seen with a local model: asked for 420,000 and 600,000
 * ms, six waits came back after 120 s as failed. The model wrote its report
 * after two of them, three minutes before the run it was waiting for ended.
 */
export const MAX_AWAIT_TIMEOUT_MS = 120_000;
/** Shortest quiet period that can be asked for. */
const MIN_IDLE_MS = 50;
/** Backstop re-check; the wait is normally woken by output or by exit. */
const AWAIT_POLL_MS = 250;
/** Per-line clamp before matching, mirroring search_text. */
const MAX_LINE_CHARS = 4_096;
/** Matching time granted to one model-supplied regex across a whole wait. */
const AWAIT_REGEX_BUDGET_MS = 2_000;

/** Why one await_process_output call returned; always reported to the model. */
export type AwaitReason = "matched" | "exited" | "idle" | "timeout";

/** Matches a batch of lines, returning each line's first-match offset or -1. */
type LineMatcher = (lines: readonly string[]) => Promise<number[]>;

/** One validated watch request. */
export interface AwaitRequest {
  /** Absent means "just wait for the exit, the quiet, or the timeout". */
  until?: string;
  useRegex: boolean;
  caseSensitive: boolean;
  timeoutMs: number;
  idleMs?: number;
  /** What was asked for, when it was more than one wait may last. */
  cappedFrom?: number;
}

export interface WatchResult {
  reason: AwaitReason;
  matchedLine?: string;
  matchedStream?: "stdout" | "stderr";
  waitedMs: number;
  /** Chars that aged out of the ring mid-wait and could never be matched. */
  unmatchable: number;
}

export function parseAwaitRequest(
  args: Record<string, unknown>,
  /** The longest one wait may last; the built-in bound when the host states none. */
  maxTimeoutMs: number = MAX_AWAIT_TIMEOUT_MS,
): AwaitRequest {
  if (args.until !== undefined && typeof args.until !== "string") {
    throw new ToolArgumentError("INVALID_ARGS", 'argument "until" must be a string');
  }
  const timeoutMs = clampedInteger(
    args.timeout_ms,
    DEFAULT_AWAIT_TIMEOUT_MS,
    MIN_AWAIT_TIMEOUT_MS,
    maxTimeoutMs,
  );
  const asked =
    typeof args.timeout_ms === "number" && Number.isFinite(args.timeout_ms)
      ? Math.round(args.timeout_ms)
      : undefined;
  return {
    ...(typeof args.until === "string" && args.until !== ""
      ? { until: args.until }
      : {}),
    useRegex: args.regex === true,
    caseSensitive: args.case_sensitive === true,
    timeoutMs,
    ...(typeof args.idle_ms === "number"
      ? { idleMs: clampedInteger(args.idle_ms, MIN_IDLE_MS, MIN_IDLE_MS, timeoutMs) }
      : {}),
    ...(asked !== undefined && asked > timeoutMs ? { cappedFrom: asked } : {}),
  };
}

/**
 * Block until one of the four observations happens. The regex matcher runs in
 * the killable worker of search_text, so a backtracking pattern supplied by the
 * model cannot freeze the host while it watches — and the worker is always
 * disposed, including when the wait throws.
 */
export async function watchProcess(
  managed: ManagedProcess,
  request: AwaitRequest,
  signal?: AbortSignal,
): Promise<WatchResult> {
  const { until, useRegex, caseSensitive, timeoutMs, idleMs } = request;
  let scanner: RegexLineScanner | undefined;
  try {
    let match: LineMatcher | undefined;
    if (until !== undefined) {
      if (useRegex) {
        const bound = new RegexLineScanner(
          until,
          awaitRegexFlags(until, caseSensitive),
          AWAIT_REGEX_BUDGET_MS,
        );
        scanner = bound;
        match = (lines) => bound.matchLines(lines);
      } else {
        const needle = caseSensitive ? until : until.toLowerCase();
        match = (lines) =>
          Promise.resolve(
            lines.map((line) =>
              (caseSensitive ? line : line.toLowerCase()).indexOf(needle),
            ),
          );
      }
    }
    const watchers =
      match === undefined
        ? undefined
        : {
            stdout: new StreamWatcher(managed.stdout, managed.stdoutCursor),
            stderr: new StreamWatcher(managed.stderr, managed.stderrCursor),
          };

    let matchedLine: string | undefined;
    let matchedStream: "stdout" | "stderr" | undefined;
    const scanForMatch = async (): Promise<boolean> => {
      if (!watchers || !match) return false;
      for (const stream of ["stdout", "stderr"] as const) {
        const line = await watchers[stream].scan(match);
        if (line !== undefined) {
          matchedLine = line;
          matchedStream = stream;
          return true;
        }
      }
      return false;
    };

    const startedAt = Date.now();
    const deadline = startedAt + timeoutMs;
    let reason: AwaitReason = "timeout";
    for (;;) {
      // Stop ends the WAIT, not the process. A background server or watcher
      // was started to outlive the turn, so killing it here would destroy
      // something the user never asked to stop; the call returns CANCELLED and
      // the process stays tracked, still killable on purpose.
      throwIfCancelled(signal, "the wait for process output");
      if (await scanForMatch()) {
        reason = "matched";
        break;
      }
      if (managed.exit !== undefined) {
        // Output can land between the scan above and this check; a dying
        // process must not take its last line with it unmatched.
        if (await scanForMatch()) {
          reason = "matched";
          break;
        }
        reason = "exited";
        break;
      }
      const now = Date.now();
      // Idle is measured from the later of "last output" and "wait began",
      // so asking for quiet never returns before actually waiting for it.
      const quietFor = now - Math.max(managed.lastOutputAtMs, startedAt);
      if (idleMs !== undefined && quietFor >= idleMs) {
        reason = "idle";
        break;
      }
      const remaining = deadline - now;
      if (remaining <= 0) {
        reason = "timeout";
        break;
      }
      const untilIdle =
        idleMs === undefined ? Number.POSITIVE_INFINITY : idleMs - quietFor;
      await waitForActivity(
        managed,
        Math.max(1, Math.min(remaining, untilIdle, AWAIT_POLL_MS)),
      );
    }

    return {
      reason,
      ...(matchedLine === undefined ? {} : { matchedLine }),
      ...(matchedStream === undefined ? {} : { matchedStream }),
      waitedMs: Date.now() - startedAt,
      unmatchable:
        (watchers?.stdout.dropped ?? 0) + (watchers?.stderr.dropped ?? 0),
    };
  } finally {
    await scanner?.dispose();
  }
}

/** Read an optional integer argument, clamped into a supported range. */
export function clampedInteger(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.round(value), min), max);
}

/**
 * Incremental line matcher over one stream's new output.
 *
 * Complete lines are matched exactly once and retired; the trailing PARTIAL
 * line is deliberately re-matched as it grows, because a server that announces
 * readiness without a trailing newline must still be observed in real time.
 * Re-matching stays bounded: once a partial line grows past the clamp it is
 * retired like any other line.
 */
class StreamWatcher {
  private droppedChars = 0;

  constructor(
    private readonly ring: RingLog,
    private scanFrom: number,
  ) {}

  /** The text this watch could never see, because the ring dropped it. */
  get dropped(): number {
    return this.droppedChars;
  }

  /** Scan everything produced since the last call; resolves to the hit line. */
  async scan(match: LineMatcher): Promise<string | undefined> {
    const { text, from } = this.ring.sliceFrom(this.scanFrom);
    this.droppedChars += from - this.scanFrom;
    this.scanFrom = from;
    if (text === "") return undefined;
    const rawLines = text.split(/\r?\n/);
    const partial = rawLines[rawLines.length - 1]!;
    const lines = rawLines.map((line) =>
      line.length > MAX_LINE_CHARS ? line.slice(0, MAX_LINE_CHARS) : line,
    );
    const offsets = await match(lines);
    const hit = offsets.findIndex((offset) => offset !== -1);
    if (hit !== -1) return lines[hit]!.trim();
    this.scanFrom =
      partial.length >= MAX_LINE_CHARS
        ? from + text.length
        : from + text.length - partial.length;
    return undefined;
  }
}

/** Resolve once the process produces output, exits, or `ms` elapses. */
function waitForActivity(managed: ManagedProcess, ms: number): Promise<void> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let off: (() => void) | undefined;
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      off?.();
      resolve();
    };
    timer = setTimeout(finish, ms);
    off = onActivity(managed, finish);
  });
}

/** Validate a model-supplied pattern on the host thread before it reaches the worker. */
function awaitRegexFlags(pattern: string, caseSensitive: boolean): string {
  const flags = caseSensitive ? "" : "i";
  try {
    new RegExp(pattern, flags);
  } catch (error) {
    throw new ToolArgumentError(
      "INVALID_ARGS",
      `argument "until" is not a valid regular expression: ${String(error)}`,
    );
  }
  return flags;
}
