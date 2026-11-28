/**
 * `localharness transcript reasoning`: the reasoning of each generation next
 * to its answer and tool calls, from a chat transcript and from a run
 * contract, plain or encrypted. The events come from a real orchestrator turn
 * with the reasoning record switched on, not from hand-written fixtures.
 */

import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Transcript, TurnOrchestrator, type GenerateFn } from "@localharness/core";
import { createRunProjectionState, projectTranscriptEvent } from "@localharness/host";
import {
  RunEventBuffer,
  type ChatMessage,
  type RawExecution,
  type ToolAdapter,
  type TranscriptEvent,
  type Verification,
} from "@localharness/protocol";
import { createChatStorage, unlockKeyring } from "@localharness/tools-node";
import { parseCliOptions, type StorageOptions, type TranscriptOptions } from "../src/options.js";
import { readPlainRecord, runStorageCommand } from "../src/storage.js";
import {
  parseRecordLines,
  reasoningPairs,
  runTranscriptReasoning,
} from "../src/transcriptReasoning.js";
import { testTempRoot } from "../../../test/tempRoot.js";

class Sink extends Writable {
  text = "";
  override _write(chunk: Buffer, _encoding: string, done: () => void): void {
    this.text += chunk.toString("utf8");
    done();
  }
}

const echoTool: ToolAdapter = {
  spec: {
    name: "echo",
    description: "test tool",
    parameters: { type: "object", properties: {} },
    readonly: true,
  },
  async execute(): Promise<RawExecution> {
    return {
      observations: [{ timestamp: "2026-11-20T00:00:00.000Z", message: "ran", source: "system" }],
      changedPaths: [],
    };
  },
  async verify(): Promise<Verification> {
    return { status: "success", details: "postcondition met" };
  },
};

/** One real turn: reason, call echo, reason, answer. */
async function recordedTurn(listener?: (event: TranscriptEvent) => void): Promise<readonly TranscriptEvent[]> {
  const replies: ChatMessage[] = [
    {
      role: "assistant",
      content: "Let me check.",
      reasoning_content: "Plan: call echo. password: hunter2hunter2",
      tool_calls: [{ id: "call_0", type: "function", function: { name: "echo", arguments: '{"say":"hi"}' } }],
    },
    { role: "assistant", content: "Done.", reasoning_content: "echo answered, I can stop." },
  ];
  let index = 0;
  const generate: GenerateFn = async () => {
    const message = structuredClone(replies[Math.min(index++, replies.length - 1)]!);
    return {
      message,
      finishReason: message.tool_calls ? "tool_calls" : "stop",
      metrics: { promptTokens: 10, completionTokens: 5 },
    };
  };
  const transcript = new Transcript(listener);
  await new TurnOrchestrator({
    generate,
    tools: [echoTool],
    transcript,
    policy: () => ({ ruling: "allowed", reason: "test" }),
    transcriptReasoning: { maxBytes: 262_144 },
  }).runTurn("check with echo");
  return transcript.all();
}

function projected(events: readonly TranscriptEvent[], listener?: (event: unknown) => void): RunEventBuffer {
  const stream = new RunEventBuffer("run-r", () => "2026-11-20T00:00:00.000Z", listener);
  stream.append("run_started", {
    profile: "lab",
    provider: { id: "llama.cpp", location: "local" },
    inputSource: "file",
    approvalMode: "deny",
  });
  const state = createRunProjectionState({ failClosedApprovals: true });
  for (const event of events) projectTranscriptEvent(event, stream, state);
  stream.append("run_finished", { outcome: "succeeded", reason: "completed", exitCode: 0 });
  return stream;
}

const EXPECTED_STEPS = [
  {
    generation: 1,
    reasoning: { text: "Plan: call echo. password: <redacted>", truncated: false, redactions: 1 },
    text: "Let me check.",
    actions: [{ tool: "echo", arguments: { say: "hi" }, status: "succeeded" }],
  },
  {
    generation: 2,
    reasoning: { text: "echo answered, I can stop.", truncated: false, redactions: 0 },
    text: "Done.",
    actions: [],
  },
];

const reasoningOptions = (input: string, format = "text"): TranscriptOptions =>
  parseCliOptions(["transcript", "reasoning", "--input", input, "--format", format]).transcriptCommand!;

describe("transcript reasoning: options", () => {
  it("defaults to text and accepts jsonl", () => {
    expect(parseCliOptions(["transcript", "reasoning", "--input", "a.jsonl"]).transcriptCommand).toMatchObject({
      subcommand: "reasoning",
      format: "text",
    });
    expect(reasoningOptions("a.jsonl", "jsonl").format).toBe("jsonl");
  });

  it("rejects the replay formats and a missing input", () => {
    expect(() => reasoningOptions("a.jsonl", "canonical")).toThrow(/text or jsonl/u);
    expect(() => parseCliOptions(["transcript", "reasoning"])).toThrow(/--input/u);
    expect(() => parseCliOptions(["transcript", "replay", "--input", "a", "--format", "text"])).toThrow();
  });
});

describe("transcript reasoning: pairing", () => {
  it("pairs reasoning, answer and tool calls in a chat transcript", async () => {
    const report = reasoningPairs(JSON.parse(JSON.stringify(await recordedTurn())));
    expect(report.source).toBe("chat");
    expect(report.prompts).toEqual(["check with echo"]);
    expect(report.steps).toMatchObject(EXPECTED_STEPS);
    expect(report.stop).toMatch(/^completed/u);
  });

  it("pairs the same way in the run contract", async () => {
    const stream = projected(await recordedTurn());
    const report = reasoningPairs(JSON.parse(JSON.stringify(stream.all())));
    expect(report.source).toBe("run");
    expect(report.steps).toMatchObject(EXPECTED_STEPS);
    expect(report.stop).toBe("succeeded: completed");
  });

  it("skips a torn tail instead of failing", () => {
    const { events, skipped } = parseRecordLines('{"type":"user_message","text":"x"}\n{"type":"assist');
    expect(events).toHaveLength(1);
    expect(skipped).toBe(1);
  });
});

describe("transcript reasoning: the command", () => {
  let dir: string;
  beforeEach(async () => {
    await mkdir(testTempRoot(), { recursive: true });
    dir = await mkdtemp(join(testTempRoot(), "reasoning-cli-"));
  });

  const plainIo = () => {
    const stdout = new Sink();
    const stderr = new Sink();
    return {
      stdout,
      stderr,
      read: async (path: string) => {
        try {
          return await readFile(path, "utf8");
        } catch {
          return 2;
        }
      },
    };
  };

  it("prints text and jsonl from a plain chat transcript", async () => {
    const path = join(dir, "chat.jsonl");
    const events = await recordedTurn();
    await writeFile(path, events.map((event) => `${JSON.stringify(event)}\n`).join(""));

    const text = plainIo();
    expect(await runTranscriptReasoning(reasoningOptions(path), text)).toBe(0);
    expect(text.stdout.text).toContain("── generation 1 ──");
    expect(text.stdout.text).toContain("reasoning (41 bytes, 1 masked):");
    expect(text.stdout.text).toContain('action: echo {"say":"hi"} -> succeeded');
    expect(text.stdout.text).not.toContain("hunter2");
    expect(text.stderr.text).toBe("");

    const jsonl = plainIo();
    expect(await runTranscriptReasoning(reasoningOptions(path, "jsonl"), jsonl)).toBe(0);
    const lines = jsonl.stdout.text.trim().split("\n").map((line) => JSON.parse(line));
    expect(lines.map((line) => line.kind)).toEqual(["transcript", "generation", "generation", "end"]);
    expect(lines[1]).toMatchObject({ kind: "generation", ...EXPECTED_STEPS[0] });
  });

  it("says why the reasoning is missing, and still lists the actions", async () => {
    const path = join(dir, "old.jsonl");
    const events = (await recordedTurn()).filter((event) => event.type !== "assistant_reasoning");
    await writeFile(path, events.map((event) => `${JSON.stringify(event)}\n`).join(""));
    const io = plainIo();
    expect(await runTranscriptReasoning(reasoningOptions(path), io)).toBe(0);
    expect(io.stderr.text).toMatch(/no reasoning recorded.*transcripts\.reasoning: true/u);
    expect(io.stdout.text).toContain("action: echo");
  });

  it("exits 1 on a file with no events and 2 on a missing one", async () => {
    const empty = join(dir, "empty.jsonl");
    await writeFile(empty, "\n");
    expect(await runTranscriptReasoning(reasoningOptions(empty), plainIo())).toBe(1);
    expect(await runTranscriptReasoning(reasoningOptions(join(dir, "missing.jsonl")), plainIo())).toBe(2);
  });
});

describe("transcript reasoning: encrypted records", () => {
  let home: string;
  let previousHome: string | undefined;
  let env: NodeJS.ProcessEnv;
  let keyringPath: string;

  beforeEach(async () => {
    await mkdir(testTempRoot(), { recursive: true });
    home = await mkdtemp(join(testTempRoot(), "reasoning-enc-"));
    await mkdir(join(home, ".localharness"), { recursive: true });
    const config = join(home, ".localharness", "config.yaml");
    await writeFile(
      config,
      [
        "defaultProfile: work",
        "profiles:",
        "  work:",
        "    model:",
        "      apiBase: http://127.0.0.1:9",
        "    transcripts:",
        "      maxTotalBytes: 67108864",
        "      reasoning: true",
        "    storage:",
        "      encryption: required",
        "",
      ].join("\n"),
    );
    previousHome = process.env.HOME;
    process.env.HOME = home;
    env = { HOME: home, LOCALHARNESS_CONFIG: config };
    keyringPath = join(home, ".localharness", "keyring.json");
  });

  afterEach(() => {
    process.env.HOME = previousHome;
  });

  function io(answers: string[]) {
    return {
      stdout: new Sink(),
      stderr: new Sink(),
      env,
      keyringPath,
      prompt: async () => answers.shift(),
    };
  }

  it("stores the reasoning encrypted, chat and run alike, and reads it back with the key", { timeout: 30_000 }, async () => {
    const init = parseCliOptions(["storage", "init"]).storageCommand as StorageOptions;
    expect(await runStorageCommand(init, io(["a passphrase", "a passphrase"]))).toBe(0);
    const keys = (await unlockKeyring({ path: keyringPath, prompt: async () => "a passphrase" }))!;
    const store = createChatStorage({
      transcriptsDirectory: join(home, "chats"),
      runsDirectory: join(home, "runs"),
      encryption: "required",
      keys,
    });

    const chat = store.openWriter("/w/p");
    const events = await recordedTurn(chat.listener);
    await chat.flush();
    const sink = (await store.openRunSink("run-r"))!;
    projected(events, (event) => sink.append(event));
    await sink.flush();
    await sink.close();
    const runPath = join(home, "runs", "run-r.jsonl");

    for (const path of [chat.filePath, runPath]) {
      const raw = await readFile(path, "utf8");
      expect(raw).not.toContain("call echo");
      expect(raw).not.toContain("I can stop");
      const access = io(["a passphrase"]);
      const out = { stdout: new Sink(), stderr: new Sink(), read: (file: string) => readPlainRecord(file, access) };
      expect(await runTranscriptReasoning(reasoningOptions(path, "jsonl"), out)).toBe(0);
      const steps = out.stdout.text
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .filter((line) => line.kind === "generation");
      expect(steps).toMatchObject(EXPECTED_STEPS);
    }
    expect((await store.readEvents(chat.filePath)).filter((event) => event.type === "assistant_reasoning")).toHaveLength(2);
  });
});
