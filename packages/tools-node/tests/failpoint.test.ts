/**
 * Failpoints: the host is killed, or the disk refuses, in the middle.
 *
 * The two remaining places where an interruption could cost something the user
 * cannot get back. A patch already has its journal and its recovery suite; a
 * transcript and a process tree did not have a test that interrupts them on
 * purpose.
 *
 * The rule both share: a session that dies must leave state that the next run
 * can read and finish, never state that has to be repaired by hand.
 */

import { spawn } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  truncate,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readChatEvents } from "../src/chat/chatStore.js";
import { createTranscriptWriter } from "../src/chat/transcriptWriter.js";
import {
  BackgroundProcessManager,
  createBackgroundProcessTools,
} from "../src/execution/backgroundProcess.js";
import type { ShellIdentity } from "../src/execution/runCommand.js";

let workspace: string;

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), "localharness-failpoint-"));
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** The events a short session writes, one of them deliberately large. */
function sessionEvents(): Array<Record<string, unknown>> {
  return [
    { type: "chat_profile", profile: "alpha", seq: 1 },
    { type: "user_message", text: "analyse the project", seq: 2 },
    { type: "assistant_text", text: "guardo", seq: 3 },
    // A long observation is what makes a torn line likely: the bigger the
    // line, the wider the window in which a kill can land inside it.
    { type: "assistant_text", text: "x".repeat(200_000), seq: 4 },
    { type: "turn_stopped", reason: "completed", detail: "finish_reason=stop", seq: 5 },
  ];
}

describe("failpoint: the transcript write is interrupted", () => {
  it("keeps every complete event when the file is torn mid-line", async () => {
    const path = join(workspace, "chat.jsonl");
    const writer = createTranscriptWriter(path);
    for (const event of sessionEvents()) writer.listener(event as never);
    await writer.flush();

    const intact = await readChatEvents(path);
    expect(intact).toHaveLength(5);

    // Kill in the middle of the big append: the file now ends inside a JSON
    // string value, which is what a torn line really looks like.
    const lines = (await readFile(path, "utf8")).split("\n");
    const bytesBeforeBigLine = lines
      .slice(0, 3)
      .reduce((total, line) => total + Buffer.byteLength(line, "utf8") + 1, 0);
    await truncate(path, bytesBeforeBigLine + 50_000);
    expect((await stat(path)).size).toBe(bytesBeforeBigLine + 50_000);

    const recovered = await readChatEvents(path);
    // The torn event is gone — it was never complete — and everything written
    // before it is still there. Refusing the whole file would lose a chat that
    // is mostly intact, which is the difference between a resumable chat and a
    // lost one.
    expect(recovered).toHaveLength(3);
    expect(recovered.at(-1)?.type).toBe("assistant_text");
  });

  it("does not lose the session when the disk refuses the write", async () => {
    // A path that cannot be appended to: the closest portable stand-in for a
    // full disk or a revoked permission.
    const path = join(workspace, "occupied");
    await mkdir(path, { recursive: true });
    const writer = createTranscriptWriter(path);

    // The listener is called from the turn loop: it must not throw there, or
    // a persistence problem would take down a working session.
    expect(() => {
      for (const event of sessionEvents()) writer.listener(event as never);
    }).not.toThrow();

    // The error is not swallowed either: flush is where the host learns.
    await expect(writer.flush()).rejects.toThrow();
  });

  it("appends in order even when events arrive faster than the disk", async () => {
    const path = join(workspace, "ordered.jsonl");
    const writer = createTranscriptWriter(path);
    const many = Array.from({ length: 200 }, (_, index) => ({
      type: "assistant_text",
      text: `evento ${index}`,
      seq: index,
    }));
    // No awaiting between listener calls: this is exactly how the orchestrator
    // emits during a fast turn, and the writer's promise chain is what keeps
    // the file append-only rather than interleaved.
    for (const event of many) writer.listener(event as never);
    await writer.flush();

    const events = await readChatEvents(path);
    expect(events.map((event) => (event as { seq: number }).seq)).toEqual(
      many.map((event) => event.seq),
    );
  });
});

describe("failpoint: the host dies with processes running", () => {
  const nodeShell: ShellIdentity = {
    command: process.execPath,
    args: ["-e"],
    label: "node",
  };

  /** True while the OS still knows this pid. */
  function alive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  it("kills the tree it owns, and refuses to start another afterwards", async () => {
    const manager = new BackgroundProcessManager();
    const tools = createBackgroundProcessTools(workspace, nodeShell, manager);
    const start = tools.find((tool) => tool.spec.name === "start_process")!;

    const raw = await start.execute({
      command: "setInterval(() => console.log('vivo'), 50)",
    });
    expect(raw.error).toBeUndefined();
    const pid = manager.get(raw.verificationHint?.processId as string)?.pid;
    expect(typeof pid).toBe("number");
    expect(alive(pid!)).toBe(true);

    // The shutdown path a host runs when the window closes.
    await manager.closeAll();

    const deadline = Date.now() + 10_000;
    while (alive(pid!) && Date.now() < deadline) {
      await new Promise((wait) => setTimeout(wait, 50));
    }
    // An orphan here would keep running after the editor closed, invisible and
    // unkillable from the product.
    expect(alive(pid!), "the process outlived the session").toBe(false);

    // And the manager stays closed: a late tool call must fail honestly rather
    // than spawn something nobody will ever stop.
    const late = await start.execute({ command: "console.log('tardi')" });
    expect(late.error?.code).toBe("SESSION_CLOSED");
  }, 30_000);

  it("records what happens to a child when the host is killed outright", async () => {
    // The real failpoint: not a clean shutdown but a killed host. The child
    // here is a grandchild of the test — spawned by a Node process that this
    // test then kills without warning.
    //
    // What survives is decided by the platform, not by LocalHarness: no cleanup
    // runs, and there is no pid journal to reap from on the next start. On
    // Windows 11 the grandchild observed here did NOT survive; another OS, or
    // a child that holds a handle, may well differ. So this test asserts only
    // what is ours to guarantee — that nothing is left running when it ends —
    // and exists to keep the question visible rather than to pin an answer
    // the product does not control.
    const marker = join(workspace, "pid.txt");
    const script = `
      const { spawn } = require("node:child_process");
      const { writeFileSync } = require("node:fs");
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      writeFileSync(${JSON.stringify(marker)}, String(child.pid));
      setInterval(() => {}, 1000);
    `;
    const host = spawn(process.execPath, ["-e", script], { stdio: "ignore" });
    const deadline = Date.now() + 10_000;
    let childPid: number | undefined;
    while (childPid === undefined && Date.now() < deadline) {
      try {
        childPid = Number(await readFile(marker, "utf8"));
      } catch {
        await new Promise((wait) => setTimeout(wait, 50));
      }
    }
    expect(childPid).toBeGreaterThan(0);

    host.kill("SIGKILL");
    await new Promise((wait) => setTimeout(wait, 500));

    if (alive(childPid!)) {
      // An orphan on this platform: kill it here, because a test that leaks a
      // process is worse than the gap it was documenting.
      try {
        process.kill(childPid!, "SIGKILL");
      } catch {
        // gone between the check and the kill: nothing to clean up
      }
    }
    // Whatever the platform did, nothing is left running when this test ends.
    await new Promise((wait) => setTimeout(wait, 200));
    expect(alive(childPid!)).toBe(false);
  }, 30_000);
});
