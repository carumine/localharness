import {
  spawn,
  type ChildProcessWithoutNullStreams,
  type SpawnOptions,
} from "node:child_process";
import { sanitizedChildEnv } from "../../common.js";
import {
  processGroupsSupported,
  registerProcessGroup,
  releaseProcessGroup,
} from "./processGroup.js";

/**
 * What a tool process actually runs under.
 *
 * There is one value: `host-filtered`. The operating-system isolation this
 * descriptor used to be able to describe — a dedicated Windows account, a
 * restricted token, a Job Object and an outbound firewall block — is not part
 * of the product, so no run can claim a kernel boundary it does not have.
 *
 * The descriptor is deliberately small because every run manifest records it
 * and a reader compares one run against another. Its values cannot vary.
 */
export interface ProcessIsolationDescriptor {
  level: "host-filtered";
  backend: "none";
  sshPolicy: "blocked" | "allow";
  targetBackend: "windows-native-codex";
}

const HOST_FILTERED: ProcessIsolationDescriptor = {
  level: "host-filtered",
  backend: "none",
  sshPolicy: "blocked",
  targetBackend: "windows-native-codex",
} as const;

/**
 * What a tool process started right now would actually run under.
 *
 * Always host-filtered: policy, confinement to the real workspace and bounded
 * output still apply, and no operating-system boundary sits behind them. The
 * command runs with the permissions of the LocalHarness process, which is what
 * SECURITY.md says and what a run records.
 */
export function currentProcessIsolation(
  options: { allowSsh?: boolean } = {},
): ProcessIsolationDescriptor {
  return {
    ...HOST_FILTERED,
    sshPolicy: options.allowSsh === true ? "allow" : "blocked",
  };
}

/**
 * What a tool process is allowed to reach.
 *
 * `offline` is the default and the only mode a tool gets without someone
 * deciding otherwise in code. `online` exists for the network effects the
 * product deliberately admits — a fetch tool, a search tool — and nothing
 * else. It is a statement about intent, not a boundary the host enforces at
 * the kernel: there is no firewall rule behind it.
 */
export type ToolProcessNetwork = "offline" | "online";

export interface ToolProcessOptions extends SpawnOptions {
  /**
   * Typed, and read from here only.
   *
   * A caller cannot move a process out of offline mode by assembling an
   * environment. What a run declares has to be what it got, so the choice is a
   * parameter a caller has to write down.
   */
  network?: ToolProcessNetwork;
  /**
   * Start the process as the leader of a group of its own (POSIX), so that a
   * kill reaches everything it started and not the shell alone: see
   * processGroup.ts. Ignored on Windows, where taskkill /T ends the tree.
   */
  processGroup?: boolean;
}

/**
 * Single launch seam for tool processes.
 *
 * Every tool process in the product starts here and nowhere else, which is what
 * `npm run check-process-seam` enforces statically: no other source module may
 * import `node:child_process`. One seam is what makes the environment, the
 * window behaviour and the kill path the same for every tool, and what makes
 * "which isolation did this run have" a question with one answer.
 *
 * The launch is host-filtered: a plain child process, a sanitized environment
 * unless the caller wrote one, and no window on Windows.
 */
export function spawnToolProcess(
  command: string,
  args: readonly string[],
  options: ToolProcessOptions,
): ChildProcessWithoutNullStreams {
  const { processGroup, ...spawnOptions } = options;
  const grouped = processGroup === true && processGroupsSupported();
  const child = spawn(command, [...args], {
    ...spawnOptions,
    env: options.env ?? sanitizedChildEnv(),
    windowsHide: process.platform === "win32" ? true : options.windowsHide,
    // detached on POSIX is setsid(): a new session and process group whose id
    // is the child's pid. The child is not unref'd: the host still waits for it.
    ...(grouped ? { detached: true } : {}),
  }) as ChildProcessWithoutNullStreams;
  if (grouped && child.pid !== undefined) {
    const pid = child.pid;
    registerProcessGroup(pid);
    child.once("close", () => releaseProcessGroup(pid));
  }
  return child;
}
