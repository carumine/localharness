/**
 * The four background-process adapters. All are category "terminal": starting,
 * stopping and awaiting follow terminalPolicy, while reading already-captured
 * output is readonly and free.
 */

import type {
  Observation,
  RawExecution,
  ToolAdapter,
  ToolError,
  Verification,
} from "@localharness/protocol";
import {
  guardedExecute,
  observe,
  requireString,
  resolveRealWithinWorkspace,
  ToolArgumentError,
  toToolError,
} from "../../common.js";
import { RegexScanTimeoutError } from "../../filesystem/regexScan.js";
import { gitIgnoreProbe } from "../../git/repositories.js";
import { COMMAND_REFUSED_CODE, powershellWorkspaceWrite } from "../powershellWrites.js";
import { isWindowsPowerShell, type ShellIdentity } from "../runCommand.js";
import {
  boundedHead,
  MAX_LIVE_PROCESSES,
  seconds,
  statusLine,
  STOP_WAIT_MS,
  type BackgroundProcessManager,
  type ManagedProcess,
} from "./manager.js";
import {
  DEFAULT_AWAIT_TIMEOUT_MS,
  MAX_AWAIT_TIMEOUT_MS,
  MIN_AWAIT_TIMEOUT_MS,
  parseAwaitRequest,
  watchProcess,
  type AwaitRequest,
  type WatchResult,
} from "./watch.js";

/** How much of the matching line is echoed back as evidence. */
const MATCH_PREVIEW_CHARS = 400;

export function createBackgroundProcessTools(
  workspaceRoot: string,
  shell: ShellIdentity,
  manager: BackgroundProcessManager,
  options: {
    allowSsh?: boolean;
    /**
     * The longest one await_process_output may block: the profile's
     * `tools.commandTimeouts.maxMs`. Absent, or below it, the built-in bound.
     */
    maxAwaitMs?: number;
  } = {},
): ToolAdapter[] {
  const maxAwaitMs = Math.max(MAX_AWAIT_TIMEOUT_MS, options.maxAwaitMs ?? 0);
  const startTool: ToolAdapter = {
    spec: {
      name: "start_process",
      description:
        `Start a long-running background ${shell.label} command (dev server, watcher, ` +
        "long test run…) and return its process id. The process keeps running " +
        "between turns; await_process_output WATCHES it as it runs (blocks until " +
        "the text you expect appears, the process exits, or it goes quiet), " +
        "read_process_output polls whatever is buffered, and stop_process kills it. " +
        `At most ${MAX_LIVE_PROCESSES} can run at once. For one-shot commands use run_command.`,
      parameters: {
        type: "object",
        required: ["command"],
        properties: {
          command: { type: "string", description: `${shell.label} command line` },
          cwd: {
            type: "string",
            description: "Workspace-relative working directory (default: root)",
          },
        },
      },
      readonly: false,
      category: "terminal",
    },

    execute: guardedExecute(async (args): Promise<RawExecution> => {
      const command = requireString(args, "command");
      if (command.trim() === "") {
        throw new ToolArgumentError("INVALID_ARGS", "command is empty");
      }
      const cwd = await resolveRealWithinWorkspace(
        workspaceRoot,
        typeof args.cwd === "string" && args.cwd.trim() !== "" ? args.cwd : ".",
      );
      // The same refusal run_command gives: a file writer that is turned away
      // there must not find this door open.
      if (isWindowsPowerShell(shell)) {
        const write = await powershellWorkspaceWrite(command, {
          workspaceRoot,
          cwd,
          isIgnored: gitIgnoreProbe(workspaceRoot),
        });
        if (write !== undefined) throw new ToolArgumentError(COMMAND_REFUSED_CODE, write);
      }
      const managed = manager.start(shell, command, cwd, {
        allowSsh: options.allowSsh,
      });
      return {
        observations: [
          observe(
            "system",
            `started ${managed.id} (pid ${managed.pid ?? "?"}): ${command}`,
          ),
        ],
        changedPaths: [],
        verificationHint: { processId: managed.id },
      };
    }),

    // The one adapter that speaks for the processes it started: before a turn
    // closes, the host is told of any the model never read (see manager).
    pendingNotice: () => manager.takeUnobservedNotice(),

    /**
     * A background start is verified by observing the process shortly after
     * spawn: still alive is the expected postcondition, an immediate clean
     * exit is reported as such, and an immediate non-zero exit keeps the
     * founding exit-code rule — it is a failure, not a running server.
     */
    async verify(_args, raw): Promise<Verification> {
      const id = raw.verificationHint?.processId;
      const managed = typeof id === "string" ? manager.get(id) : undefined;
      if (!managed) {
        return { status: "failure", details: "spawned process is not tracked" };
      }
      // Give a doomed command one observable beat to fail (ENOENT, syntax
      // error) instead of certifying a corpse as a running server.
      await new Promise((resolve) => setTimeout(resolve, 300));
      if (managed.exit === undefined) {
        return {
          status: "success",
          details: `${managed.id} running (pid ${managed.pid ?? "?"}) 300ms after spawn`,
        };
      }
      return managed.exit.code === 0
        ? {
            status: "success",
            details: `${managed.id} already exited with code 0 (short-lived command)`,
          }
        : {
            status: "failure",
            details: `${managed.id} exited immediately with code ${String(managed.exit.code)}`,
          };
    },
  };

  const readTool: ToolAdapter = {
    spec: {
      name: "read_process_output",
      description:
        "Read NEW output (stdout/stderr) of a background process started with " +
        "start_process, since the previous read. Returns immediately with " +
        "whatever is buffered — to WAIT for something to happen use " +
        "await_process_output instead of calling this in a loop. Also reports " +
        "whether the process is still running. Output beyond the retained window " +
        "is reported as dropped, never silently spliced.",
      parameters: {
        type: "object",
        required: ["id"],
        properties: {
          id: { type: "string", description: "Process id returned by start_process" },
        },
      },
      readonly: true,
      category: "terminal",
    },

    execute: guardedExecute(async (args): Promise<RawExecution> => {
      const managed = requireProcess(manager, args);
      const page = pageStreams(managed);
      const observations = page.observations;
      if (page.readChars === 0) {
        observations.push(observe("system", "no new output since the last read"));
      }
      observations.push(observe("system", `${managed.id} is ${statusLine(managed)}`));
      return {
        observations,
        changedPaths: [],
        verificationHint: {
          processId: managed.id,
          readChars: page.readChars,
        },
      };
    }),

    async verify(_args, raw): Promise<Verification> {
      const id = raw.verificationHint?.processId;
      const managed = typeof id === "string" ? manager.get(id) : undefined;
      if (!managed) {
        return { status: "failure", details: "process is not tracked" };
      }
      return {
        status: "success",
        details: `read ${String(raw.verificationHint?.readChars ?? 0)} new chars; ${managed.id} is ${statusLine(managed)}`,
      };
    },
  };

  const awaitTool: ToolAdapter = {
    spec: {
      name: "await_process_output",
      description:
        "WATCH a background process instead of polling it: this call BLOCKS until " +
        "the host observes one of four things, then reports which one — the text " +
        'in "until" appeared in new output (matched), the process exited (exited), ' +
        'no output arrived for "idle_ms" (idle), or "timeout_ms" elapsed (timeout). ' +
        "It returns the new output like read_process_output and advances the same " +
        "cursor, so a later read continues instead of repeating. Use it to follow a " +
        "test run or a build as it happens (wait for FAIL, for a summary line, or " +
        "just for the run to end) and to wait for a dev server to become ready, " +
        'without spending one tool call per guess. If "until" is given and the ' +
        "process EXITS without producing it, this call FAILS. If the wait ends by " +
        "timeout or idle while the process is STILL RUNNING, the call reports " +
        '"still running": the run has not finished and nothing about its result ' +
        "is known yet — call again to keep waiting before you report on it.",
      parameters: {
        type: "object",
        required: ["id"],
        additionalProperties: false,
        properties: {
          id: { type: "string", description: "Process id returned by start_process" },
          until: {
            type: "string",
            description:
              "Text to wait for, matched per output LINE against stdout and stderr. " +
              "Omit to simply wait for the process to exit (or for the timeout).",
          },
          regex: {
            type: "boolean",
            description:
              'Treat "until" as a JavaScript regular expression (default false: ' +
              "literal match). Costly backtracking patterns fail with REGEX_TIMEOUT.",
          },
          case_sensitive: {
            type: "boolean",
            description: "Match case-sensitively (default false).",
          },
          timeout_ms: {
            type: "integer",
            description: `Maximum wait, ${MIN_AWAIT_TIMEOUT_MS}..${maxAwaitMs} ms (default ${DEFAULT_AWAIT_TIMEOUT_MS}).`,
          },
          idle_ms: {
            type: "integer",
            description:
              "Return early once no new output has arrived for this many ms " +
              "(measured from the start of the wait). Useful to let a run settle.",
          },
        },
      },
      readonly: true,
      category: "terminal",
    },

    async execute(args, context): Promise<RawExecution> {
      try {
        const managed = requireProcess(manager, args);
        const request = parseAwaitRequest(args, maxAwaitMs);
        const result = await watchProcess(managed, request, context?.signal);
        return awaitOutcome(managed, request, result);
      } catch (error) {
        return {
          observations: [observe("system", String(error))],
          changedPaths: [],
          error:
            error instanceof RegexScanTimeoutError
              ? { code: "REGEX_TIMEOUT", message: error.message }
              : toToolError(error),
        };
      }
    },

  /**
   * The postcondition of a watch is the reason it returned, and the host is
   * the one that observed it. With an expectation, only "matched" is success;
   * without one, the bounded observation is itself the postcondition.
   */
  async verify(_args, raw): Promise<Verification> {
    const id = raw.verificationHint?.processId;
    const managed = typeof id === "string" ? manager.get(id) : undefined;
    if (!managed) {
      return { status: "failure", details: "process is not tracked" };
    }
    const reason = String(raw.verificationHint?.reason ?? "unknown");
    const waited =
      typeof raw.verificationHint?.waitedMs === "number"
        ? seconds(raw.verificationHint.waitedMs)
        : "an unknown time";
    // The run had not ended when the wait did: that is not a failed wait,
    // it is an unfinished one, and the model is told so in as many words.
    if (raw.verificationHint?.stillRunning === true) {
      return {
        status: "success",
        details: `STILL RUNNING: the awaited text has not appeared yet (returned because: ${reason} after ${waited}); ${managed.id} is ${statusLine(managed)}. Call await_process_output again to keep waiting`,
      };
    }
    if (raw.verificationHint?.awaited === true && reason !== "matched") {
      return {
        status: "failure",
        details: `the awaited text was never observed (returned because: ${reason} after ${waited}); ${managed.id} is ${statusLine(managed)}`,
      };
    }
    return {
      status: "success",
      details: `waited ${waited}, returned because: ${reason}; ${managed.id} is ${statusLine(managed)}`,
    };
  },
};
const stopTool: ToolAdapter = {
  spec: {
    name: "stop_process",
    description:
      "Stop a background process started with start_process (kills the whole " +
      "process tree). Succeeds only when the process is observably no longer " +
      "running.",
    parameters: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Process id returned by start_process" },
      },
    },
    readonly: false,
    category: "terminal",
  },

  execute: guardedExecute(async (args): Promise<RawExecution> => {
    const managed = requireProcess(manager, args);
    const { alreadyExited } = await manager.stop(managed);
    return {
      observations: [
        observe(
          "system",
          alreadyExited
            ? `${managed.id} had already exited with code ${String(managed.exit?.code)}`
            : `kill requested for ${managed.id} (pid ${managed.pid ?? "?"})`,
        ),
      ],
      changedPaths: [],
      verificationHint: { processId: managed.id },
    };
  }),

    /** The postcondition is observable death, not the kill request. */
    async verify(_args, raw): Promise<Verification> {
      const id = raw.verificationHint?.processId;
      const managed = typeof id === "string" ? manager.get(id) : undefined;
      if (!managed) {
        return { status: "failure", details: "process is not tracked" };
      }
      return managed.exit !== undefined
        ? {
            status: "success",
            details: `${managed.id} is no longer running (exit code ${String(managed.exit.code)})`,
          }
        : {
            status: "failure",
            details: `${managed.id} is still running ${STOP_WAIT_MS}ms after the kill`,
          };
    },
  };

  return [startTool, readTool, awaitTool, stopTool];
}

/**
 * Hand the model one bounded page per stream and advance the cursors, so
 * reading and awaiting share one continuous position: whichever tool ran last,
 * the next call resumes where it left off instead of repeating output.
 */
function pageStreams(managed: ManagedProcess): {
  observations: Observation[];
  readChars: number;
} {
  managed.observed = true;
  const stdout = managed.stdout.readFrom(managed.stdoutCursor);
  const stderr = managed.stderr.readFrom(managed.stderrCursor);
  managed.stdoutCursor = stdout.nextCursor;
  managed.stderrCursor = stderr.nextCursor;
  const observations: Observation[] = [];
  const describe = (
    label: "stdout" | "stderr",
    page: { text: string; droppedChars: number },
    remaining: number,
  ): void => {
    if (page.droppedChars > 0) {
      observations.push(
        observe(
          "system",
          `${label}: ${page.droppedChars} chars dropped before this read (ring buffer)`,
        ),
      );
    }
    if (page.text.length > 0) {
      observations.push(
        observe(
          label,
          remaining > 0
            ? `${page.text}\n[${remaining} more chars buffered: call read_process_output again]`
            : page.text,
        ),
      );
    }
  };
  describe("stdout", stdout, managed.stdout.total - stdout.nextCursor);
  describe("stderr", stderr, managed.stderr.total - stderr.nextCursor);
  return {
    observations,
    readChars: stdout.text.length + stderr.text.length,
  };
}

function requireProcess(
  manager: BackgroundProcessManager,
  args: Record<string, unknown>,
): ManagedProcess {
  const id = requireString(args, "id");
  const managed = manager.get(id);
  if (!managed) {
    throw new ToolArgumentError(
      "UNKNOWN_PROCESS",
      `no background process "${id}" in this session (known: ${manager.describeAll()})`,
    );
  }
  return managed;
}

/**
 * Turn one observed watch into the model's result. Two founding rules are
 * enforced here: an expectation that never came true is a FAILED call, and a
 * non-zero exit observed while waiting fails exactly as it does for
 * run_command — a watched background run gets no exemption.
 */
function awaitOutcome(
  managed: ManagedProcess,
  request: AwaitRequest,
  result: WatchResult,
): RawExecution {
  const { until, useRegex, timeoutMs, idleMs, cappedFrom } = request;
  const { reason, waitedMs } = result;
  // The process was alive when the wait gave up: an expectation that has not
  // come true YET. Only an exit without the awaited text settles it as false.
  const stillRunning =
    until !== undefined && (reason === "timeout" || reason === "idle") && managed.exit === undefined;
  const page = pageStreams(managed);
  const observations: Observation[] = [];
  if (reason === "matched" && result.matchedLine !== undefined) {
    observations.push(
      observe(
        "system",
        `matched ${useRegex ? "regex" : "text"} ${JSON.stringify(until)} in ` +
          `${result.matchedStream} after ${seconds(waitedMs)}: ` +
          boundedHead(result.matchedLine, MATCH_PREVIEW_CHARS),
      ),
    );
  }
  observations.push(...page.observations);
  if (page.readChars === 0) {
    observations.push(observe("system", "no new output during the wait"));
  }
  if (result.unmatchable > 0) {
    observations.push(
      observe(
        "system",
        `${result.unmatchable} chars aged out of the ring buffer during the wait and could not be matched`,
      ),
    );
  }
  observations.push(
    observe(
      "system",
      `waited ${seconds(waitedMs)}, returned because: ${reason}; ${managed.id} is ${statusLine(managed)}`,
    ),
  );
  if (cappedFrom !== undefined) {
    observations.push(
      observe(
        "system",
        `timeout_ms ${cappedFrom} is more than one wait may last on this profile (${timeoutMs} ms): ` +
          "asking for more changes nothing, call again to keep waiting",
      ),
    );
  }
  if (stillRunning) {
    observations.push(
      observe(
        "system",
        `STILL RUNNING: ${JSON.stringify(until)} has not appeared yet and ${managed.id} has not exited. ` +
          "This is not a result: the run is unfinished. Call await_process_output again to keep " +
          "waiting, and do not report on this process before it exits or the text appears.",
      ),
    );
  }

  const exitCode = managed.exit?.code ?? null;
  let error: ToolError | undefined;
  if (stillRunning) {
    // No error: see the observation above.
  } else if (until !== undefined && reason !== "matched") {
    const tail = `after ${seconds(waitedMs)}; ${managed.id} is ${statusLine(managed)}`;
    error =
      reason === "exited"
        ? {
            code: "AWAIT_PROCESS_EXITED",
            message: `${managed.id} exited with code ${String(exitCode)} without ever producing ${JSON.stringify(until)}`,
          }
        : reason === "idle"
          ? {
              code: "AWAIT_IDLE",
              message: `output stayed quiet for ${String(idleMs)}ms without producing ${JSON.stringify(until)} ${tail}`,
            }
          : {
              code: "AWAIT_TIMEOUT",
              message: `${JSON.stringify(until)} did not appear within ${String(timeoutMs)}ms ${tail}`,
            };
  } else if (reason === "exited" && managed.exit !== undefined && exitCode !== 0) {
    error = {
      code: "EXIT_NONZERO",
      message: `${managed.id} exited with code ${String(exitCode)}`,
    };
  }
  return {
    observations,
    changedPaths: [],
    ...(error ? { error } : {}),
    verificationHint: {
      processId: managed.id,
      reason,
      awaited: until !== undefined,
      stillRunning,
      waitedMs,
      readChars: page.readChars,
    },
  };
}
