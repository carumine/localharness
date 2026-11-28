/**
 * Process groups for the tools that run arbitrary commands, off Windows.
 *
 * A shell killed on its own leaves its children running: `bash -c "python
 * build.py"` killed at the timeout took the shell and left the Python process,
 * forty threads of it, competing with the model server for four and a half
 * minutes. On POSIX the seam therefore starts such a command as the leader of
 * a group of its own, and the kill goes to the group: SIGTERM first, so a
 * program can clean up, then SIGKILL after a short grace for whatever ignored
 * it.
 *
 * A group of its own also means the terminal's signals no longer reach the
 * command, so this module answers for the groups it started when the host
 * goes away: an exiting host SIGKILLs the groups still registered, and a host
 * ended by SIGHUP, SIGINT or SIGTERM with no handler of its own does the same
 * before dying of the signal as it would have.
 *
 * Windows is not handled here: taskkill /T already ends the whole tree there.
 */

/** Time between the SIGTERM a group is sent and the SIGKILL that follows. */
export const KILL_GRACE_MS = 1_000;

/**
 * Groups started through the seam and not yet known to be finished, with
 * whether a kill is in progress (a group being killed stays registered until
 * its SIGKILL, even after its leader closed: the leader dying first is the
 * whole problem).
 */
const groups = new Map<number, { killing: boolean }>();

const HOST_SIGNALS = ["SIGHUP", "SIGINT", "SIGTERM"] as const;
let hooksInstalled = false;

/** Whether process groups are used on this platform. */
export function processGroupsSupported(): boolean {
  return process.platform !== "win32";
}

/** Record a group the seam has just started; `pid` is its leader. */
export function registerProcessGroup(pid: number): void {
  groups.set(pid, { killing: false });
  installHostHooks();
}

/** Whether `pid` leads a group this module is responsible for. */
export function ownsProcessGroup(pid: number | undefined): pid is number {
  return pid !== undefined && groups.has(pid);
}

/**
 * The leader closed on its own: forget the group unless a kill is under way.
 * What it left running on purpose — a server started with `&` and its output
 * redirected — is not killed: that was the command's to decide, as before.
 */
export function releaseProcessGroup(pid: number): void {
  const entry = groups.get(pid);
  if (entry !== undefined && !entry.killing) groups.delete(pid);
}

/** SIGTERM the whole group now, SIGKILL whatever is left after the grace. */
export function killProcessGroup(pid: number, graceMs: number = KILL_GRACE_MS): void {
  const entry = groups.get(pid);
  if (entry?.killing === true) return;
  groups.set(pid, { killing: true });
  if (!signalGroup(pid, "SIGTERM")) {
    groups.delete(pid);
    return;
  }
  const timer = setTimeout(() => {
    signalGroup(pid, "SIGKILL");
    groups.delete(pid);
  }, graceMs);
  // The exit hook covers a host that leaves before the grace is over.
  timer.unref();
}

/** False when the group no longer exists. */
function signalGroup(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

/** SIGKILL every registered group, synchronously: safe inside "exit". */
function killAllNow(): void {
  for (const pid of groups.keys()) signalGroup(pid, "SIGKILL");
  groups.clear();
}

function installHostHooks(): void {
  if (hooksInstalled) return;
  hooksInstalled = true;
  process.once("exit", killAllNow);
  for (const signal of HOST_SIGNALS) {
    const onSignal = (): void => {
      // Another handler owns this signal (Ctrl+C cancelling a turn, an orderly
      // shutdown): leave it to that one. Its process.exit reaches the exit
      // hook, and a re-raised signal finds this handler alone.
      if (process.listenerCount(signal) > 1) return;
      killAllNow();
      process.removeListener(signal, onSignal);
      process.kill(process.pid, signal);
    };
    process.on(signal, onSignal);
  }
}
