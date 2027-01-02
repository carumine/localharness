import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeScriptedLspServer } from "./fixtures/scriptedLspServer.js";
import {
  connectLspServers,
  LSP_IDLE_TIMEOUT_MS,
  LSP_MAX_FAILED_STARTS,
  LSP_WARM_EVICTS_AFTER_MS,
  type LspRuntime,
} from "../src/lsp/servers.js";

interface RecordedEvent {
  event: string;
  pid: number;
  cwd: string;
  rootUri?: string;
}

let workspace: string;
let serverPath: string;
let logPath: string;
let runtime: LspRuntime | undefined;
let lifecycle: string[] = [];

beforeEach(async () => {
  lifecycle = [];
  workspace = await mkdtemp(join(tmpdir(), "localharness-lsp-on-demand-"));
  serverPath = await writeScriptedLspServer(workspace);
  logPath = join(workspace, "server-events.jsonl");
});

afterEach(async () => {
  vi.useRealTimers();
  await runtime?.close();
  runtime = undefined;
  await rm(workspace, { recursive: true, force: true });
});

async function connect(mode = "normal"): Promise<LspRuntime> {
  runtime = await connectLspServers(
    {
      servers: {
        scripted: {
          command: process.execPath,
          args: [serverPath, workspace, mode, logPath],
          extensions: [".ts"],
        },
      },
    },
    workspace,
    { onServerEvent: (event) => lifecycle.push(event.kind), restartBackoffMs: [0, 60_000] },
  );
  return runtime;
}

async function project(name: string): Promise<string> {
  const root = join(workspace, name);
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "package.json"), "{}", "utf8");
  await writeFile(join(root, "src", "a.ts"), "const a = 1;\n", "utf8");
  return root;
}

async function records(): Promise<RecordedEvent[]> {
  try {
    const text = await readFile(logPath, "utf8");
    return text
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as RecordedEvent);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function waitFor(
  predicate: (events: RecordedEvent[]) => boolean,
  timeoutMs = 5_000,
): Promise<RecordedEvent[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const current = await records();
    if (predicate(current)) return current;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for LSP events: ${JSON.stringify(current)}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function diagnostics(file: string) {
  if (!runtime?.bridge) throw new Error("LSP bridge missing");
  return runtime.bridge.execute("get_diagnostics", { file });
}

describe("on-demand LSP lifecycle", () => {
  it("starts no child at connect, then one at the project root and reuses it", async () => {
    const root = await project("project");
    await writeFile(join(root, "src", "b.ts"), "const b = 2;\n", "utf8");
    const connected = await connect();
    expect(connected.failures).toEqual([]);
    expect(connected.summaries).toEqual(["scripted: on demand (.ts)"]);
    expect(await records()).toEqual([]);

    const first = await diagnostics("project/src/a.ts");
    expect(first.success).toBe(true);
    let current = await records();
    expect(current.filter((event) => event.event === "spawn")).toHaveLength(1);
    expect(current.filter((event) => event.event === "initialize")).toHaveLength(1);
    expect(current.find((event) => event.event === "initialize")?.rootUri).toBe(
      pathToFileURL(root).toString(),
    );
    expect(current.find((event) => event.event === "initialize")?.cwd).toBe(root);

    const second = await diagnostics("project/src/b.ts");
    expect(second.success).toBe(true);
    current = await records();
    expect(current.filter((event) => event.event === "spawn")).toHaveLength(1);
    expect(current.filter((event) => event.event === "initialize")).toHaveLength(1);
  });

  it("evicts the least recently used root when a third root starts", async () => {
    const first = await project("one");
    const second = await project("two");
    const third = await project("three");
    await connect();
    expect((await diagnostics("one/src/a.ts")).success).toBe(true);
    expect((await diagnostics("two/src/a.ts")).success).toBe(true);
    // Make one the most recently used root; two is now the LRU root.
    expect((await diagnostics("one/src/a.ts")).success).toBe(true);
    expect((await diagnostics("three/src/a.ts")).success).toBe(true);

    const current = await waitFor((events) =>
      events.some((event) => event.event === "exit"),
    );
    const initialized = current.filter((event) => event.event === "initialize");
    expect(initialized).toHaveLength(3);
    const secondInitialization = initialized.find(
      (event) => event.rootUri === pathToFileURL(second).toString(),
    );
    expect(secondInitialization).toBeDefined();
    expect(
      current.some(
        (event) =>
          event.event === "exit" && event.pid === secondInitialization!.pid,
      ),
    ).toBe(true);
    expect(initialized.map((event) => event.rootUri).sort()).toEqual(
      [first, second, third].map((root) => pathToFileURL(root).toString()).sort(),
    );
  });

  it("closes an idle process using fake time", async () => {
    await project("project");
    vi.useFakeTimers();
    await connect();
    expect((await diagnostics("project/src/a.ts")).success).toBe(true);
    expect((await records()).filter((event) => event.event === "spawn")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(LSP_IDLE_TIMEOUT_MS);
    vi.useRealTimers();
    const current = await waitFor((events) => events.some((event) => event.event === "exit"));
    expect(current.filter((event) => event.event === "spawn")).toHaveLength(1);
  });

  it("shares one start between warm and an immediate operation", async () => {
    await project("project");
    const connected = await connect();
    connected.warm("project/src/a.ts");
    expect((await diagnostics("project/src/a.ts")).success).toBe(true);
    const current = await records();
    expect(current.filter((event) => event.event === "spawn")).toHaveLength(1);
    expect(current.filter((event) => event.event === "initialize")).toHaveLength(1);
  });

  it("never closes a root with an operation in flight", async () => {
    for (const name of ["one", "two", "three"]) {
      await writeFile(join(await project(name), "src", "busy.ts"), "const b = 1;\n", "utf8");
    }
    await connect();
    const results = await Promise.all(["one", "two", "three"].map((name) => diagnostics(`${name}/src/busy.ts`)));
    expect(results.map((result) => result.success)).toEqual([true, true, true]);
    // Over the cap only while all three were busy.
    const current = await waitFor((events) => events.some((event) => event.event === "exit"));
    expect(current.filter((event) => event.event === "spawn")).toHaveLength(3);
  });

  it("a warm-up does not take the place of a root in recent use", async () => {
    for (const name of ["one", "two", "three"]) await project(name);
    const connected = await connect();
    await diagnostics("one/src/a.ts");
    await diagnostics("two/src/a.ts");
    connected.warm("three/src/a.ts");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect((await records()).filter((event) => event.event === "spawn")).toHaveLength(2);

    const now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now + LSP_WARM_EVICTS_AFTER_MS + 1_000);
    connected.warm("three/src/a.ts");
    vi.restoreAllMocks();
    const current = await waitFor((events) => events.filter((event) => event.event === "initialize").length === 3);
    expect(current.filter((event) => event.event === "exit")).toHaveLength(1);
  });

  it("stops trying a server that cannot start, and says so once", async () => {
    await project("project");
    const connected = await connect("die-init");
    for (let index = 0; index < LSP_MAX_FAILED_STARTS + 2; index += 1) {
      expect((await diagnostics("project/src/a.ts")).success).toBe(false);
    }
    expect((await records()).filter((event) => event.event === "spawn")).toHaveLength(LSP_MAX_FAILED_STARTS);
    expect(connected.failures.map((failure) => failure.server)).toEqual(["scripted"]);
    expect(connected.summaries[0]).toContain("scripted: FAILED");
    expect(lifecycle).toEqual(["failed"]);
  });

  it("forgets a failed start once the server works", async () => {
    await project("project");
    const connected = await connect("die-init");
    expect((await diagnostics("project/src/a.ts")).success).toBe(false);
    expect(connected.failures).toHaveLength(1);
    await writeFile(join(workspace, "start-ok.flag"), "", "utf8");
    expect((await diagnostics("project/src/a.ts")).success).toBe(true);
    expect(connected.failures).toEqual([]);
    expect(connected.summaries).toEqual(["scripted: on demand (.ts)"]);
  });

  it("does not report a crash in its cooldown as a server that cannot start", async () => {
    await project("project");
    const connected = await connect();
    expect((await diagnostics("project/src/a.ts")).success).toBe(true);
    for (let crash = 0; crash < 2; crash += 1) {
      const alive = (await records()).filter((event) => event.event === "spawn").at(-1)!;
      process.kill(alive.pid, "SIGKILL");
      const dead = lifecycle.filter((kind) => kind === "died").length;
      while (lifecycle.filter((kind) => kind === "died").length === dead) await new Promise((resolve) => setTimeout(resolve, 10));
      await diagnostics("project/src/a.ts");
    }
    const waiting = await diagnostics("project/src/a.ts");
    expect(waiting.success).toBe(false);
    if (!waiting.success) expect(waiting.error.message).toContain("restart is allowed in");
    expect(connected.failures).toEqual([]);
    expect(lifecycle).toEqual(["died", "restarted", "died"]);
  });

  it("uses the real project root through a symbolic link", async (context) => {
    if (process.platform === "win32") context.skip();
    const root = await project("real");
    await symlink(root, join(workspace, "alias"), "dir");
    await connect();
    expect((await diagnostics("alias/src/a.ts")).success).toBe(true);
    const current = await records();
    expect(current.find((event) => event.event === "initialize")?.rootUri).toBe(
      pathToFileURL(root).toString(),
    );
  });

  it("close during initialization leaves no child process", async () => {
    await project("project");
    const connected = await connect("slow-init");
    const pending = diagnostics("project/src/a.ts");
    const current = await waitFor((events) =>
      events.some((event) => event.event === "initialize"),
    );
    const spawned = current.find((event) => event.event === "spawn")!;
    await connected.close();
    const result = await pending;
    expect(result.success).toBe(false);
    expect(() => process.kill(spawned.pid, 0)).toThrow();
  });
});
