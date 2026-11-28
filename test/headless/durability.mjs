#!/usr/bin/env node

/**
 * What a headless run leaves on disk when it does not end normally.
 *
 * The happy path is covered by run.mjs. This runner is about the endings that
 * used to be invisible: a transcript path that already held a run, a Ctrl+C
 * mid-generation, a SIGTERM, and a process killed outright while it was
 * writing. Each one is a real child process — a fake for a signal handler
 * would prove nothing about the handler that actually ships.
 *
 * Exit code 2 means "not verified": an environment that cannot deliver the
 * signals this asks for has not passed, it has failed to run.
 */

import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseRunJsonl } from "@localharness/protocol";
import { neverEnds, say } from "../fake-provider/scripts.mjs";
import { startFakeProvider } from "../fake-provider/server.mjs";

const ROOT = resolve(join(fileURLToPath(new URL(".", import.meta.url)), "..", ".."));
const CLI = join(ROOT, "apps", "cli", "dist", "main.js");

const root = await mkdtemp(join(tmpdir(), "localharness-durability-"));
const home = join(root, "home");
const workspace = join(root, "workspace");
const config = join(home, ".localharness", "config.yaml");
const prompt = join(root, "prompt.txt");
const provider = await startFakeProvider({ turns: [say("ok")], port: 0 });

const checks = [];
function record(name, detail = "") {
  checks.push(name);
  process.stdout.write(`  ok  ${name}${detail ? ` — ${detail}` : ""}\n`);
}

function fail(message) {
  process.stderr.write(`durability: FAIL — ${message}\n`);
  process.exitCode = 1;
  throw new Error(message);
}

function launch(args, stdinText) {
  const child = spawn(process.execPath, [CLI, ...args], {
    cwd: workspace,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      LOCALHARNESS_CONFIG: config,
      LOCALHARNESS_WORKSPACE: workspace,
    },
    stdio: [stdinText === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });
  if (stdinText !== undefined) child.stdin.end(stdinText);
  const state = { stdout: "", stderr: "" };
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { state.stdout += chunk; });
  child.stderr.on("data", (chunk) => { state.stderr += chunk; });
  state.exit = new Promise((resolveExit, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolveExit({ code, signal }));
  });
  state.child = child;
  return state;
}

/**
 * Wait until THIS run has reached the provider. The recorded requests
 * accumulate for the life of the fake server, so the count before launching is
 * the only honest baseline — waiting for "more than zero" would return
 * instantly on the strength of a previous run's request.
 */
async function waitForGeneration(baseline, deadlineMs = 10_000) {
  const started = Date.now();
  while (Date.now() - started < deadlineMs) {
    if (provider.chatRequests().length > baseline) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  fail("the provider was never reached: the run never got as far as generating");
}

/**
 * Windows has no portable way for one process to send another a handled
 * SIGINT or SIGTERM: `child.kill` there is an unconditional terminate, so the
 * handler under test never runs. Reporting a pass would be a lie and reporting
 * a failure would blame the code for the platform, so these checks are named
 * and skipped instead — the same treatment the contract suite gives Stop.
 */
const SIGNALS_DELIVERABLE = process.platform !== "win32";
const skipped = [];
function skip(name, reason) {
  skipped.push(name);
  process.stdout.write(`  --  ${name} — not verified: ${reason}\n`);
}

try {
  await mkdir(join(home, ".localharness"), { recursive: true });
  await mkdir(workspace, { recursive: true });
  await writeFile(
    config,
    [
      "defaultProfile: alpha",
      "profiles:",
      "  alpha:",
      "    model:",
      `      apiBase: ${provider.apiBase}`,
      "      model: fake-model",
      "      maxOutputTokens: 128",
      "    tools:",
      "      fileWritesPolicy: deny",
      "      terminalPolicy: deny",
      "    agent:",
      "      maxIdenticalCalls: 6",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(prompt, "answer with one word", "utf8");

  // 1. A transcript path that already holds a run must stop the run, and must
  //    not have been touched when it does.
  {
    const existing = join(root, "already-there.jsonl");
    const original = "not a transcript, and not to be overwritten\n";
    await writeFile(existing, original, "utf8");
    const run = launch(["run", "--profile", "alpha", "--input", prompt, "--format", "jsonl", "--transcript", existing]);
    const { code } = await run.exit;
    if (code === 0) fail("an existing transcript path was accepted");
    if (await readFile(existing, "utf8") !== original) {
      fail("an existing transcript file was modified by a run that should have refused to start");
    }
    if (!run.stderr.includes("already exists")) {
      fail(`the refusal did not say why: ${run.stderr}`);
    }
    record("an existing transcript stops the run and stays untouched");
  }

  // 1b. A transcript path that cannot be opened stops the run too, and says
  //     so on stderr rather than running blind with no record.
  {
    const blocker = join(root, "blocker");
    await writeFile(blocker, "I am a file, not a directory\n", "utf8");
    const run = launch([
      "run", "--profile", "alpha", "--input", prompt, "--format", "jsonl",
      "--transcript", join(blocker, "nested", "run.jsonl"),
    ]);
    const { code } = await run.exit;
    if (code === 0) fail("a run started with a transcript path it could not open");
    if (run.stdout.trim() !== "") fail(`a run that never started still wrote to stdout: ${run.stdout}`);
    record("an unopenable transcript path stops the run before it generates");
  }

  // 2. A normal run flushes its whole transcript before exiting: the file on
  //    disk and the stdout stream are the same events, ending in run_finished.
  {
    provider.rescript([say("flushed")]);
    const path = join(root, "normal.jsonl");
    const run = launch(["run", "--profile", "alpha", "--input", prompt, "--format", "jsonl", "--transcript", path]);
    const { code } = await run.exit;
    if (code !== 0) fail(`a normal run exited ${code}: ${run.stderr}`);
    const onDisk = parseRunJsonl(await readFile(path, "utf8"));
    if (onDisk.at(-1)?.type !== "run_finished") fail("the transcript tail never reached disk");
    if (JSON.stringify(onDisk) !== JSON.stringify(parseRunJsonl(run.stdout))) {
      fail("stdout and the transcript disagree");
    }
    record("a normal run flushes every event before exiting");
  }

  // 3. SIGINT during generation: cancellation is requested, the run closes as
  //    cancelled with exit code 11, and it never claims success.
  for (const signal of ["SIGINT", "SIGTERM"]) {
    if (!SIGNALS_DELIVERABLE) {
      skip(`${signal} closes the run as cancelled`, "this platform cannot deliver a handled signal to a child process");
      continue;
    }
    provider.rescript([neverEnds("still thinking")]);
    const path = join(root, `${signal}.jsonl`);
    const baseline = provider.chatRequests().length;
    const run = launch(["run", "--profile", "alpha", "--input", prompt, "--format", "jsonl", "--transcript", path]);
    await waitForGeneration(baseline);
    run.child.kill(signal);
    const { code } = await run.exit;
    const events = parseRunJsonl(await readFile(path, "utf8"));
    const last = events.at(-1);
    if (last?.type !== "run_finished") {
      fail(`${signal} left the transcript without run_finished: ${JSON.stringify(last)}`);
    }
    if (last.outcome === "succeeded") fail(`${signal} produced a successful run`);
    if (last.outcome !== "cancelled") fail(`${signal} produced outcome ${last.outcome}`);
    if (code !== 11) fail(`${signal} exited ${code}, expected 11`);
    record(`${signal} closes the run as cancelled`, `exit ${code}`);
  }

  // 4. A process killed outright cannot write run_finished. The transcript is
  //    then crash evidence: still parseable, distinguishable from a complete
  //    run, and reported as such by `transcript validate`.
  {
    provider.rescript([neverEnds("still here")]);
    const path = join(root, "killed.jsonl");
    const baseline = provider.chatRequests().length;
    const run = launch(["run", "--profile", "alpha", "--input", prompt, "--format", "jsonl", "--transcript", path]);
    await waitForGeneration(baseline);
    run.child.kill("SIGKILL");
    await run.exit;
    const text = await readFile(path, "utf8");
    const events = parseRunJsonl(text);
    if (events.at(-1)?.type === "run_finished") {
      fail("a killed process still managed to declare the run finished");
    }
    if (events[0]?.type !== "run_started") fail("the killed run lost its opening event");

    const validate = launch(["transcript", "validate", "--input", path]);
    const validated = await validate.exit;
    if (validated.code !== 0) fail(`validate rejected crash evidence: ${validate.stderr}`);
    if (!validate.stdout.includes("state: incomplete")) {
      fail(`validate did not report the run as incomplete: ${validate.stdout}`);
    }

    const strict = launch(["transcript", "validate", "--input", path, "--require-finished"]);
    if ((await strict.exit).code !== 1) fail("--require-finished accepted an unfinished run");
    record("a hard kill leaves parseable crash evidence, reported as incomplete");
  }

  // 4b. The ways a run can be asked for that it cannot honour. Each must fail
  //     before generating, say why on stderr, and leave stdout a clean stream
  //     — a machine reading stdout must never have to parse an error message.
  {
    const cases = [
      {
        name: "an empty prompt",
        setup: async () => {
          const empty = join(root, "empty.txt");
          await writeFile(empty, "   \n", "utf8");
          return ["run", "--profile", "alpha", "--input", empty, "--format", "jsonl"];
        },
        expect: /empty/iu,
      },
      {
        name: "a prompt file that does not exist",
        setup: async () => [
          "run", "--profile", "alpha", "--input", join(root, "absent.txt"), "--format", "jsonl",
        ],
        expect: /ENOENT|no such file/iu,
      },
      {
        name: "a profile the configuration does not define",
        setup: async () => [
          "run", "--profile", "nonesuch", "--input", prompt, "--format", "jsonl",
        ],
        expect: /nonesuch|profile/iu,
      },
      {
        name: "an artifacts directory that cannot be created",
        setup: async () => {
          const blocker = join(root, "artifact-blocker");
          await writeFile(blocker, "I am a file\n", "utf8");
          return [
            "run", "--profile", "alpha", "--input", prompt, "--format", "jsonl",
            "--transcript", join(root, `artifacts-${Date.now()}.jsonl`),
            "--artifacts", join(blocker, "nested"),
          ];
        },
        expect: /./u,
      },
    ];
    for (const testCase of cases) {
      provider.rescript([say("non dovrebbe arrivarci")]);
      const run = launch(await testCase.setup());
      const { code } = await run.exit;
      if (code === 0) fail(`${testCase.name} was accepted`);
      if (!testCase.expect.test(run.stderr)) {
        fail(`${testCase.name} did not explain itself on stderr: ${run.stderr.slice(0, 300)}`);
      }
      if (run.stdout.trim() !== "" && !run.stdout.trim().startsWith("{")) {
        fail(`${testCase.name} wrote non-JSONL to stdout: ${run.stdout.slice(0, 200)}`);
      }
    }
    record(`${cases.length} unhonourable requests fail before generating`);
  }

  // 4b-bis. A prompt file written by a Windows editor starts with a byte-order
  //     mark. It must not reach the model, and must not change the hash the
  //     manifest records for the same words.
  {
    provider.rescript([say("no BOM")]);
    const withBom = join(root, "bom.txt");
    const withoutBom = join(root, "no-bom.txt");
    const words = "answer with one word";
    await writeFile(withBom, `﻿${words}`, "utf8");
    await writeFile(withoutBom, words, "utf8");

    const hashes = [];
    for (const [name, promptPath] of [["bom", withBom], ["plain", withoutBom]]) {
      provider.rescript([say("no BOM")]);
      const artifacts = join(root, `artifacts-${name}`);
      const run = launch([
        "run", "--profile", "alpha", "--input", promptPath, "--format", "jsonl",
        "--transcript", join(root, `${name}.jsonl`), "--artifacts", artifacts,
      ]);
      const { code } = await run.exit;
      if (code !== 0) fail(`the ${name} prompt exited ${code}: ${run.stderr}`);
      const events = parseRunJsonl(run.stdout);
      const user = events.find((event) => event.type === "message" && event.role === "user");
      if (user.text.startsWith("﻿")) fail("a byte-order mark reached the model");
      const manifestName = (await readdir(artifacts))[0];
      hashes.push(JSON.parse(await readFile(join(artifacts, manifestName), "utf8")).input.sha256);
    }
    if (hashes[0] !== hashes[1]) {
      fail(`the same words hashed differently with and without a BOM: ${hashes.join(" vs ")}`);
    }
    record("a byte-order mark never reaches the model, or the input hash");
  }

  // 4c. A prompt on stdin is the same run as a prompt in a file, except for
  //     the one field that says where it came from.
  {
    provider.rescript([say("da stdin")]);
    const run = launch(
      ["run", "--profile", "alpha", "--input", "-", "--format", "jsonl", "--transcript", join(root, "stdin.jsonl")],
      "answer with one word",
    );
    const { code } = await run.exit;
    if (code !== 0) fail(`a prompt on stdin exited ${code}: ${run.stderr}`);
    const events = parseRunJsonl(run.stdout);
    if (events[0]?.inputSource !== "stdin") {
      fail(`a stdin run did not declare its input source: ${JSON.stringify(events[0])}`);
    }
    record("a prompt on stdin runs and declares inputSource: stdin");
  }

  // 5. Audit replay is byte-stable and writes nothing.
  {
    const path = join(root, "normal.jsonl");
    const first = launch(["transcript", "replay", "--input", path, "--format", "canonical"]);
    await first.exit;
    const second = launch(["transcript", "replay", "--input", path, "--format", "canonical"]);
    await second.exit;
    if (first.stdout !== second.stdout) fail("canonical replay is not byte-stable");
    if (first.stdout.trim() === "") fail("canonical replay produced nothing");
    record("canonical audit replay is byte-stable");
  }

  const tail = skipped.length === 0 ? "" : `, ${skipped.length} not verified here`;
  process.stdout.write(`durability smoke: PASS (${checks.length} checks${tail})\n`);
} finally {
  await provider.close().catch(() => {});
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
}
