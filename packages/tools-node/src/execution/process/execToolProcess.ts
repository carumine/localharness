/**
 * `execFile` for tool processes — through the supervisor, not around it.
 *
 * Two tools still launched their processes with `node:child_process.execFile`:
 * `run_tests` and every Git read. Both are convenient — collect the output,
 * hand back an exit code — and both bypassed the restricted token, the Job
 * Object and the network rules that `run_command` has been subject to for a
 * while. A process policy one tool can step around is not a policy.
 *
 * This is the same convenience, built on `spawnToolProcess`. It keeps what
 * made execFile pleasant to call (a promise, captured output, an exit code)
 * and adds what execFile never had here: an output cap enforced as bytes
 * arrive rather than after the fact, a timeout that kills the whole process
 * tree, an AbortSignal that does the same, and the isolation the process
 * actually ran under reported back so a caller can record it instead of
 * assuming it.
 */

import type { ChildProcess } from "node:child_process";
import { sanitizedChildEnv, sshBlockReason, usesSshTransport } from "../../common.js";
import {
  currentProcessIsolation,
  spawnToolProcess,
  type ProcessIsolationDescriptor,
  type ToolProcessNetwork,
} from "./spawnToolProcess.js";

export interface ExecToolProcessOptions {
  cwd: string;
  /** Kill the tree after this long. */
  timeoutMs: number;
  /** Cap per stream; further output is counted and dropped, never buffered. */
  maxOutputChars: number;
  /** Cancellation from the host: kills the tree exactly like the timeout. */
  signal?: AbortSignal;
  /**
   * Narrow, trusted host overrides layered over the filtered inherited
   * environment. Callers must not spread `process.env` into it: that would
   * re-introduce the credentials the filter exists to remove.
   */
  env?: NodeJS.ProcessEnv;
  /**
   * What the process is allowed to reach. Typed on purpose: this used to be
   * read from a loose environment variable that any caller could set, which
   * meant the declared isolation and the real one could disagree.
   */
  network?: ToolProcessNetwork;
  /** Explicit profile opt-in for SSH/SCP/SFTP transports. */
  allowSsh?: boolean;
}

export interface ExecToolProcessResult {
  stdout: string;
  stderr: string;
  /** The process exit code; -1 when the executable was not found. */
  exitCode: number;
  /** True when the tree was killed for exceeding `timeoutMs`. */
  timedOut: boolean;
  /** True when the host cancelled it. */
  cancelled: boolean;
  /** True when either stream hit `maxOutputChars`. */
  truncated: boolean;
  /** The isolation this process actually ran under, not the one hoped for. */
  isolation: ProcessIsolationDescriptor;
}

/** Bounded at arrival: a flooding process cannot grow the host's heap. */
class Bounded {
  private text = "";
  private dropped = 0;

  constructor(private readonly cap: number) {}

  append(chunk: string): void {
    const room = this.cap - this.text.length;
    if (room > 0) this.text += chunk.slice(0, room);
    this.dropped += Math.max(0, chunk.length - Math.max(0, room));
  }

  get truncated(): boolean {
    return this.dropped > 0;
  }

  render(): string {
    return this.dropped > 0
      ? `${this.text}\n[output truncated: ${this.dropped} more chars dropped]`
      : this.text;
  }
}

/**
 * Kill the whole tree.
 *
 * On Windows `child.kill` ends the launcher and leaves its grandchildren
 * holding the inherited pipes, so `close` never fires and the caller waits
 * forever. The killer itself goes through the seam, which recognises taskkill
 * and runs it directly — a kill that had to pass through the process policy it
 * is cleaning up after could not run at all.
 */
function killTree(child: ChildProcess): void {
  if (process.platform === "win32" && child.pid !== undefined) {
    spawnToolProcess("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      env: sanitizedChildEnv(),
      windowsHide: true,
    });
    return;
  }
  child.kill("SIGKILL");
}

/**
 * Run one bounded process to completion and settle exactly once — on close,
 * on timeout, on cancellation, or on a spawn error.
 */
export function execToolProcess(
  command: string,
  args: readonly string[],
  options: ExecToolProcessOptions,
): Promise<ExecToolProcessResult> {
  return new Promise((settle) => {
    const stdout = new Bounded(options.maxOutputChars);
    const stderr = new Bounded(options.maxOutputChars);
    // The declared isolation is the real one, and today it can only be
    // host-filtered: there is no operating-system boundary behind a tool
    // process. A declared isolation that does not match the real one is worse
    // than no isolation, because the run puts it on the record — and that is
    // precisely the lie this product exists in order not to tell.
    const sshTransport = usesSshTransport(command, args);
    const network =
      options.network ??
      (options.allowSsh === true && sshTransport ? "online" : undefined);
    const isolation = currentProcessIsolation({
      allowSsh: options.allowSsh,
    });
    let timedOut = false;
    let cancelled = false;
    let done = false;
    // Declared before `finish` and not with the `const` that used to sit below
    // the spawn: the synchronous-refusal path calls `finish` before the timer
    // exists, and a `const` there put it in its temporal dead zone. The refusal
    // then reached the caller as `ReferenceError: Cannot access 'timer' before
    // initialization` instead of as a result — which is the worst possible
    // shape for it, because the refusal that gets lost this way is the policy
    // saying no. `clearTimeout(undefined)` is a no-op, so nothing else changes.
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (exitCode: number): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      settle({
        stdout: stdout.render(),
        stderr: stderr.render(),
        exitCode,
        timedOut,
        cancelled,
        truncated: stdout.truncated || stderr.truncated,
        isolation,
      });
    };

    let child: ChildProcess;
    try {
      const sshReason = sshBlockReason(command, args, { allowSsh: options.allowSsh });
      if (sshReason !== undefined) throw new Error(sshReason);
      child = spawnToolProcess(command, args, {
        cwd: options.cwd,
        env: sanitizedChildEnv(process.env, options.env),
        windowsHide: true,
        ...(network === undefined ? {} : { network }),
      });
    } catch (error) {
      // A spawn that throws synchronously is the same outcome as ENOENT to
      // every caller here: the process never ran. The reason still has to
      // reach them, so it goes on stderr — a policy refusal that arrives as a
      // bare exit code is indistinguishable from a missing executable.
      stderr.append(String(error));
      finish(-1);
      return;
    }

    timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, options.timeoutMs);
    timer.unref?.();

    const onAbort = (): void => {
      cancelled = true;
      killTree(child);
    };
    if (options.signal?.aborted === true) onAbort();
    else options.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => stdout.append(chunk));
    child.stderr?.on("data", (chunk: string) => stderr.append(chunk));
    // Nothing here reads stdin; leaving it open makes a prompting command hang.
    child.stdin?.end();

    child.once("error", (error: NodeJS.ErrnoException) => {
      stderr.append(error.message);
      finish(error.code === "ENOENT" ? -1 : 1);
    });
    child.once("close", (code, signal) => {
      // A tree killed by us reports no useful code; a tree that died on its
      // own signal did not succeed either.
      finish(code ?? (signal === null ? 1 : 1));
    });
  });
}
