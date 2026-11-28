/**
 * A command killed at its timeout, or by Stop, takes everything it started
 * with it — not the shell alone. Real processes, POSIX only: on Windows the
 * tree is ended by taskkill /T, which these tests do not exercise.
 *
 * Seen once: a Python build at forty threads, started by `bash -c`,
 * outlived the shell killed at 120 s and kept the machine loaded for four and
 * a half minutes.
 */

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BackgroundProcessManager } from "../src/execution/backgroundProcess.js";
import { ownsProcessGroup } from "../src/execution/process/processGroup.js";
import { resolveShell, runCommandTool } from "../src/execution/runCommand.js";

const posix = process.platform !== "win32";
const shell = resolveShell("auto");
const workspaces: string[] = [];
const survivors: number[] = [];

afterEach(async () => {
  // Never leave a stray process behind, whatever the assertions said.
  for (const pid of survivors.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  for (const ws of workspaces.splice(0)) await rm(ws, { recursive: true, force: true });
});

async function workspace(): Promise<string> {
  const ws = await mkdtemp(join(tmpdir(), "localharness-pgroup-"));
  workspaces.push(ws);
  return ws;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(predicate: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return predicate();
}

async function childPid(ws: string): Promise<number> {
  let pid = Number.NaN;
  await waitFor(async () => {
    try {
      pid = Number((await readFile(join(ws, "child.pid"), "utf8")).trim());
    } catch {
      return false;
    }
    return Number.isInteger(pid) && pid > 0;
  }, 10_000);
  expect(Number.isInteger(pid) && pid > 0).toBe(true);
  survivors.push(pid);
  return pid;
}

/**
 * A shell that starts a child and waits for it. The child ignores SIGTERM, so
 * only the SIGKILL after the grace can end it: the case of a program that
 * does not stop when asked.
 */
const STUBBORN_CHILD =
  `node -e "process.on('SIGTERM',function(){}); setInterval(function(){},1000)" & ` +
  "echo $! > child.pid; wait";

describe.runIf(posix)("a killed command takes its children with it", () => {
  it("kills the child that outlives the shell at the timeout", async () => {
    const ws = await workspace();
    const raw = await runCommandTool(ws, shell).execute({
      command: STUBBORN_CHILD,
      timeoutMs: 1_500,
    });
    expect(raw.error?.code).toBe("TIMEOUT");
    const pid = await childPid(ws);
    expect(await waitFor(() => !alive(pid), 5_000)).toBe(true);
  }, 30_000);

  it("kills the child on Stop as well", async () => {
    const ws = await workspace();
    const controller = new AbortController();
    const pending = runCommandTool(ws, shell).execute(
      { command: STUBBORN_CHILD, timeoutMs: 60_000 },
      { signal: controller.signal },
    );
    const pid = await childPid(ws);
    expect(alive(pid)).toBe(true);
    controller.abort();
    const raw = await pending;
    expect(raw.error?.code).toBe("CANCELLED");
    expect(await waitFor(() => !alive(pid), 5_000)).toBe(true);
  }, 30_000);

  it("does not kill what a finished command left running on purpose", async () => {
    const ws = await workspace();
    // Output redirected and detached from the pipes: the command's own choice.
    const raw = await runCommandTool(ws, shell).execute({
      command:
        `node -e "setInterval(function(){},1000)" > /dev/null 2>&1 < /dev/null & ` +
        "echo $! > child.pid",
    });
    expect(raw.error).toBeUndefined();
    const pid = await childPid(ws);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(alive(pid)).toBe(true);
  }, 30_000);

  it("stops a background process with its children", async () => {
    const ws = await workspace();
    const manager = new BackgroundProcessManager();
    try {
      const managed = manager.start(shell, STUBBORN_CHILD, ws);
      expect(ownsProcessGroup(managed.pid)).toBe(true);
      const pid = await childPid(ws);
      await manager.stop(managed);
      expect(await waitFor(() => !alive(pid), 5_000)).toBe(true);
    } finally {
      await manager.closeAll();
    }
  }, 30_000);
});
