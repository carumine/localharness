/**
 * Background-process tools against REAL child processes: a scripted shell
 * identity (`node -e`) keeps the tests fast and identical across platforms
 * while exercising true spawn/kill/exit behavior, per the project rule that
 * process lifecycles are never validated against mocks alone.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ToolAdapter } from "@localharness/protocol";
import {
  BackgroundProcessManager,
  createBackgroundProcessTools,
  RingLog,
} from "../src/execution/backgroundProcess.js";
import type { ShellIdentity } from "../src/execution/runCommand.js";

const nodeShell: ShellIdentity = {
  command: process.execPath,
  args: ["-e"],
  label: "node",
};

let workspace: string;
let manager: BackgroundProcessManager;
let tools: ToolAdapter[];

function tool(name: string): ToolAdapter {
  const found = tools.find((candidate) => candidate.spec.name === name);
  if (!found) throw new Error(`missing tool ${name}`);
  return found;
}

function systemMessages(raw: { observations: Array<{ source: string; message: string }> }): string {
  return raw.observations.map((entry) => `${entry.source}: ${entry.message}`).join("\n");
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  expect(predicate()).toBe(true);
}

async function startedId(command: string): Promise<string> {
  const raw = await tool("start_process").execute({ command });
  expect(raw.error).toBeUndefined();
  const id = raw.verificationHint?.processId;
  expect(typeof id).toBe("string");
  return id as string;
}

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), "localharness-bgproc-"));
  manager = new BackgroundProcessManager();
  tools = createBackgroundProcessTools(workspace, nodeShell, manager);
});

afterEach(async () => {
  await manager.closeAll();
  await rm(workspace, { recursive: true, force: true });
});

describe("start/read/stop lifecycle", () => {
  it("keeps a server-like process alive across reads and kills it verifiably", async () => {
    const id = await startedId(
      "let n = 0; setInterval(() => console.log('tick', ++n), 40);",
    );
    const startRaw = await tool("start_process").execute({
      command: "console.log('sibling'); setInterval(() => {}, 1000);",
    });
    expect(startRaw.error).toBeUndefined();

    const startVerify = await tool("start_process").verify(
      { command: "irrelevant" },
      { observations: [], changedPaths: [], verificationHint: { processId: id } },
    );
    expect(startVerify.status).toBe("success");
    expect(startVerify.details).toContain("running");

    // Wait for the output, not for a duration. The interval prints every 40 ms,
    // but a cold child process on a loaded machine can take longer to reach its
    // first line than any fixed sleep allows — and this test is about a read
    // seeing live output, not about how fast Node starts today. Reads return
    // only what is new, so the one that finds the tick is the one that assert.
    let read = await tool("read_process_output").execute({ id });
    const deadline = Date.now() + 15_000;
    while (!systemMessages(read).includes("tick") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      read = await tool("read_process_output").execute({ id });
    }
    expect(read.error).toBeUndefined();
    expect(systemMessages(read)).toContain("tick");
    expect(systemMessages(read)).toContain("running");

    const stop = await tool("stop_process").execute({ id });
    expect(stop.error).toBeUndefined();
    const stopVerify = await tool("stop_process").verify({ id }, stop);
    expect(stopVerify.status).toBe("success");
    expect(stopVerify.details).toContain("no longer running");

    // A later read stays honest about the exit instead of erroring.
    const afterStop = await tool("read_process_output").execute({ id });
    expect(afterStop.error).toBeUndefined();
    expect(systemMessages(afterStop)).toContain("exited");
  });

  it("fails verification when the command dies immediately with a non-zero code", async () => {
    const raw = await tool("start_process").execute({
      command: "console.error('boom'); process.exit(3);",
    });
    expect(raw.error).toBeUndefined();
    const id = raw.verificationHint?.processId;
    expect(typeof id).toBe("string");
    await waitUntil(() => manager.get(id as string)?.exit !== undefined);
    const verify = await tool("start_process").verify({}, raw);
    expect(verify.status).toBe("failure");
    expect(verify.details).toContain("code 3");
  });

  it("accepts a short-lived command that exits cleanly", async () => {
    const raw = await tool("start_process").execute({
      command: "console.log('done'); process.exit(0);",
    });
    const id = raw.verificationHint?.processId;
    expect(typeof id).toBe("string");
    await waitUntil(() => manager.get(id as string)?.exit !== undefined);
    const verify = await tool("start_process").verify({}, raw);
    expect(verify.status).toBe("success");
    expect(verify.details).toContain("code 0");
  });

  it("pages new output only once and reports remaining buffered chars", async () => {
    const id = await startedId(
      "process.stdout.write('x'.repeat(10000)); setInterval(() => {}, 1000);",
    );
    await waitUntil(() => (manager.get(id)?.stdout.total ?? 0) >= 10_000);

    const first = await tool("read_process_output").execute({ id });
    const firstText = systemMessages(first);
    expect(firstText).toContain("more chars buffered");
    const second = await tool("read_process_output").execute({ id });
    const secondText = systemMessages(second);
    // The second page continues, it does not repeat the first one.
    expect(secondText).not.toContain("more chars buffered");
    expect(secondText).toContain("x");
  });

  it("refuses unknown ids with the known-process inventory", async () => {
    const raw = await tool("read_process_output").execute({ id: "proc-99" });
    expect(raw.error?.code).toBe("UNKNOWN_PROCESS");
    expect(raw.error?.message).toContain("known:");
  });

  it("bounds concurrent processes and frees a slot after stop", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      ids.push(await startedId("setInterval(() => {}, 1000);"));
    }
    const fifth = await tool("start_process").execute({
      command: "setInterval(() => {}, 1000);",
    });
    expect(fifth.error?.code).toBe("TOO_MANY_PROCESSES");

    await tool("stop_process").execute({ id: ids[0]! });
    const retry = await tool("start_process").execute({
      command: "setInterval(() => {}, 1000);",
    });
    expect(retry.error).toBeUndefined();
  });
});

describe("await_process_output", () => {
  it("returns as soon as the awaited line appears, with the process still alive", async () => {
    const id = await startedId(
      "setTimeout(() => console.log('Server listening on 3000'), 120);" +
        "setInterval(() => {}, 1000);",
    );
    const startedAt = Date.now();
    const raw = await tool("await_process_output").execute({
      id,
      until: "listening on",
      timeout_ms: 5000,
    });
    const elapsed = Date.now() - startedAt;

    expect(raw.error).toBeUndefined();
    expect(raw.verificationHint?.reason).toBe("matched");
    // The point of the tool: it came back on the event, not on the deadline.
    expect(elapsed).toBeLessThan(3000);
    const text = systemMessages(raw);
    expect(text).toContain("Server listening on 3000");
    expect(text).toContain("running");

    const verify = await tool("await_process_output").verify({ id }, raw);
    expect(verify.status).toBe("success");
    expect(verify.details).toContain("matched");
  });

  it("matches a regular expression against output lines", async () => {
    const id = await startedId(
      "setTimeout(() => console.log('build ready in 42ms'), 80); setInterval(() => {}, 1000);",
    );
    const raw = await tool("await_process_output").execute({
      id,
      until: "ready in \\d+ms",
      regex: true,
      timeout_ms: 5000,
    });
    expect(raw.error).toBeUndefined();
    expect(raw.verificationHint?.reason).toBe("matched");
    expect(systemMessages(raw)).toContain("build ready in 42ms");
  });

  it("matches a line that has no trailing newline yet", async () => {
    const id = await startedId(
      "process.stdout.write('waiting for connections>'); setInterval(() => {}, 1000);",
    );
    const raw = await tool("await_process_output").execute({
      id,
      until: "connections>",
      timeout_ms: 5000,
    });
    expect(raw.error).toBeUndefined();
    expect(raw.verificationHint?.reason).toBe("matched");
  });

  it("finds the awaited text on stderr too", async () => {
    const id = await startedId(
      "setTimeout(() => console.error('FAIL src/thing.test.ts'), 80); setInterval(() => {}, 1000);",
    );
    const raw = await tool("await_process_output").execute({
      id,
      until: "FAIL",
      timeout_ms: 5000,
    });
    expect(raw.error).toBeUndefined();
    expect(systemMessages(raw)).toContain("in stderr");
  });

  it("fails when the process dies before the awaited text ever appears", async () => {
    const id = await startedId("console.log('starting up'); process.exit(0);");
    const raw = await tool("await_process_output").execute({
      id,
      until: "never printed",
      timeout_ms: 5000,
    });
    expect(raw.error?.code).toBe("AWAIT_PROCESS_EXITED");
    // The output it DID produce still reaches the model.
    expect(systemMessages(raw)).toContain("starting up");
    const verify = await tool("await_process_output").verify({ id }, raw);
    expect(verify.status).toBe("failure");
    expect(verify.details).toContain("never observed");
  });

  // Seen with a local model: a wait that timed out on a run still in progress came back
  // as failed, and the model wrote its report without the run's result.
  it("reports a timeout on a process that is still running as unfinished, not as failed", async () => {
    const id = await startedId("setInterval(() => {}, 1000);");
    const raw = await tool("await_process_output").execute({
      id,
      until: "nothing prints this",
      timeout_ms: 300,
    });
    expect(raw.error).toBeUndefined();
    expect(raw.verificationHint?.reason).toBe("timeout");
    expect(raw.verificationHint?.stillRunning).toBe(true);
    // Never a silent success: the model is told the run has not finished.
    expect(systemMessages(raw)).toContain('STILL RUNNING: "nothing prints this" has not appeared yet');
    expect(systemMessages(raw)).toContain("do not report on this process before it exits");
    const verify = await tool("await_process_output").verify({ id }, raw);
    expect(verify.status).toBe("success");
    expect(verify.details).toContain("STILL RUNNING");
    expect(verify.details).toContain("returned because: timeout");
  });

  it("honours the timeout asked for up to the host's ceiling, and says when it was capped", async () => {
    const long = createBackgroundProcessTools(workspace, nodeShell, manager, {
      maxAwaitMs: 600_000,
    }).find((candidate) => candidate.spec.name === "await_process_output")!;
    // The ceiling is stated to the model in the schema.
    expect(JSON.stringify(long.spec.parameters)).toContain("100..600000 ms");
    expect(JSON.stringify(tool("await_process_output").spec.parameters)).toContain("100..120000 ms");

    const { parseAwaitRequest } = await import("../src/execution/process/watch.js");
    // What a local model asked for, under a profile ceiling of 20 minutes.
    expect(parseAwaitRequest({ timeout_ms: 420_000 }, 1_200_000)).toMatchObject({ timeoutMs: 420_000 });
    expect(parseAwaitRequest({ timeout_ms: 420_000 }, 1_200_000).cappedFrom).toBeUndefined();
    expect(parseAwaitRequest({ timeout_ms: 600_000 })).toMatchObject({
      timeoutMs: 120_000,
      cappedFrom: 600_000,
    });

    // A ceiling below the built-in two minutes does not shorten the wait.
    const short = createBackgroundProcessTools(workspace, nodeShell, manager, { maxAwaitMs: 1_000 })
      .find((candidate) => candidate.spec.name === "await_process_output")!;
    expect(JSON.stringify(short.spec.parameters)).toContain("100..120000 ms");

    const id = await startedId("setTimeout(() => console.log('ready'), 100); setInterval(() => {}, 1000);");
    const raw = await long.execute({ id, until: "ready", timeout_ms: 420_000 });
    expect(raw.error).toBeUndefined();
    expect(raw.verificationHint?.reason).toBe("matched");
    expect(systemMessages(raw)).not.toContain("more than one wait may last");
  });

  it("names the processes that were started and never read, once", async () => {
    expect(tool("start_process").pendingNotice?.()).toBeUndefined();
    const read = await startedId("console.log('read me'); setInterval(() => {}, 1000);");
    const ignored = await startedId("console.log('34 passed'); setInterval(() => {}, 1000);");
    await tool("read_process_output").execute({ id: read });

    const notice = tool("start_process").pendingNotice?.();
    expect(notice).toContain("background processes whose output was never read");
    expect(notice).toContain(`- ${ignored}, running`);
    expect(notice).toContain("34 passed");
    expect(notice).not.toContain(`- ${read},`);
    expect(notice).toContain("read it now and correct the answer");
    // Said once: a notice, not a gate the turn has to pass.
    expect(tool("start_process").pendingNotice?.()).toBeUndefined();
    // Awaiting counts as looking, and so does stopping.
    const awaited = await startedId("setInterval(() => {}, 1000);");
    await tool("await_process_output").execute({ id: awaited, timeout_ms: 100 });
    const stopped = await startedId("setInterval(() => {}, 1000);");
    await tool("stop_process").execute({ id: stopped });
    expect(tool("start_process").pendingNotice?.()).toBeUndefined();
  });

  it("returns once output settles when asked to wait for quiet", async () => {
    const id = await startedId(
      "console.log('line one'); console.log('line two'); setInterval(() => {}, 1000);",
    );
    const startedAt = Date.now();
    const raw = await tool("await_process_output").execute({
      id,
      idle_ms: 200,
      timeout_ms: 5000,
    });
    const elapsed = Date.now() - startedAt;

    expect(raw.error).toBeUndefined();
    expect(raw.verificationHint?.reason).toBe("idle");
    // Quiet is measured from the start of the wait, never claimed instantly.
    expect(elapsed).toBeGreaterThanOrEqual(180);
    expect(elapsed).toBeLessThan(3000);
    expect(systemMessages(raw)).toContain("line two");
    const verify = await tool("await_process_output").verify({ id }, raw);
    expect(verify.status).toBe("success");
  });

  it("waits for a run to finish and keeps the non-zero exit a failure", async () => {
    const id = await startedId(
      "setTimeout(() => { console.log('2 tests failed'); process.exit(1); }, 100);",
    );
    const raw = await tool("await_process_output").execute({ id, timeout_ms: 5000 });
    expect(raw.verificationHint?.reason).toBe("exited");
    expect(raw.error?.code).toBe("EXIT_NONZERO");
    expect(systemMessages(raw)).toContain("2 tests failed");
  });

  it("succeeds on a clean exit when nothing in particular was awaited", async () => {
    const id = await startedId(
      "setTimeout(() => { console.log('all good'); process.exit(0); }, 80);",
    );
    const raw = await tool("await_process_output").execute({ id, timeout_ms: 5000 });
    expect(raw.error).toBeUndefined();
    expect(raw.verificationHint?.reason).toBe("exited");
    const verify = await tool("await_process_output").verify({ id }, raw);
    expect(verify.status).toBe("success");
    expect(verify.details).toContain("exited");
  });

  it("shares one cursor with read_process_output: no repeats, no gaps", async () => {
    const id = await startedId(
      "console.log('alpha'); setTimeout(() => console.log('beta'), 250);" +
        "setInterval(() => {}, 1000);",
    );
    const awaited = await tool("await_process_output").execute({
      id,
      until: "alpha",
      timeout_ms: 5000,
    });
    expect(systemMessages(awaited)).toContain("alpha");

    await waitUntil(() =>
      (manager.get(id)?.stdout.sliceFrom(0).text ?? "").includes("beta"),
    );
    const read = await tool("read_process_output").execute({ id });
    const readText = systemMessages(read);
    expect(readText).toContain("beta");
    // "alpha" survives only inside the match note of the previous call, never
    // as re-delivered output here.
    expect(readText).not.toContain("alpha");
  });

  it("rejects an unparseable regex before running anything", async () => {
    const id = await startedId("setInterval(() => {}, 1000);");
    const raw = await tool("await_process_output").execute({
      id,
      until: "(unclosed",
      regex: true,
    });
    expect(raw.error?.code).toBe("INVALID_ARGS");
    expect(raw.error?.message).toContain("regular expression");
  });

  it("kills a catastrophically backtracking pattern instead of freezing", async () => {
    const id = await startedId(
      `console.log('${"a".repeat(2000)}!'); setInterval(() => {}, 1000);`,
    );
    await waitUntil(() => (manager.get(id)?.stdout.total ?? 0) > 0);
    const raw = await tool("await_process_output").execute({
      id,
      until: "(a+)+$",
      regex: true,
      timeout_ms: 10_000,
    });
    expect(raw.error?.code).toBe("REGEX_TIMEOUT");
  });
});

describe("live output ticker", () => {
  it("feeds host UIs bounded lines and survives a throwing listener", async () => {
    const events: Array<{ id: string; stream: string; text: string }> = [];
    let thrown = 0;
    const ticking = new BackgroundProcessManager({
      onOutput: (event) => {
        events.push(event);
        thrown += 1;
        throw new Error("a broken UI listener must not break the process");
      },
    });
    const tickingTools = createBackgroundProcessTools(workspace, nodeShell, ticking);
    try {
      const started = await tickingTools[0]!.execute({
        command: "console.log('compiling…'); setInterval(() => {}, 1000);",
      });
      const id = started.verificationHint?.processId as string;
      const raw = await tickingTools
        .find((candidate) => candidate.spec.name === "await_process_output")!
        .execute({ id, until: "compiling", timeout_ms: 5000 });

      expect(raw.error).toBeUndefined();
      expect(thrown).toBeGreaterThan(0);
      expect(events[0]).toMatchObject({ id, stream: "stdout", text: "compiling…" });
      // The buffered output is untouched by the listener blowing up.
      expect(systemMessages(raw)).toContain("compiling…");
    } finally {
      await ticking.closeAll();
    }
  });
});

describe("RingLog", () => {
  it("drops oldest chars while keeping absolute accounting", () => {
    const ring = new RingLog(10);
    ring.append("0123456789");
    ring.append("abcde");
    // Reader starting at 0 lost the first five chars and is told so.
    const read = ring.readFrom(0);
    expect(read.droppedChars).toBe(5);
    expect(read.text).toBe("56789abcde");
    expect(read.nextCursor).toBe(15);
    // A caught-up reader sees nothing new and nothing dropped.
    const again = ring.readFrom(read.nextCursor);
    expect(again).toEqual({ text: "", nextCursor: 15, droppedChars: 0 });
  });
});
