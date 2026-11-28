/**
 * run_command — terminal tool with exit-code honesty, the founding
 * requirement of this project: a non-zero exit code is ALWAYS a failed
 * outcome, never re-interpreted as success by the model or by the host.
 *
 * Shell identity is resolved by the host and stated in the tool
 * description: on Windows the model must not believe it is talking to bash.
 */

import type { ChildProcess } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import type { Observation, RawExecution, ToolAdapter, Verification } from "@localharness/protocol";
import {
  captureFootprint,
  describeFootprint,
  diffFootprints,
  type Footprint,
  footprintAvailable,
} from "./commandFootprint.js";
import {
  CANCELLED_CODE,
  guardedExecute,
  observe,
  requireString,
  rejectSshCommand,
  resolveRealWithinWorkspace,
  sanitizedChildEnv,
  throwIfCancelled,
  ToolArgumentError,
  toToolError,
  usesSshTransport,
} from "../common.js";
import { gitIgnoreProbe } from "../git/repositories.js";
import {
  COMMAND_REFUSED_CODE,
  powershellWorkspaceWrite,
  unquotedCommand,
} from "./powershellWrites.js";
import { withoutNativeErrorFrames } from "./powershellNoise.js";
import { killProcessGroup, ownsProcessGroup } from "./process/processGroup.js";
import { spawnToolProcess } from "./process/spawnToolProcess.js";

export type ShellChoice = "auto" | "powershell" | "cmd" | "sh" | "bash";

export interface ShellIdentity {
  /** Executable to spawn. */
  command: string;
  /** Arguments placed before the user command string. */
  args: string[];
  /** Honest label shown to the model and the user. */
  label: string;
  /** PowerShell otherwise collapses a native program's non-zero exit to 1. */
  preserveNativeExitCode?: boolean;
}

export interface RunCommandOptions {
  /** Explicit profile opt-in for SSH/SCP/SFTP transports. */
  allowSsh?: boolean;
  /** The profile's `tools.commandTimeouts`; absent, the built-in bounds. */
  timeouts?: CommandTimeouts;
}

/** How long a command may run: see `CommandTimeoutsConfig` in core. */
export interface CommandTimeouts {
  defaultMs?: number;
  maxMs?: number;
  /** Command text -> the least time a command containing it is given. */
  commands?: Readonly<Record<string, number>>;
}

/**
 * The timeout one command runs under: what the model asked for, or the
 * default, capped at the ceiling — and then raised to the floor of any
 * command the profile names as slow. The floor wins over both: the model
 * guesses how long a build takes, the owner of the profile knows.
 */
export function effectiveTimeoutMs(
  command: string,
  requested: unknown,
  timeouts: CommandTimeouts = {},
): { timeoutMs: number; maxMs: number; floor?: string; cappedFrom?: number } {
  const maxMs = timeouts.maxMs ?? MAX_TIMEOUT_MS;
  const defaultMs = Math.min(timeouts.defaultMs ?? DEFAULT_TIMEOUT_MS, maxMs);
  const asked = typeof requested === "number" && requested > 0 ? requested : undefined;
  let timeoutMs = Math.min(asked ?? defaultMs, maxMs);
  let floor: string | undefined;
  const lowered = command.toLowerCase();
  for (const [pattern, floorMs] of Object.entries(timeouts.commands ?? {})) {
    if (floorMs > timeoutMs && lowered.includes(pattern.toLowerCase())) {
      timeoutMs = floorMs;
      floor = pattern;
    }
  }
  return {
    timeoutMs,
    maxMs,
    ...(floor === undefined ? {} : { floor }),
    // More was asked for than the command was given: worth saying if it is
    // then killed, because the cap is otherwise invisible.
    ...(asked !== undefined && asked > timeoutMs ? { cappedFrom: asked } : {}),
  };
}

/**
 * Resolve configuration into an explicit executable and invocation contract.
 * The resolved label is also shown to the model, preventing it from composing
 * bash syntax while the host actually executes PowerShell (or vice versa).
 */
export function resolveShell(
  choice: ShellChoice,
  /** Whether `bash` can be spawned; injectable so the choice can be tested. */
  bashAvailable: () => boolean = bashOnPath,
): ShellIdentity {
  // Off Windows, "auto" is bash wherever there is one. /bin/sh is dash on
  // Debian and Ubuntu, and models write bash: a command with a
  // process substitution — `diff <(…) <(…)` — failed there with a syntax
  // error. Plain sh remains the answer on a system without bash, and for a
  // profile that asks for it by name.
  const effective =
    choice === "auto"
      ? process.platform === "win32"
        ? "powershell"
        : bashAvailable()
          ? "bash"
          : "sh"
      : choice;
  switch (effective) {
    case "powershell":
      return {
        command: "powershell.exe",
        args: ["-NoProfile", "-NonInteractive", "-Command"],
        label: "PowerShell",
        preserveNativeExitCode: true,
      };
    case "cmd":
      return { command: "cmd.exe", args: ["/d", "/s", "/c"], label: "cmd.exe" };
    case "bash":
      return { command: "bash", args: ["-c"], label: "bash" };
    default:
      return { command: "/bin/sh", args: ["-c"], label: "sh" };
  }
}

let bashFound: boolean | undefined;

/** Whether an executable `bash` is on PATH; looked up once per process. */
function bashOnPath(): boolean {
  if (bashFound !== undefined) return bashFound;
  bashFound = (process.env.PATH ?? "")
    .split(delimiter)
    .filter((directory) => directory !== "")
    .some((directory) => {
      try {
        accessSync(join(directory, "bash"), constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
  return bashFound;
}

const OUTPUT_CAP = 8192; // chars per stream fed back to the model
/** Of that, what is kept from the start; the rest is kept from the end. */
const OUTPUT_HEAD = 2048;
const DEFAULT_TIMEOUT_MS = 60_000;
/**
 * Ten minutes, up from five: it is what models ask for when they expect a
 * command to be long (39 of 68 recorded timeouts), and a Stop kills the tree
 * at any point, so the ceiling bounds an unattended wait, not a locked UI.
 */
const MAX_TIMEOUT_MS = 600_000;
/**
 * How long a directory whose footprint could not be taken is left alone. Git
 * named too many paths there a moment ago, and asking again before every
 * command would cost the git calls for the same answer. A folder cleaned up
 * in the meantime is photographed again once this has passed.
 */
export const FOOTPRINT_RETRY_MS = 5 * 60_000;
/** The note a command gets when its footprint was not taken. */
const UNTRACKED_NOTE = describeFootprint({ changes: [], partial: true });

/** Diagnose the Bash constructs repeatedly observed under powershell.exe. */
function powershellMismatch(command: string): string | undefined {
  const visible = unquotedCommand(command);
  const reasons = [
    visible.includes("&&") ? "'&&' command chaining" : undefined,
    visible.includes("<<") ? "heredoc redirection ('<<')" : undefined,
    /(?:^|[;|])\s*(?:head|wc)(?:\.exe)?(?:\s|$)/iu.test(visible)
      ? "Unix head/wc pipeline utility"
      : undefined,
  ].filter((reason): reason is string => reason !== undefined);
  return reasons.length > 0
    ? `${reasons.join(" and ")} is not valid for Windows PowerShell 5.1. ` +
        "Use PowerShell syntax (for example ';', Set-Location, Get-Content, Measure-Object) or pass a workspace-relative cwd argument instead."
    : undefined;
}

/** Whether the guards written for Windows PowerShell apply to this shell. */
export function isWindowsPowerShell(shell: ShellIdentity): boolean {
  return shell.command.toLowerCase().endsWith("powershell.exe");
}

/**
 * Accumulate at most OUTPUT_CAP chars per stream while the process runs.
 * Capping at arrival (instead of after "close") keeps a command that spews
 * gigabytes from exhausting host memory before its output is ever rendered;
 * the dropped volume is still reported honestly.
 *
 * What is kept is the start and the END, and what is dropped is the middle.
 * The first version kept the first 8 KB and nothing else, which is the wrong
 * 8 KB for almost every command that has more: a build or a test run prints
 * its progress first and its errors and summary last, so a model reading a
 * failed `ng build` saw the bundling log and none of the failures.
 */
class BoundedStreamSink {
  private head = "";
  private tail = "";
  private total = 0;

  append(chunk: string): void {
    this.total += chunk.length;
    const room = OUTPUT_HEAD - this.head.length;
    if (room > 0) {
      this.head += chunk.slice(0, room);
      if (chunk.length <= room) return;
    }
    this.tail = (this.tail + chunk.slice(Math.max(0, room))).slice(-(OUTPUT_CAP - OUTPUT_HEAD));
  }

  get empty(): boolean {
    return this.total === 0;
  }

  render(): string {
    const dropped = this.total - this.head.length - this.tail.length;
    return dropped > 0
      ? `${plainText(this.head)}\n[output truncated: ${dropped} more chars dropped] ` +
          `[the last ${this.tail.length} chars follow]\n${plainText(this.tail)}`
      : plainText(this.head + this.tail);
  }
}

const ESCAPE = String.fromCharCode(27);
const BELL = String.fromCharCode(7);
/** Colour, cursor and title sequences: CSI "ESC [ … letter" and OSC "ESC ] … BEL". */
const TERMINAL_SEQUENCES = new RegExp(
  `${ESCAPE}\\[[0-9;?]*[ -/]*[@-~]|${ESCAPE}\\][^${BELL}${ESCAPE}]*(?:${BELL}|${ESCAPE}\\\\)`,
  "g",
);

/**
 * Output as text, without the terminal's own instructions. Test runners and
 * bundlers colour their output even into a pipe when asked to (FORCE_COLOR, a
 * CI flag), and the sequences reach the model as "[31m[1mAssertionError[22m":
 * noise in every line it most needs to read, and a reason for a pattern such
 * as "FAIL " not to match.
 */
function plainText(text: string): string {
  return withoutNativeErrorFrames(
    text.includes(ESCAPE) ? text.replace(TERMINAL_SEQUENCES, "") : text,
  );
}

/**
 * What Stop returns: the output the command had already produced, plus the
 * fact that the host killed it. `exitCode: null` keeps the honesty rule
 * intact — a cancelled command proved no postcondition, so it can never
 * verify as success.
 */
function cancelledResult(
  stdout: BoundedStreamSink,
  stderr: BoundedStreamSink,
): RawExecution {
  return {
    observations: [
      ...(stdout.empty ? [] : [observe("stdout", stdout.render())]),
      ...(stderr.empty ? [] : [observe("stderr", stderr.render())]),
      observe("system", "cancelled by the user; the process tree was killed"),
    ],
    changedPaths: [],
    error: {
      code: CANCELLED_CODE,
      message: "cancelled by the user during the command",
    },
    verificationHint: { exitCode: null },
  };
}

/**
 * Kill the whole process tree: child.kill only terminates the shell, and the
 * inherited pipes of surviving grandchildren keep the "close" event from ever
 * firing — while the grandchildren themselves keep running. On Windows that
 * is taskkill /T; elsewhere a process started with `processGroup` is killed
 * as a group, SIGTERM then SIGKILL (processGroup.ts). Shared with the
 * background-process tools.
 */
export function killTree(child: ChildProcess): void {
  if (process.platform === "win32" && child.pid) {
    spawnToolProcess("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      env: sanitizedChildEnv(),
      windowsHide: true,
    });
  } else if (ownsProcessGroup(child.pid)) {
    killProcessGroup(child.pid);
  } else {
    child.kill("SIGKILL");
  }
}

/**
 * Build a terminal adapter with a fixed shell and workspace root. Execution
 * captures stdout, stderr, timeout and exit code, but deliberately reports no
 * changed paths: arbitrary commands are opaque, so filesystem effects require
 * a later read/list verification instead of inference from command text.
 */
export function runCommandTool(
  workspaceRoot: string,
  shell: ShellIdentity,
  options: RunCommandOptions = {},
): ToolAdapter {
  /** Directory -> epoch ms before which its footprint is not attempted. */
  const footprintSkippedUntil = new Map<string, number>();
  return {
    spec: {
      name: "run_command",
      description:
        `Run a terminal command with ${shell.label} (cwd defaults to the workspace root). ` +
        "Prefer the cwd argument when targeting a subdirectory; do not compose commands for another shell. " +
        "PowerShell file writes, redirects, deletes and moves are rejected: use the file tools instead. " +
        "The outcome only proves the exit code: verify any filesystem effect " +
        "with the read/list tools afterwards. Long output is truncated.",
      parameters: {
        type: "object",
        required: ["command"],
        properties: {
          command: { type: "string", description: `${shell.label} command line` },
          cwd: {
            type: "string",
            description: "Workspace-relative working directory (default: root)",
          },
          timeoutMs: {
            type: "number",
            description: `Timeout in ms (default ${effectiveTimeoutMs("", undefined, options.timeouts).timeoutMs}, max ${options.timeouts?.maxMs ?? MAX_TIMEOUT_MS})`,
          },
        },
      },
      readonly: false,
      category: "terminal",
    },

    /**
     * Spawn one bounded process tree and settle exactly once: on close, on
     * timeout, or on the user's Stop. Cancellation kills the tree the same way
     * the timeout does — a Stop that left a build running in the background
     * would be a lie told to whoever pressed it.
     */
    execute: guardedExecute(async (args, context): Promise<RawExecution> => {
      const signal = context?.signal;
      throwIfCancelled(signal, "the command start");
      const command = requireString(args, "command");
      const cwd = await resolveRealWithinWorkspace(
        workspaceRoot,
        typeof args.cwd === "string" && args.cwd.trim() !== "" ? args.cwd : ".",
      );
      const { timeoutMs, maxMs, cappedFrom } = effectiveTimeoutMs(
        command,
        args.timeoutMs,
        options.timeouts,
      );
      // Said once, where a killed command is reported: a model that chose
      // too little should learn how much more it can ask for, not retry blind.
      // And a model that asked for more than the ceiling has to be told the
      // ceiling exists: 39 of 68 recorded timeouts had
      // asked for 600000 ms, were silently given 300000, and were sent again
      // with the same 600000.
      const timedOutMessage =
        `command did not finish within ${timeoutMs}ms` +
        (cappedFrom !== undefined
          ? `: the ${cappedFrom}ms asked for exceeds this profile's ceiling of ${maxMs}ms, so asking ` +
            "again changes nothing. Run a job this long in the background, if the profile " +
            "offers background processes, or split it into steps that fit."
          : timeoutMs < maxMs
            ? ` (timeoutMs may be raised up to ${maxMs})`
            : "");
      if (command.trim() === "") {
        throw new ToolArgumentError("INVALID_ARGS", "command is empty");
      }
      rejectSshCommand(command, [], { allowSsh: options.allowSsh });
      if (isWindowsPowerShell(shell)) {
        // Not INVALID_ARGS: the arguments parsed, the command is what was
        // turned away. Under INVALID_ARGS the loop took 14 recorded cases of these
        // for malformed calls: it told the model its arguments
        // were "malformed or truncated", to retry "with the same tool", and
        // cancelled the calls that came with it.
        const mismatch = powershellMismatch(command);
        if (mismatch) throw new ToolArgumentError(COMMAND_REFUSED_CODE, mismatch);
        const write = await powershellWorkspaceWrite(command, {
          workspaceRoot,
          cwd,
          isIgnored: gitIgnoreProbe(workspaceRoot, signal),
        });
        if (write !== undefined) throw new ToolArgumentError(COMMAND_REFUSED_CODE, write);
      }

      // Snapshot before the spawn. An arbitrary command cannot be undone, but
      // it can stop being invisible: see commandFootprint.ts. Where it could
      // not be taken a moment ago it is not attempted again for a while, and a
      // "before" that recorded nothing is not followed by an "after": the
      // answer, "not tracked", is known without one.
      let before: Footprint | undefined;
      if ((footprintSkippedUntil.get(cwd) ?? 0) <= Date.now()) {
        before = await captureFootprint(workspaceRoot, cwd);
        if (footprintAvailable(before)) footprintSkippedUntil.delete(cwd);
        else {
          footprintSkippedUntil.set(cwd, Date.now() + FOOTPRINT_RETRY_MS);
          before = undefined;
        }
      }
      // The photograph takes time, and a Stop pressed while it was being
      // taken must not find the command already on its way. Same shape as a
      // command killed mid-run: nothing ran, so no postcondition was proved.
      if (signal?.aborted) {
        const message = "cancelled by the user before the command started";
        return {
          observations: [observe("system", message)],
          changedPaths: [],
          error: { code: CANCELLED_CODE, message },
          verificationHint: { exitCode: null },
        };
      }

      return await new Promise<RawExecution>((resolve) => {
        const shellCommand = shell.preserveNativeExitCode
          ? `${command}; $localHarnessSuccess = $?; $localHarnessExit = $LASTEXITCODE; ` +
            "if ($null -ne $localHarnessExit) { exit $localHarnessExit }; " +
            "if (-not $localHarnessSuccess) { exit 1 }"
          : command;
        const child = spawnToolProcess(shell.command, [...shell.args, shellCommand], {
          cwd,
          env: sanitizedChildEnv(),
          windowsHide: true,
          processGroup: true,
          ...(options.allowSsh === true && usesSshTransport(command)
            ? { network: "online" as const }
            : {}),
        });
        // No interactive input exists here: closing stdin immediately keeps
        // a command that reads it from hanging until the timeout.
        child.stdin.end();
        const stdout = new BoundedStreamSink();
        const stderr = new BoundedStreamSink();
        let timedOut = false;
        let cancelled = false;
        let settled = false;
        // Assigned once the abort listener exists; settle() calls it so a
        // finished command does not leave a listener on a signal that outlives
        // this call.
        let detachAbort: () => void = () => {};
        /** Compare the workspace with the before, and attach what changed. */
        const settleWithFootprint = async (result: RawExecution): Promise<void> => {
          if (before === undefined) {
            settle({
              ...result,
              observations: UNTRACKED_NOTE
                ? [...result.observations, observe("system", UNTRACKED_NOTE)]
                : result.observations,
            });
            return;
          }
          try {
            const diff = diffFootprints(
              before,
              await captureFootprint(workspaceRoot, cwd, before),
            );
            const note = describeFootprint(diff);
            settle({
              ...result,
              changedPaths: diff.changes,
              // Observed, not declared: this command promised nothing about
              // these paths, it saw them change while it ran. A non-zero exit
              // means the command failed, not that a mutation is in doubt.
              changedPathsOrigin: "observed" as const,
              observations: note
                ? [...result.observations, observe("system", note)]
                : result.observations,
            });
          } catch {
            // The accounting must not be able to fail the command: if the
            // comparison breaks, the real outcome stands, without paths.
            settle(result);
          }
        };
        const settle = (result: RawExecution): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          clearTimeout(forceTimer);
          detachAbort();
          resolve(result);
        };
        let forceTimer: NodeJS.Timeout;
        const timer = setTimeout(() => {
          timedOut = true;
          killTree(child);
          // Safety net: report TIMEOUT even if "close" never fires.
          forceTimer = setTimeout(() => {
            // Even a killed command may already have written: look anyway.
            void settleWithFootprint({
              observations: [
                ...(stdout.empty ? [] : [observe("stdout", stdout.render())]),
                ...(stderr.empty ? [] : [observe("stderr", stderr.render())]),
                observe("system", `killed after ${timeoutMs}ms`),
              ],
              changedPaths: [],
              error: {
                code: "TIMEOUT",
                message: timedOutMessage,
              },
              verificationHint: { exitCode: null },
            });
          }, 2_000);
        }, timeoutMs);

        if (signal) {
          const onAbort = (): void => {
            cancelled = true;
            killTree(child);
            // Same safety net as the timeout: a killed tree normally fires
            // "close", but surviving grandchildren holding the pipes can keep
            // it from ever arriving, and Stop must still return an answer.
            forceTimer = setTimeout(() => {
              void settleWithFootprint(cancelledResult(stdout, stderr));
            }, 2_000);
          };
          // An abort that fired between the check above and this line raises
          // no event for a listener added afterwards.
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
          detachAbort = () => signal.removeEventListener("abort", onAbort);
        }

        child.stdout.on("data", (d: Buffer) => stdout.append(d.toString("utf8")));
        child.stderr.on("data", (d: Buffer) => stderr.append(d.toString("utf8")));
        child.on("error", (error) => {
          settle({
            observations: [observe("system", String(error))],
            changedPaths: [],
            error: toToolError(error),
          });
        });
        child.on("close", (exitCode) => {
          if (cancelled) {
            void settleWithFootprint(cancelledResult(stdout, stderr));
            return;
          }
          const observations: Observation[] = [];
          if (!stdout.empty) observations.push(observe("stdout", stdout.render()));
          if (!stderr.empty) observations.push(observe("stderr", stderr.render()));
          observations.push(
            observe(
              "system",
              timedOut
                ? `killed after ${timeoutMs}ms`
                : `exit code ${exitCode}`,
            ),
          );
          // settleWithFootprint supplies the paths by comparing before and
          // after: an arbitrary command cannot DECLARE what it touched, but
          // what changed can be observed.
          void settleWithFootprint({
            observations,
            changedPaths: [],
            ...(timedOut
              ? {
                  error: {
                    code: "TIMEOUT",
                    message: timedOutMessage,
                  },
                }
              : exitCode !== 0
                ? {
                    error: {
                      code: "EXIT_NONZERO",
                      message: `command exited with code ${exitCode}`,
                      details: { exitCode },
                    },
                  }
                : {}),
            verificationHint: { exitCode: timedOut ? null : exitCode },
          });
        });
      });
    }),

    /**
     * Verify only the postcondition this generic adapter can honestly know:
     * process exit code zero. A successful exit does not prove claimed file or
     * network effects, which remain work for dedicated observers.
     */
    async verify(_args, raw): Promise<Verification> {
      // The only postcondition a generic command offers is its exit code;
      // filesystem effects must be verified by follow-up readonly tools.
      const exitCode = raw.verificationHint?.exitCode;
      return exitCode === 0
        ? { status: "success", details: "exit code 0 observed" }
        : {
            status: "failure",
            details: `exit code ${String(exitCode)} is not 0`,
          };
    },
  };
}
