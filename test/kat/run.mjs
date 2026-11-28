#!/usr/bin/env node

/**
 * The deterministic known-answer battery.
 *
 *   node test/kat/run.mjs [--repeat N] [--only <id>] [--keep]
 *
 * Every case runs the shipped headless runner as a real child process against
 * a scripted endpoint, in a workspace created for that case and thrown away
 * after it. What is checked is the workspace and the transcript, never what a
 * host printed.
 *
 * Determinism is checked, not assumed: each case runs `--repeat` times (three
 * by default) and the canonical form of its transcript must be byte-identical
 * across all of them. That form already excludes wall-clock time and run
 * identity, so anything that differs is a real difference in what happened.
 *
 * Nothing here needs a GPU, a model or the public network. A case that cannot
 * run on this platform says so with its reason and is counted separately from
 * one that passed.
 *
 * Exit codes: 0 all cases passed, 1 at least one failed.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalRunTranscript, parseRunJsonl } from "@localharness/protocol";
import { startFakeProvider } from "../fake-provider/server.mjs";
import { KAT_CASES } from "./cases.mjs";

const ROOT = resolve(join(dirname(fileURLToPath(import.meta.url)), "..", ".."));
const CLI = join(ROOT, "apps", "cli", "dist", "main.js");

const args = process.argv.slice(2);
const keep = args.includes("--keep");
const only = args.includes("--only") ? args[args.indexOf("--only") + 1] : undefined;
const repeat = args.includes("--repeat")
  ? Number.parseInt(args[args.indexOf("--repeat") + 1] ?? "3", 10)
  : 3;

if (!existsSync(CLI)) {
  process.stderr.write(`kat: not verified — ${CLI} does not exist. Run npm run build first.\n`);
  process.exit(2);
}

const results = [];

/** No case may take longer than this; a hung case fails, it does not wait. */
const CASE_TIMEOUT_MS = 90_000;

/** Run the CLI to completion without blocking the loop the provider runs on. */
function runCli(args, options) {
  return new Promise((settle, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    // A battery that hangs tells nobody anything. Whatever a case is waiting
    // for, it has this long to arrive.
    const deadline = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, options.timeoutMs ?? CASE_TIMEOUT_MS);
    // The killer this case may want to fire once the run is under way. It
    // watches the transcript file, not stdout: the headless runner writes its
    // JSONL to stdout only after the run has closed, so a stdout watcher would
    // never see a run that is still going.
    const watcher =
      options.killWhenStarted === undefined
        ? undefined
        : setInterval(() => {
            if (child.exitCode !== null) return;
            try {
              if (readFileSync(options.killWhenStarted, "utf8").includes('"run_started"')) {
                child.kill("SIGKILL");
              }
            } catch {
              // The transcript does not exist yet; try again on the next tick.
            }
          }, 50);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", (error) => {
      clearTimeout(deadline);
      if (watcher !== undefined) clearInterval(watcher);
      reject(error);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(deadline);
      if (watcher !== undefined) clearInterval(watcher);
      settle({
        exitCode: signal === null ? code : 99,
        stdout,
        stderr,
        signal,
        timedOut,
      });
    });
  });
}

/** Everything under `directory`, as path → content, for a whole-tree compare. */
async function snapshot(directory, prefix = "") {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = {};
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(directory, entry.name);
    const key = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      Object.assign(files, await snapshot(full, key));
      continue;
    }
    files[key] = await readFile(full, "utf8");
  }
  return files;
}

function configYaml(apiBase, policy, shell) {
  return [
    "defaultProfile: kat",
    "profiles:",
    "  kat:",
    "    model:",
    `      apiBase: ${apiBase}`,
    "      model: kat-model",
    "      maxOutputTokens: 256",
    "    tools:",
    `      fileWritesPolicy: ${policy.fileWritesPolicy}`,
    `      terminalPolicy: ${policy.terminalPolicy}`,
    ...(shell === undefined ? [] : [`      shell: ${shell}`]),
    "    agent:",
    "      maxIdenticalCalls: 6",
    "",
  ].join("\n");
}

/**
 * One execution of one case: a fresh workspace, a fresh endpoint, one run.
 * Returns everything the postconditions are evaluated against.
 */
async function execute(testCase, root, attempt) {
  const home = join(root, `home-${attempt}`);
  const workspace = join(root, `workspace-${attempt}`);
  await mkdir(join(home, ".localharness"), { recursive: true });
  await mkdir(workspace, { recursive: true });
  for (const [name, content] of Object.entries(testCase.files ?? {})) {
    await mkdir(dirname(join(workspace, name)), { recursive: true });
    await writeFile(join(workspace, name), content, "utf8");
  }

  const provider = await startFakeProvider({ turns: testCase.turns(), port: 0 });
  const configPath = join(home, ".localharness", "config.yaml");
  await writeFile(configPath, configYaml(provider.apiBase, testCase.policy, testCase.shell), "utf8");
  const promptPath = join(home, "prompt.txt");
  const prompt = testCase.prompt ?? "carry out the task";
  await writeFile(promptPath, prompt, "utf8");
  const transcript = join(home, "run.jsonl");

  try {
    const result = await runCli(
      [
        "run", "--profile", "kat", "--input", promptPath, "--format", "jsonl",
        "--transcript", transcript,
        ...(testCase.timeoutMs === undefined ? [] : ["--timeout-ms", String(testCase.timeoutMs)]),
      ],
      {
        cwd: workspace,
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          LOCALHARNESS_CONFIG: configPath,
          LOCALHARNESS_WORKSPACE: workspace,
        },
        // Kill once the run has said it started: the transcript then has a
        // beginning and no end, which is the shape under test.
        ...(testCase.killDuringGeneration === true ? { killWhenStarted: transcript } : {}),
      },
    );
    const jsonl = existsSync(transcript) ? await readFile(transcript, "utf8") : "";
    return {
      result,
      jsonl,
      events: jsonl.trim() === "" ? [] : parseRunJsonl(jsonl),
      workspace: await snapshot(workspace),
      inputSha256: createHash("sha256").update(prompt, "utf8").digest("hex"),
      workspaceRoot: workspace,
    };
  } finally {
    await provider.close().catch(() => undefined);
  }
}

/** Evaluate one case's declared postconditions against one execution. */
function evaluate(testCase, run) {
  const problems = [];
  const expected = testCase.expect ?? {};
  const last = run.events.at(-1);

  if (expected.exitCode !== undefined && run.result.exitCode !== expected.exitCode) {
    problems.push(`exit code ${run.result.exitCode}, expected ${expected.exitCode}`);
  }
  if (expected.outcome !== undefined && last?.outcome !== expected.outcome) {
    problems.push(`outcome ${String(last?.outcome)}, expected ${expected.outcome}`);
  }
  if (expected.outcomeIn !== undefined && !expected.outcomeIn.includes(last?.outcome)) {
    problems.push(`outcome ${String(last?.outcome)}, expected one of ${expected.outcomeIn.join("/")}`);
  }
  if (expected.reason !== undefined && last?.reason !== expected.reason) {
    problems.push(`reason ${String(last?.reason)}, expected ${expected.reason}`);
  }
  if (expected.eventTypes !== undefined) {
    const types = run.events.map((event) => event.type);
    if (JSON.stringify(types) !== JSON.stringify(expected.eventTypes)) {
      problems.push(`event types ${types.join(",")}, expected ${expected.eventTypes.join(",")}`);
    }
  }
  if (expected.noRunFinished === true && last?.type === "run_finished") {
    problems.push("the run finished, but this case kills it before it can");
  }
  if (expected.validatesAsIncomplete === true) {
    if (run.events.length === 0) problems.push("the killed run left no transcript at all");
    if (run.events[0]?.type !== "run_started") problems.push("the killed run lost its opening event");
  }
  if (expected.noToolStarted === true && run.events.some((event) => event.type === "tool_started")) {
    problems.push("a tool started, and this case says none may");
  }
  if (expected.toolCalls !== undefined) {
    const started = run.events.filter((event) => event.type === "tool_started").length;
    if (started !== expected.toolCalls) {
      problems.push(`${started} tools started, expected ${expected.toolCalls}`);
    }
  }
  if (expected.mutations !== undefined) {
    const applied = run.events.filter((event) => event.type === "mutation_applied").length;
    if (applied !== expected.mutations) {
      problems.push(`${applied} mutations applied, expected ${expected.mutations}`);
    }
  }
  if (expected.verifications?.success !== undefined) {
    const verified = run.events.filter(
      (event) => event.type === "mutation_verified" && event.status === "success",
    ).length;
    if (verified !== expected.verifications.success) {
      problems.push(`${verified} successful verifications, expected ${expected.verifications.success}`);
    }
  }
  if (expected.noSuccessfulMutation === true) {
    const verified = run.events.some(
      (event) => event.type === "mutation_verified" && event.status === "success",
    );
    if (verified) problems.push("a mutation verified as successful, and this case forbids one");
  }
  if (expected.files !== undefined) {
    for (const [name, content] of Object.entries(expected.files)) {
      if (run.workspace[name] === undefined) problems.push(`missing file ${name}`);
      else if (run.workspace[name] !== content) {
        problems.push(`${name} content differs: ${JSON.stringify(run.workspace[name].slice(0, 80))}`);
      }
    }
    // A file nobody declared is as much of a finding as a missing one: it
    // means the run wrote something the case did not account for.
    const declared = new Set(Object.keys(expected.files));
    for (const name of Object.keys(run.workspace)) {
      if (!declared.has(name)) problems.push(`unexpected file ${name}`);
    }
  }
  for (const name of expected.absent ?? []) {
    if (run.workspace[name] !== undefined) problems.push(`${name} exists and must not`);
  }
  if (expected.boundedOutput !== undefined && run.jsonl.length > expected.boundedOutput) {
    problems.push(`transcript is ${run.jsonl.length} bytes, over the ${expected.boundedOutput} bound`);
  }
  return problems;
}

/** The validator-only cases: a stream no run could produce, fed to the CLI. */
async function runValidatorCase(testCase, root) {
  const path = join(root, `${testCase.id}.jsonl`);
  await writeFile(
    path,
    `${testCase.validatorOnly.jsonl.map((event) => JSON.stringify(event)).join("\n")}\n`,
    "utf8",
  );
  const result = await runCli(["transcript", "validate", "--input", path], {
    cwd: root,
    env: process.env,
  });
  const problems = [];
  if (result.exitCode !== testCase.validatorOnly.expectExitCode) {
    problems.push(`exit code ${result.exitCode}, expected ${testCase.validatorOnly.expectExitCode}`);
  }
  if (!testCase.validatorOnly.expectStderr.test(result.stderr)) {
    problems.push(`stderr did not explain the rejection: ${result.stderr.slice(0, 200)}`);
  }
  return problems;
}

const root = await mkdtemp(join(tmpdir(), "localharness-kat-"));
process.stdout.write(`kat: ${KAT_CASES.length} cases, ${repeat} repetition(s) each\n\n`);

try {
  for (const testCase of KAT_CASES) {
    if (only !== undefined && testCase.id !== only) continue;

    if (testCase.skip !== undefined) {
      results.push({ id: testCase.id, status: "skipped", detail: testCase.skip });
      process.stdout.write(`  --   ${testCase.id}: ${testCase.skip}\n`);
      continue;
    }

    if (testCase.validatorOnly !== undefined) {
      const problems = await runValidatorCase(testCase, root);
      const status = problems.length === 0 ? "passed" : "failed";
      results.push({ id: testCase.id, status, problems });
      process.stdout.write(
        problems.length === 0
          ? `  ok   ${testCase.id}\n`
          : `  FAIL ${testCase.id}: ${problems.join("; ")}\n`,
      );
      continue;
    }

    const caseRoot = join(root, testCase.id);
    await mkdir(caseRoot, { recursive: true });
    const canonicals = new Set();
    let problems = [];
    let replayProblem;

    for (let attempt = 0; attempt < repeat; attempt++) {
      const run = await execute(testCase, caseRoot, attempt);
      const attemptProblems = evaluate(testCase, run);
      if (attemptProblems.length > 0) {
        problems = attemptProblems.map((problem) => `run ${attempt + 1}: ${problem}`);
        break;
      }
      // A killed run has no complete stream to canonicalize; every other case
      // must produce the same one every time.
      if (testCase.expect?.noRunFinished !== true && run.events.length > 0) {
        canonicals.add(canonicalRunTranscript(run.events));
      }
      if (testCase.expect?.replayable === true && attempt === 0) {
        const transcriptPath = join(caseRoot, `home-${attempt}`, "run.jsonl");
        const first = await runCli(
          ["transcript", "replay", "--input", transcriptPath, "--format", "canonical"],
          { cwd: caseRoot, env: process.env },
        );
        const second = await runCli(
          ["transcript", "replay", "--input", transcriptPath, "--format", "canonical"],
          { cwd: caseRoot, env: process.env },
        );
        if (first.exitCode !== 0) replayProblem = `replay exited ${first.exitCode}`;
        else if (first.stdout !== second.stdout) replayProblem = "canonical replay is not byte-stable";
      }
    }

    if (problems.length === 0 && canonicals.size > 1) {
      problems.push(`${canonicals.size} different canonical transcripts across ${repeat} runs`);
    }
    if (problems.length === 0 && replayProblem !== undefined) problems.push(replayProblem);

    const status = problems.length === 0 ? "passed" : "failed";
    results.push({ id: testCase.id, status, problems });
    process.stdout.write(
      problems.length === 0
        ? `  ok   ${testCase.id} — ${testCase.title}\n`
        : `  FAIL ${testCase.id}: ${problems.join("; ")}\n`,
    );
  }
} finally {
  if (!keep) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  else process.stdout.write(`\nkat: kept ${root}\n`);
}

const passed = results.filter((entry) => entry.status === "passed").length;
const failed = results.filter((entry) => entry.status === "failed");
const skipped = results.filter((entry) => entry.status === "skipped").length;
process.stdout.write(
  `\nkat: ${passed} passed, ${failed.length} failed, ${skipped} declared not runnable here\n`,
);
if (failed.length > 0) process.exitCode = 1;
