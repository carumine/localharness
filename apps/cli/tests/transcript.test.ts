/**
 * `localharness transcript` — the read-only half of the run contract.
 *
 * Two things are under test and they are easy to conflate. One is whether the
 * command reads a transcript correctly. The other is whether it stays
 * read-only: audit replay that quietly wrote something would be worthless as
 * evidence, so a test here watches the directory as well as the output.
 */

import { mkdir, mkdtemp, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RunEventBuffer, canonicalRunTranscript, parseRunJsonl } from "@localharness/protocol";
import { CliUsageError, parseCliOptions } from "../src/options.js";
import { runTranscriptCommand, TRANSCRIPT_EXIT } from "../src/transcript.js";
import { testTempRoot } from "../../../test/tempRoot.js";

async function workspace(): Promise<string> {
  await mkdir(testTempRoot(), { recursive: true });
  return mkdtemp(join(testTempRoot(), "transcript-"));
}

/** A complete, valid run: user message, answer, success. */
function completeRun(): string {
  const stream = new RunEventBuffer("run-fixture", () => "2026-08-22T10:00:00.000Z");
  stream.append("run_started", {
    profile: "local",
    provider: { id: "llama.cpp", location: "local", model: "fake" },
    inputSource: "file",
    approvalMode: "deny",
  });
  stream.append("message", { role: "user", text: "hello" });
  stream.append("message", { role: "assistant", text: "hello to you", generationId: "generation-1" });
  stream.append("run_finished", { outcome: "succeeded", reason: "completed", exitCode: 0 });
  return stream.toJsonl();
}

/** The same run, killed before it could close: no run_finished. */
function killedRun(): string {
  return `${completeRun().split("\n").slice(0, 3).join("\n")}\n`;
}

function capture(): { out: string[]; err: string[]; restore: () => void } {
  const out: string[] = [];
  const err: string[] = [];
  const outSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    out.push(String(chunk));
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    err.push(String(chunk));
    return true;
  });
  return {
    out,
    err,
    restore: () => {
      outSpy.mockRestore();
      errSpy.mockRestore();
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("transcript command parsing", () => {
  it("accepts validate and replay with their own flags", () => {
    expect(parseCliOptions(["transcript", "validate", "--input", "run.jsonl"])).toEqual({
      help: false,
      command: "transcript",
      transcriptCommand: {
        command: "transcript",
        subcommand: "validate",
        input: "run.jsonl",
        format: "jsonl",
        requireFinished: false,
      },
    });
    expect(
      parseCliOptions(["transcript", "replay", "--input=run.jsonl", "--format=canonical"])
        .transcriptCommand,
    ).toMatchObject({ subcommand: "replay", format: "canonical" });
  });

  it("refuses a subcommand it does not implement", () => {
    expect(() => parseCliOptions(["transcript"])).toThrow(CliUsageError);
    expect(() => parseCliOptions(["transcript", "rerun", "--input", "x"])).toThrow(/validate, replay, export or reasoning/u);
  });

  it("keeps each flag on the subcommand that means something by it", () => {
    expect(() => parseCliOptions(["transcript", "validate", "--input", "x", "--format", "jsonl"]))
      .toThrow(/only with transcript replay/u);
    expect(() => parseCliOptions(["transcript", "replay", "--input", "x", "--require-finished"]))
      .toThrow(/only with transcript validate/u);
    expect(() => parseCliOptions(["transcript", "validate"])).toThrow(/requires --input/u);
  });

  it("does not let the run flag and the command collide", () => {
    // `--transcript <path>` still belongs to run and means where to write.
    expect(
      parseCliOptions(["run", "--input", "p.txt", "--format", "jsonl", "--transcript", "out.jsonl"])
        .transcript,
    ).toBe("out.jsonl");
  });
});

describe("transcript validate", () => {
  it("reports a complete run with its outcome", async () => {
    const directory = await workspace();
    const path = join(directory, "run.jsonl");
    await writeFile(path, completeRun(), "utf8");
    const console = capture();
    const code = await runTranscriptCommand({
      command: "transcript",
      subcommand: "validate",
      input: path,
      format: "jsonl",
      requireFinished: false,
    });
    console.restore();
    expect(code).toBe(TRANSCRIPT_EXIT.valid);
    expect(console.out.join("")).toContain("state: complete");
    expect(console.out.join("")).toContain("outcome: succeeded (completed), exit code 0");
  });

  it("validates and replays retired tool calls without executing them", async () => {
    const directory = await workspace();
    const stream = new RunEventBuffer("run-legacy", () => "2026-08-22T10:00:00.000Z");
    stream.append("run_started", {
      profile: "local",
      provider: { id: "llama.cpp", location: "local", model: "fake" },
      inputSource: "file",
      approvalMode: "deny",
    });
    const calls = [
      { callId: "old-git", tool: "git_status", arguments: { path: "src" } },
      { callId: "old-code-search", tool: "codebase_search", arguments: { query: "where is policy admitted?" } },
      { callId: "old-deps", tool: "get_dependencies", arguments: { file: "src/a.ts" } },
      { callId: "old-browser-open", tool: "browser_open", arguments: { url: "https://app.test.example" } },
      { callId: "old-browser-shot", tool: "browser_screenshot", arguments: { name: "dashboard" } },
      { callId: "old-consult", tool: "consult_expert", arguments: { question: "legacy question" } },
      { callId: "old-delegate", tool: "delegate_task", arguments: { profile: "worker", task: "legacy task" } },
    ] as const;
    for (const call of calls) {
      stream.append("tool_proposed", { generationId: "generation-1", ...call });
      stream.append("tool_policy", {
        callId: call.callId,
        ruling: "allowed",
        reason: "historical call",
      });
      stream.append("tool_started", { callId: call.callId });
      stream.append("tool_finished", {
        callId: call.callId,
        outcome: {
          status: "failed",
          observations: [],
          changedPaths: [],
          error: { code: "TOOL_REMOVED", message: "retired tool" },
        },
      });
    }
    stream.append("run_finished", { outcome: "succeeded", reason: "completed", exitCode: 0 });
    const path = join(directory, "legacy-tools.jsonl");
    await writeFile(path, stream.toJsonl(), "utf8");

    const validationConsole = capture();
    const validationCode = await runTranscriptCommand({
      command: "transcript",
      subcommand: "validate",
      input: path,
      format: "jsonl",
      requireFinished: false,
    });
    validationConsole.restore();
    expect(validationCode).toBe(TRANSCRIPT_EXIT.valid);

    const replayConsole = capture();
    const replayCode = await runTranscriptCommand({
      command: "transcript",
      subcommand: "replay",
      input: path,
      format: "jsonl",
      requireFinished: false,
    });
    replayConsole.restore();
    expect(replayCode).toBe(TRANSCRIPT_EXIT.valid);
    const shown = replayConsole.out.join("");
    expect(shown).toContain('"tool":"git_status"');
    expect(shown).toContain('"tool":"codebase_search"');
    expect(shown).toContain('"query":"where is policy admitted?"');
    expect(shown).toContain('"tool":"get_dependencies"');
    expect(shown).toContain('"tool":"browser_open"');
    expect(shown).toContain('"tool":"browser_screenshot"');
    expect(shown).toContain('"tool":"consult_expert"');
    expect(shown).toContain('"tool":"delegate_task"');
    expect(shown).toContain('"question":"legacy question"');
    expect(shown).toContain('"task":"legacy task"');
    expect(shown).toContain('"path":"src"');
    expect(shown).toContain('"file":"src/a.ts"');
  });

  it("calls a run with no run_finished crash evidence, not corruption", async () => {
    const directory = await workspace();
    const path = join(directory, "killed.jsonl");
    await writeFile(path, killedRun(), "utf8");
    const console = capture();
    const code = await runTranscriptCommand({
      command: "transcript",
      subcommand: "validate",
      input: path,
      format: "jsonl",
      requireFinished: false,
    });
    console.restore();
    expect(code).toBe(TRANSCRIPT_EXIT.valid);
    const text = console.out.join("");
    expect(text).toContain("state: incomplete");
    expect(text).toContain("crash evidence");
    // The journal is what repairs the workspace; say so where it is read.
    expect(text).toContain("mutation journal");
  });

  it("fails the same file when the caller demands a finished run", async () => {
    const directory = await workspace();
    const path = join(directory, "killed.jsonl");
    await writeFile(path, killedRun(), "utf8");
    const console = capture();
    const code = await runTranscriptCommand({
      command: "transcript",
      subcommand: "validate",
      input: path,
      format: "jsonl",
      requireFinished: true,
    });
    console.restore();
    expect(code).toBe(TRANSCRIPT_EXIT.invalid);
  });

  it("rejects a truncated record and names the line", async () => {
    const directory = await workspace();
    const path = join(directory, "torn.jsonl");
    const text = completeRun();
    await writeFile(path, `${text.slice(0, text.length - 20)}\n`, "utf8");
    const console = capture();
    const code = await runTranscriptCommand({
      command: "transcript",
      subcommand: "validate",
      input: path,
      format: "jsonl",
      requireFinished: false,
    });
    console.restore();
    expect(code).toBe(TRANSCRIPT_EXIT.invalid);
    expect(console.err.join("")).toMatch(/line 4/u);
  });

  it("separates a file it could not read from a file it read and refused", async () => {
    const directory = await workspace();
    const console = capture();
    const code = await runTranscriptCommand({
      command: "transcript",
      subcommand: "validate",
      input: join(directory, "does-not-exist.jsonl"),
      format: "jsonl",
      requireFinished: false,
    });
    console.restore();
    expect(code).toBe(TRANSCRIPT_EXIT.unreadable);
    expect(console.err.join("")).toContain("cannot read transcript");
  });

  it("names the mutations a crashed run left unresolved", async () => {
    const directory = await workspace();
    const stream = new RunEventBuffer("run-mut", () => "2026-08-22T10:00:00.000Z");
    stream.append("run_started", {
      profile: "local",
      provider: { id: "llama.cpp", location: "local" },
      inputSource: "file",
      approvalMode: "deny",
    });
    stream.append("tool_proposed", {
      generationId: "generation-1",
      callId: "c1",
      tool: "edit_file",
      arguments: {},
    });
    stream.append("tool_policy", { callId: "c1", ruling: "allowed", reason: "test" });
    stream.append("tool_started", { callId: "c1" });
    stream.append("mutation_applied", { callId: "c1", transactionId: "tx1", paths: ["a.txt"] });
    const path = join(directory, "mid-mutation.jsonl");
    await writeFile(path, stream.toJsonl(), "utf8");
    const console = capture();
    const code = await runTranscriptCommand({
      command: "transcript",
      subcommand: "validate",
      input: path,
      format: "jsonl",
      requireFinished: false,
    });
    console.restore();
    expect(code).toBe(TRANSCRIPT_EXIT.valid);
    expect(console.out.join("")).toContain("unresolved mutations: tx1");
  });
});

describe("transcript replay", () => {
  it("re-emits the events unchanged", async () => {
    const directory = await workspace();
    const path = join(directory, "run.jsonl");
    await writeFile(path, completeRun(), "utf8");
    const console = capture();
    const code = await runTranscriptCommand({
      command: "transcript",
      subcommand: "replay",
      input: path,
      format: "jsonl",
      requireFinished: false,
    });
    console.restore();
    expect(code).toBe(TRANSCRIPT_EXIT.valid);
    expect(console.out.join("")).toBe(completeRun());
  });

  it("produces a byte-stable canonical form across repeated replays", async () => {
    const directory = await workspace();
    const path = join(directory, "run.jsonl");
    await writeFile(path, completeRun(), "utf8");
    const outputs: string[] = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      const console = capture();
      await runTranscriptCommand({
        command: "transcript",
        subcommand: "replay",
        input: path,
        format: "canonical",
        requireFinished: false,
      });
      console.restore();
      outputs.push(console.out.join(""));
    }
    expect(new Set(outputs).size).toBe(1);
    expect(outputs[0]!.trim()).toBe(canonicalRunTranscript(parseRunJsonl(completeRun())));
  });

  it("touches nothing: same files, same sizes, same modification times", async () => {
    const directory = await workspace();
    const path = join(directory, "run.jsonl");
    await writeFile(path, completeRun(), "utf8");
    await writeFile(join(directory, "workspace-file.txt"), "untouched", "utf8");
    const before = await Promise.all(
      (await readdir(directory)).sort().map(async (name) => {
        const info = await stat(join(directory, name));
        return { name, size: info.size, mtimeMs: info.mtimeMs };
      }),
    );

    const console = capture();
    await runTranscriptCommand({
      command: "transcript",
      subcommand: "replay",
      input: path,
      format: "jsonl",
      requireFinished: false,
    });
    console.restore();

    const after = await Promise.all(
      (await readdir(directory)).sort().map(async (name) => {
        const info = await stat(join(directory, name));
        return { name, size: info.size, mtimeMs: info.mtimeMs };
      }),
    );
    expect(after).toEqual(before);
    expect(await readFile(join(directory, "workspace-file.txt"), "utf8")).toBe("untouched");
  });

  it("replays a run that never finished, because that is the evidence", async () => {
    const directory = await workspace();
    const path = join(directory, "killed.jsonl");
    await writeFile(path, killedRun(), "utf8");
    const console = capture();
    const code = await runTranscriptCommand({
      command: "transcript",
      subcommand: "replay",
      input: path,
      format: "jsonl",
      requireFinished: false,
    });
    console.restore();
    // Refusing here would withhold exactly what someone investigating a crash
    // came to read. The stream is short, not inconsistent.
    expect(code).toBe(TRANSCRIPT_EXIT.valid);
    expect(console.out.join("")).toBe(killedRun());
  });
});
