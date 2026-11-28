/**
 * The host-owned process registry. Processes survive chat switches in the
 * extension and die with the session in the CLI: closeAll() reuses the same
 * taskkill-tree discipline as run_command.
 *
 * The guarantee is bounded, and the bound is worth stating because the code
 * used to claim more than it delivers ("never orphaned"). closeAll() covers an
 * ORDERLY shutdown. A host killed outright — SIGKILL, a crashed editor, a
 * machine powering off — runs no cleanup at all, and what becomes of its
 * children is then the platform's decision, not this registry's: there is no
 * journal of pids here and nothing reaps them on the next start, unlike patch
 * journals. tests/failpoint.test.ts keeps the case visible. Background
 * processes are opt-in and off by default, which is why this is a declared
 * limit rather than an open defect.
 */

import type { ChildProcess } from "node:child_process";
import {
  rejectSshCommand,
  sanitizedChildEnv,
  ToolArgumentError,
  usesSshTransport,
} from "../../common.js";
import { killTree, type ShellIdentity } from "../runCommand.js";
import { RingLog } from "./ringLog.js";
import { spawnToolProcess } from "./spawnToolProcess.js";

/** Live processes per manager; a fifth start must stop one first. */
export const MAX_LIVE_PROCESSES = 4;
/** How long stop_process waits for the tree to die before reporting failure. */
export const STOP_WAIT_MS = 5_000;
/** How much of a command line identifies a process in a host notice. */
const UNOBSERVED_COMMAND_CHARS = 160;
/** Live-output sink pacing, mirroring the MCP progress ticker. */
const OUTPUT_EVENT_THROTTLE_MS = 100;
const OUTPUT_EVENT_MAX_CHARS = 160;

/**
 * One throttled line of live process output, for transient host UI only. The
 * authoritative output stays in the ring buffers and reaches the model through
 * the tools; dropping ticker lines is expected and never loses data.
 */
export interface ProcessOutputEvent {
  id: string;
  stream: "stdout" | "stderr";
  /** Most recent non-empty line, bounded. */
  text: string;
}

export interface BackgroundProcessOptions {
  /** Live output ticker for host UIs (throttled, bounded, best-effort). */
  onOutput?: (event: ProcessOutputEvent) => void;
  /** Explicit profile opt-in for SSH/SCP/SFTP transports. */
  allowSsh?: boolean;
}

export interface ManagedProcess {
  id: string;
  command: string;
  pid: number | undefined;
  child: ChildProcess;
  stdout: RingLog;
  stderr: RingLog;
  stdoutCursor: number;
  stderrCursor: number;
  /** Set exactly once by the close event; undefined means still running. */
  exit: { code: number | null } | undefined;
  startedAtIso: string;
  /** Epoch ms of the last chunk on either stream; drives idle detection. */
  lastOutputAtMs: number;
  /** Last live-ticker emission, for throttling. */
  lastTickerAtMs: number;
  /** Waiters woken by output or by exit (see await_process_output). */
  waiters: Set<() => void>;
  /**
   * The model looked at this process after starting it: read it, awaited it
   * or stopped it. False means nothing it says about the run was observed.
   */
  observed: boolean;
  /** The model was already told, once, that it never looked. */
  unobservedReported: boolean;
}

/** Subscribe to output/exit activity; returns an idempotent unsubscribe. */
export function onActivity(managed: ManagedProcess, listener: () => void): () => void {
  managed.waiters.add(listener);
  return () => {
    managed.waiters.delete(listener);
  };
}

export class BackgroundProcessManager {
  private readonly processes = new Map<string, ManagedProcess>();
  private nextId = 1;
  private closed = false;

  constructor(private readonly options: BackgroundProcessOptions = {}) {}

  /** Spawn under the given shell; the caller has already confined cwd. */
  start(
    shell: ShellIdentity,
    command: string,
    cwd: string,
    options: { allowSsh?: boolean } = {},
  ): ManagedProcess {
    if (this.closed) {
      throw new ToolArgumentError("SESSION_CLOSED", "the session is shutting down");
    }
    const allowSsh = options.allowSsh ?? this.options.allowSsh;
    rejectSshCommand(command, [], { allowSsh });
    const live = [...this.processes.values()].filter((p) => p.exit === undefined);
    if (live.length >= MAX_LIVE_PROCESSES) {
      throw new ToolArgumentError(
        "TOO_MANY_PROCESSES",
        `${MAX_LIVE_PROCESSES} background processes are already running; stop one first (ids: ${live
          .map((p) => p.id)
          .join(", ")})`,
      );
    }
    const child = spawnToolProcess(shell.command, [...shell.args, command], {
      cwd,
      env: sanitizedChildEnv(),
      windowsHide: true,
      processGroup: true,
      ...(allowSsh === true && usesSshTransport(command)
        ? { network: "online" as const }
        : {}),
    });
    // Background processes get no interactive input either.
    child.stdin?.end();
    const managed: ManagedProcess = {
      id: `proc-${this.nextId++}`,
      command,
      pid: child.pid,
      child,
      stdout: new RingLog(),
      stderr: new RingLog(),
      stdoutCursor: 0,
      stderrCursor: 0,
      exit: undefined,
      startedAtIso: new Date().toISOString(),
      lastOutputAtMs: Date.now(),
      lastTickerAtMs: 0,
      waiters: new Set(),
      observed: false,
      unobservedReported: false,
    };
    child.stdout?.on("data", (d: Buffer) =>
      this.ingest(managed, "stdout", d.toString("utf8")),
    );
    child.stderr?.on("data", (d: Buffer) =>
      this.ingest(managed, "stderr", d.toString("utf8")),
    );
    child.on("error", () => {
      // Spawn failures surface through the immediate exit check in verify;
      // the listener exists so an EPIPE-style async error cannot crash the host.
      if (managed.exit === undefined) managed.exit = { code: null };
      wake(managed);
    });
    child.on("close", (code) => {
      managed.exit = { code };
      wake(managed);
    });
    this.processes.set(managed.id, managed);
    return managed;
  }

  /**
   * Record one chunk, then wake anything watching. Buffering happens first and
   * unconditionally: a throwing UI sink must never cost the model its output.
   */
  private ingest(
    managed: ManagedProcess,
    stream: "stdout" | "stderr",
    chunk: string,
  ): void {
    managed[stream].append(chunk);
    managed.lastOutputAtMs = Date.now();
    this.tick(managed, stream, chunk);
    wake(managed);
  }

  /** Best-effort live ticker: throttled, bounded, and never fatal. */
  private tick(
    managed: ManagedProcess,
    stream: "stdout" | "stderr",
    chunk: string,
  ): void {
    const sink = this.options.onOutput;
    if (!sink) return;
    const now = Date.now();
    if (now - managed.lastTickerAtMs < OUTPUT_EVENT_THROTTLE_MS) return;
    const text = lastNonEmptyLine(chunk);
    if (text === "") return;
    managed.lastTickerAtMs = now;
    try {
      sink({ id: managed.id, stream, text: boundedTail(text, OUTPUT_EVENT_MAX_CHARS) });
    } catch {
      // A host UI listener is decoration; its failure is not the process's.
    }
  }

  get(id: string): ManagedProcess | undefined {
    return this.processes.get(id);
  }

  /** Ids the model may reference, most recent first. */
  describeAll(): string {
    const all = [...this.processes.values()];
    if (all.length === 0) return "none";
    return all
      .map((p) => `${p.id} (${p.exit === undefined ? "running" : "exited"})`)
      .join(", ");
  }

  /**
   * What the model is told before a turn ends with processes it started and
   * never looked at, or undefined when there is none. Each process is
   * reported once: the point is that an answer does not rest on a run nobody
   * read, not to keep a turn open.
   *
   * Seen with a local model: a baseline was started with
   * start_process, never read, and its result — "34 passed" — appeared in the
   * final report as verified. The file it wrote was only complete eight
   * minutes after the claim.
   */
  takeUnobservedNotice(): string | undefined {
    const unobserved = [...this.processes.values()].filter(
      (p) => !p.observed && !p.unobservedReported,
    );
    if (unobserved.length === 0) return undefined;
    for (const managed of unobserved) managed.unobservedReported = true;
    return [
      "[LocalHarness host: background processes whose output was never read]",
      ...unobserved.map(
        (p) => `- ${p.id}, ${statusLine(p)}: ${boundedHead(p.command, UNOBSERVED_COMMAND_CHARS)}`,
      ),
      "You started these with start_process and never called read_process_output or " +
        "await_process_output on them, so nothing about their result has been observed. " +
        "If your answer relies on one, read it now and correct the answer; if it does not, " +
        "say that its result was not checked. A process that is still running keeps running " +
        "after the turn unless you stop it with stop_process.",
    ].join("\n");
  }

  /** Kill one tree and resolve when it is observably dead (bounded). */
  async stop(managed: ManagedProcess): Promise<{ alreadyExited: boolean }> {
    managed.observed = true;
    if (managed.exit !== undefined) return { alreadyExited: true };
    killTree(managed.child);
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, STOP_WAIT_MS);
      managed.child.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
      if (managed.exit !== undefined) {
        clearTimeout(timer);
        resolve();
      }
    });
    return { alreadyExited: false };
  }

  /**
   * Orderly session shutdown: kill every survivor, tree included, so nothing
   * outlives a window that closed normally. It cannot help a host that was
   * killed without running it — see the note at the top of this file.
   */
  async closeAll(): Promise<void> {
    this.closed = true;
    await Promise.allSettled(
      [...this.processes.values()]
        .filter((p) => p.exit === undefined)
        .map((p) => this.stop(p)),
    );
    this.processes.clear();
  }
}

export function statusLine(managed: ManagedProcess): string {
  return managed.exit === undefined
    ? `running (pid ${managed.pid ?? "?"})`
    : `exited with code ${String(managed.exit.code)}`;
}

/** Wake every waiter; the callback list is copied because waiters unsubscribe. */
function wake(managed: ManagedProcess): void {
  for (const listener of [...managed.waiters]) listener();
}

/** Last line with visible content, treating \r progress rewrites as breaks. */
function lastNonEmptyLine(chunk: string): string {
  const lines = chunk.split(/[\r\n]+/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!.trim();
    if (line !== "") return line;
  }
  return "";
}

function boundedTail(text: string, max: number): string {
  return text.length <= max ? text : `…${text.slice(text.length - max + 1)}`;
}

export function boundedHead(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

export function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}
