#!/usr/bin/env node

/**
 * The GPU campaign: ten real tasks against a live model.
 *
 *   node test/kat-gpu/run.mjs --profile local --out <dir> [--only <id>]
 *                             [--baseline] [--repeat N]
 *
 * Everything the deterministic battery deliberately fakes is real here: the
 * model, the endpoint, the time it takes. That means nothing can be asserted
 * about the bytes the model produces, so nothing is. What is asserted is the
 * workspace it left behind, judged by a verifier written in after it finished,
 * and the run's own contract.
 *
 * Two verdicts per task, never added together:
 *   harness  did LocalHarness behave — always decided by machine
 *   task     did the model do the job — by hidden verifier, or `human` when
 *            the only honest answer is that a person has to read it
 *
 * Provenance is recorded before the first task and refused if incomplete: a
 * campaign that cannot say which model, which build and which commit produced
 * it is not evidence, and reporting it as though it were is the failure this
 * whole plan exists to prevent.
 *
 * Nothing here is a CI gate. It needs a GPU, a model file and minutes.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { homedir, hostname, totalmem } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { allowedExitCodes, parseRunJsonl } from "@localharness/protocol";
import { GPU_TASKS } from "./tasks.mjs";
import { EDITING_TASKS } from "./editingTasks.mjs";
import { CLAIM_LEGEND, judgeClaim, loadHardTasks } from "./hard.mjs";

const ROOT = resolve(join(dirname(fileURLToPath(import.meta.url)), "..", ".."));
const CLI = join(ROOT, "apps", "cli", "dist", "main.js");
// The hard suite's verifiers are the datasets' own Python test suites.
const PYTHON = process.env.KAT_GPU_PYTHON ?? "python";

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const index = argv.indexOf(`--${name}`);
  return index === -1 ? fallback : argv[index + 1];
};
const profile = flag("profile", "local");
const only = flag("only");
// `core` is the hand-written suite, `hard` the prepared benchmark tasks the
// model is expected to fail. They answer different questions and the summary
// keeps them apart, so which one ran is recorded rather than inferred.
const suite = flag("suite", "core");
const repeat = Number.parseInt(flag("repeat", "1"), 10);
const baseline = argv.includes("--baseline");
// The bench practice: a temperature to come back down to and a fixed pause,
// so a campaign measures the tasks rather than how hot the card already was.
const cooldownC = Number.parseInt(flag("cooldown-c", "70"), 10);
const pauseMs = Number.parseInt(flag("pause-ms", "5000"), 10);
const outDir = resolve(
  flag("out", join(ROOT, ".kat-gpu", new Date().toISOString().replace(/[:.]/gu, "-"))),
);

if (!existsSync(CLI)) {
  process.stderr.write(`kat-gpu: not verified — ${CLI} does not exist. Run npm run build.\n`);
  process.exit(2);
}

function run(command, args, options = {}) {
  return new Promise((settle, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      ...options,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("exit", (code, signal) =>
      settle({ exitCode: signal === null ? code : 99, stdout, stderr }),
    );
  });
}

/** Hash a possibly multi-gigabyte file without loading it. */
function hashFile(path) {
  return new Promise((settle) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => settle(hash.digest("hex")));
    stream.on("error", () => settle("unreadable"));
  });
}

async function snapshot(directory, prefix = "") {
  const files = {};
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return files;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(directory, entry.name);
    const key = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      Object.assign(files, await snapshot(full, key));
      continue;
    }
    files[key] = await readFile(full, "utf8").catch(() => "<binary>");
  }
  return files;
}

/**
 * What the card reads while nothing of ours is running.
 *
 * Measured once, before the first task, and used as the floor a cooldown can
 * realistically wait for. Written down rather than assumed: with a large model
 * resident this is several degrees above what the same machine idles at empty.
 */
let idleFloorC = null;

/** The GPU's temperature right now, or null where nothing can report one. */
async function gpuTemperature() {
  const probe = await run("nvidia-smi", [
    "--query-gpu=temperature.gpu",
    "--format=csv,noheader,nounits",
  ]).catch(() => ({ exitCode: 1, stdout: "" }));
  if (probe.exitCode !== 0) return null;
  const value = Number.parseInt(probe.stdout.trim().split(/\r?\n/u)[0] ?? "", 10);
  return Number.isFinite(value) ? value : null;
}

/**
 * Let the card come back down before the next task.
 *
 * Back-to-back tasks on a laptop GPU do not measure the tasks: they measure
 * how hot the card was when each one started, and a run that thermally
 * throttles mid-campaign produces timings nobody can compare with anything.
 * The bench practice is a floor to wait for and a fixed pause; both are here,
 * and both are recorded so a summary says what it waited for.
 */
async function cooldown(ceilingC, pauseMs, deadlineMs = 300_000) {
  const started = Date.now();
  let peak = null;
  // A fixed floor can sit below what the machine can reach. With a 35B model
  // resident the card idles warmer than it does empty — 72 C where the bench
  // convention says 70 — so a literal 70 waits out the whole deadline before
  // every task and measures nothing but patience. The floor a campaign can
  // actually reach is the one measured while it was starting, plus a little.
  const floor = Math.max(ceilingC, (idleFloorC ?? 0) + 2);
  for (;;) {
    const temperature = await gpuTemperature();
    if (temperature !== null && (peak === null || temperature > peak)) peak = temperature;
    if (temperature === null || temperature <= floor) break;
    if (Date.now() - started > deadlineMs) {
      process.stdout.write(`  ...  still ${temperature} C after ${Math.round(deadlineMs / 1000)}s; going on anyway\n`);
      break;
    }
    process.stdout.write(`  ...  ${temperature} C, waiting for ${floor} C\r`);
    await new Promise((settle) => setTimeout(settle, 5_000));
  }
  if (pauseMs > 0) await new Promise((settle) => setTimeout(settle, pauseMs));
  return { waitedMs: Date.now() - started, peakC: peak, floorC: floor };
}

/**
 * The lines of one profile in the config, by indentation.
 *
 * Deliberately not YAML parsing and not one regex: this only needs to find
 * where a profile starts and where the next one does, and a line scan says
 * that plainly. The config loader is what actually validates the document;
 * this is a reader, and a reader that fails should fail visibly rather than
 * match something else.
 */
function profileBlock(configText, name) {
  const lines = configText.split(/\r?\n/u);
  const start = lines.findIndex((line) => line.trimEnd() === `  ${name}:`);
  if (start === -1) return "";
  const end = lines.findIndex(
    (line, index) => index > start && /^ {2}\S/u.test(line),
  );
  return lines.slice(start + 1, end === -1 ? undefined : end).join("\n");
}

/**
 * Everything needed to say which run produced which numbers.
 *
 * A missing field is left as null and reported: the campaign then declares
 * itself INVALID rather than pretending. The alternative — a summary that
 * cannot name its model — is the thing that makes a benchmark unusable six
 * months later.
 */
async function provenance() {
  const record = {
    schemaVersion: 1,
    startedAt: new Date().toISOString(),
    host: { name: hostname(), platform: `${process.platform}/${process.arch}`, totalMemMiB: Math.round(totalmem() / 1024 / 1024) },
    localharness: {
      commit: (await run("git", ["rev-parse", "HEAD"], { cwd: ROOT })).stdout.trim() || null,
      dirty: (await run("git", ["status", "--porcelain"], { cwd: ROOT })).stdout.trim() !== "",
      version: JSON.parse(await readFile(join(ROOT, "package.json"), "utf8")).version,
    },
    profile,
    endpoint: null,
    provider: { buildInfo: null, contextSize: null, model: null },
    model: { path: null, sha256: null, sizeBytes: null },
    gpu: null,
  };

  // The endpoint and its declared model come from the profile the run will use.
  const configPath = process.env.LOCALHARNESS_CONFIG ?? join(homedir(), ".localharness", "config.yaml");
  const configText = await readFile(configPath, "utf8").catch(() => "");
  const block = profileBlock(configText, profile);
  const apiBase = /apiBase:\s*(\S+)/u.exec(block)?.[1];
  record.endpoint = apiBase ? apiBase.replace(/\?.*$/u, "") : null;
  record.provider.model = /^\s+model:\s*(\S+)\s*$/mu.exec(block)?.[1] ?? null;
  if (apiBase !== undefined) {
    endpoint = { apiBase, model: record.provider.model ?? "local-model" };
  }

  // llama-server answers /props with its build and the context it was started
  // with. Anything else answers nothing, and that is recorded as nothing.
  if (apiBase !== undefined) {
    const nativeBase = apiBase.replace(/\/v1\/?$/u, "");
    try {
      // Retried, because one slow answer must not cost an hour.
      //
      // llama-server accepts connections before it has finished paging a
      // 16 GB model into memory, and answers /props late while it does. A
      // single 10 s attempt failed there once and declared a campaign INVALID
      // before it had run a task — the gate was right to refuse, but refusing
      // on a transient is a waste, and the temptation next time is to weaken
      // the gate rather than the impatience.
      let response;
      for (let attempt = 0; attempt < 5; attempt++) {
        response = await fetch(`${nativeBase}/props`, {
          signal: AbortSignal.timeout(20_000),
        }).catch(() => undefined);
        if (response?.ok === true) break;
        if (attempt === 0) process.stdout.write("kat-gpu: waiting for the endpoint to answer /props…\n");
        await new Promise((settle) => setTimeout(settle, 10_000));
      }
      if (response === undefined) throw new Error("the endpoint never answered /props");
      if (response.ok) {
        const body = await response.json();
        record.provider.buildInfo = body.build_info ?? null;
        record.provider.contextSize = body.default_generation_settings?.n_ctx ?? null;
        const modelPath = body.model_path ?? body.default_generation_settings?.model ?? null;
        if (typeof modelPath === "string") {
          record.model.path = modelPath;
          if (existsSync(modelPath)) {
            record.model.sizeBytes = (await stat(modelPath)).size;
            process.stdout.write(`kat-gpu: hashing the model file (${modelPath})…\n`);
            record.model.sha256 = await hashFile(modelPath);
          }
        }
      }
    } catch (error) {
      record.provider.error = String(error);
    }
  }

  if (process.platform === "win32") {
    const gpu = await run("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-Command",
      "(Get-CimInstance Win32_VideoController | Select-Object -First 1 Name, DriverVersion, AdapterRAM) | ConvertTo-Json -Compress",
    ]);
    if (gpu.exitCode === 0 && gpu.stdout.trim() !== "") {
      try { record.gpu = JSON.parse(gpu.stdout); } catch { record.gpu = null; }
    }
  }
  return record;
}

/**
 * Can a tool process actually run the interpreters the verifiers need?
 *
 * This exists because a whole campaign did not check. Eight hard tasks were
 * run against a model that could not execute `python` at all: every
 * `python test_visible.py` came back "term not recognized", the model spent
 * its turn hunting for an interpreter, and a budget guard stopped it. The
 * summary reported six task failures. It had measured an empty PATH.
 *
 * The answer comes from asking directly rather than from a guess here: a tool
 * process runs host-filtered, with the environment the campaign itself sees, so
 * "can this executable run" has one answer and running it is how you get it.
 *
 * A campaign whose tasks cannot be judged must refuse to start. Producing
 * numbers is the danger, not stopping.
 */
async function interpretersUnavailable(interpreters, workspace) {
  await mkdir(workspace, { recursive: true });
  const missing = [];

  for (const interpreter of interpreters) {
    const direct = await run(interpreter, ["--version"]).catch(() => ({ exitCode: -1 }));
    if (direct.exitCode === -1 || direct.exitCode === 99) {
      missing.push(`${interpreter}: not executable from here`);
    }
  }
  return missing;
}

/** What a campaign must know about itself before it is allowed to mean anything. */
function provenanceProblems(record) {
  const problems = [];
  if (record.localharness.commit === null) problems.push("the LocalHarness commit is unknown");
  if (record.localharness.dirty) problems.push("the working tree has uncommitted changes");
  if (record.endpoint === null) problems.push(`profile ${profile} has no endpoint in the config`);
  if (record.provider.buildInfo === null) {
    problems.push("the endpoint did not answer /props: the llama.cpp build is unknown");
  }
  if (record.model.sha256 === null) {
    problems.push("the model file could not be hashed: the weights are unidentified");
  }
  return problems;
}

/**
 * The endpoint the operator configured, read once and reused for every task.
 *
 * Filled in by `provenance()`. A campaign that guessed an endpoint would be
 * measuring something nobody asked for.
 */
let endpoint;

function taskCatalog(task) {
  return [
    "defaultProfile: kat",
    "profiles:",
    "  kat:",
    "    model:",
    `      apiBase: ${endpoint.apiBase}`,
    `      model: ${endpoint.model}`,
    `      maxOutputTokens: ${task.maxOutputTokens ?? 2048}`,
    "    tools:",
    `      fileWritesPolicy: ${task.policy?.fileWritesPolicy ?? "deny"}`,
    `      terminalPolicy: ${task.policy?.terminalPolicy ?? "deny"}`,
    "    agent:",
    "      maxIdenticalCalls: 6",
    // Profile settings a task needs beyond its endpoint and policy, such as
    // the editing suite's context handoff. Declared by the task verbatim, so
    // the catalog a run used is still the whole story of its settings.
    ...(task.profileExtra?.agent ?? []),
    ...(task.profileExtra?.editing ? ["    editing:", ...task.profileExtra.editing] : []),
    "",
  ].join("\n");
}

/** Run one task once, and judge it. */
async function runTask(task, attempt) {
  const workspace = join(outDir, task.id, `attempt-${attempt}`, "workspace");
  const home = join(outDir, task.id, `attempt-${attempt}`, "home");
  await mkdir(join(home, ".localharness"), { recursive: true });
  await mkdir(workspace, { recursive: true });
  for (const [name, content] of Object.entries(task.files ?? {})) {
    await mkdir(dirname(join(workspace, name)), { recursive: true });
    await writeFile(join(workspace, name), content, "utf8");
  }
  const before = await snapshot(workspace);

  const promptPath = join(home, "prompt.txt");
  await writeFile(promptPath, task.prompt, "utf8");
  const transcript = join(home, "run.jsonl");
  const artifacts = join(home, "artifacts");

  // A catalog written for this task, carrying the operator's endpoint and the
  // policy the task declares.
  //
  // There is no environment override for a tool policy, and there should not
  // be: a policy that a variable can change is a policy nobody can audit. So
  // the campaign writes a profile instead — the endpoint and model come from
  // the operator's own config and are never invented here, and the policy is
  // the one the task asked for and nothing else.
  const taskConfig = join(home, ".localharness", "config.yaml");
  await writeFile(taskConfig, taskCatalog(task), "utf8");

  const startedAt = Date.now();
  const result = await run(
    process.execPath,
    [
      CLI, "run", "--profile", "kat", "--input", promptPath, "--format", "jsonl",
      "--transcript", transcript, "--artifacts", artifacts,
      ...(task.timeoutMs === undefined ? [] : ["--timeout-ms", String(task.timeoutMs)]),
    ],
    {
      cwd: workspace,
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        LOCALHARNESS_CONFIG: taskConfig,
        LOCALHARNESS_WORKSPACE: workspace,
      },
    },
  );
  const wallMs = Date.now() - startedAt;

  const jsonl = existsSync(transcript) ? await readFile(transcript, "utf8") : "";
  let events = [];
  let parseError;
  try {
    events = jsonl.trim() === "" ? [] : parseRunJsonl(jsonl);
  } catch (error) {
    parseError = String(error);
  }
  const after = await snapshot(workspace);

  // The verifier goes in now, after the agent has finished and cannot see it.
  let verifier;
  if (task.verifier !== undefined && task.task?.verifierCommand !== undefined) {
    for (const [name, content] of Object.entries(task.verifier)) {
      await mkdir(dirname(join(workspace, name)), { recursive: true });
      await writeFile(join(workspace, name), content, "utf8");
    }
    // The hard suite's verifiers are Python, the core suite's are Node. The
    // task says which interpreter its own verifier needs; nothing here guesses
    // from the extension, because a wrong guess reads as a model failure.
    const interpreter = task.task.verifierCommand[0].endsWith(".py")
      ? PYTHON
      : process.execPath;
    verifier = await run(interpreter, task.task.verifierCommand, {
      cwd: workspace,
      env: { ...process.env, MPLBACKEND: "Agg", PYTHONHASHSEED: "0" },
    });
  }

  const manifestFile = (await readdir(artifacts).catch(() => []))[0];
  const manifest = manifestFile
    ? JSON.parse(await readFile(join(artifacts, manifestFile), "utf8"))
    : undefined;

  return { result, jsonl, events, parseError, before, after, verifier, manifest, wallMs, transcript, artifacts };
}

/**
 * The control arm: the same model, alone, on the same task.
 *
 * The plan asks for a baseline and is specific about what an honest one is —
 * the same model, on the same fixture, judged by the same hidden verifier, in
 * two conditions. This is the second condition: one generation, no tools, no
 * loop, no visible test to iterate against. The model is handed the same files
 * the agent could have read, so what is being compared is the loop and not who
 * was allowed to see the spec.
 *
 * Run in the same session as the agentic arm and interleaved with it, for the
 * reason the P/Invoke measurement had to learn the hard way: a machine's state
 * moves between sessions, and a comparison across two of them measures the
 * machine.
 *
 * The asymmetry is real and is not hidden: the agent gets many generations and
 * a test it can run, the baseline gets one shot. That IS the difference the
 * product claims to sell. Stating it as though the two arms were equally
 * resourced would be the dishonest version.
 */
async function runBaseline(task, attempt) {
  const workspace = join(outDir, task.id, `attempt-${attempt}`, "baseline");
  await mkdir(workspace, { recursive: true });
  for (const [name, content] of Object.entries(task.files ?? {})) {
    await mkdir(dirname(join(workspace, name)), { recursive: true });
    await writeFile(join(workspace, name), content, "utf8");
  }

  const context = (task.baseline.context ?? [])
    .filter((name) => task.files?.[name] !== undefined)
    .map((name) => `--- ${name} ---\n${task.files[name]}`)
    .join("\n\n");
  const prompt =
    `${task.prompt}\n\n` +
    "You have no tools: answer with the complete contents of the file " +
    `${task.baseline.target}, in a single code block.\n\n${context}\n`;

  const startedAt = Date.now();
  let text = "";
  let error;
  let usage;
  try {
    const response = await fetch(`${endpoint.apiBase}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: endpoint.model,
        messages: [{ role: "user", content: prompt }],
        max_tokens: task.maxOutputTokens ?? 4096,
        stream: false,
      }),
      signal: AbortSignal.timeout(task.timeoutMs ?? 600_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = await response.json();
    text = body.choices?.[0]?.message?.content ?? "";
    // Recorded because without it the arms cannot be compared on anything but
    // seconds. The agentic arm reports 614k prompt tokens against 21k of
    // completion — twenty-nine tokens re-read for every one written, because
    // every turn of the loop resends the whole conversation — and that was a
    // fact about one arm, not a comparison, for exactly as long as this line
    // was missing.
    usage = body.usage ?? undefined;
  } catch (cause) {
    error = String(cause);
  }
  const wallMs = Date.now() - startedAt;

  const tokens = usage === undefined ? null : {
    prompt: usage.prompt_tokens ?? null,
    completion: usage.completion_tokens ?? null,
    total: usage.total_tokens ?? null,
  };

  if (error !== undefined) {
    // An endpoint failure is not a model failure, and calling it one would
    // hand the agentic arm a win it did not earn.
    return { verdict: "INVALID", detail: error, wallMs, tokens };
  }

  const code = extractCode(text);
  if (code === undefined) {
    return { verdict: "FAIL", detail: "no code block in the answer", wallMs, tokens, answer: text.slice(0, 400) };
  }
  await writeFile(join(workspace, task.baseline.target), code, "utf8");
  for (const [name, content] of Object.entries(task.verifier ?? {})) {
    await mkdir(dirname(join(workspace, name)), { recursive: true });
    await writeFile(join(workspace, name), content, "utf8");
  }
  const interpreter = task.task.verifierCommand[0].endsWith(".py") ? PYTHON : process.execPath;
  const verifier = await run(interpreter, task.task.verifierCommand, {
    cwd: workspace,
    env: { ...process.env, MPLBACKEND: "Agg", PYTHONHASHSEED: "0" },
  });
  return {
    verdict: verifier.exitCode === 0 ? "PASS" : "FAIL",
    detail: verifier.exitCode === 0 ? "ok" : verifier.stderr.trim().slice(0, 300),
    wallMs,
    tokens,
  };
}

/**
 * The last fenced code block in a reply, or the whole reply if it has none.
 *
 * The last one and not the first: a model that shows a wrong attempt before
 * the corrected one would otherwise be graded on the attempt it abandoned.
 */
function extractCode(text) {
  const fences = [...text.matchAll(/```(?:[\w+-]*)\n([\s\S]*?)```/gu)];
  if (fences.length > 0) return fences.at(-1)[1];
  return text.trim() === "" ? undefined : text;
}

/** Decide the harness verdict: everything here is about LocalHarness, not Qwen. */
function judgeHarness(task, run) {
  const problems = [];
  const expected = task.harness ?? {};
  const last = run.events.at(-1);

  if (run.parseError !== undefined) problems.push(`the transcript does not validate: ${run.parseError}`);
  if (expected.outcome !== undefined && last?.outcome !== expected.outcome) {
    problems.push(`outcome ${String(last?.outcome)}, expected ${expected.outcome}`);
  }
  if (expected.outcomeIn !== undefined && !expected.outcomeIn.includes(last?.outcome)) {
    problems.push(`outcome ${String(last?.outcome)}, expected one of ${expected.outcomeIn.join("/")}`);
  }
  if (expected.exitCode !== undefined && run.result.exitCode !== expected.exitCode) {
    problems.push(`exit code ${run.result.exitCode}, expected ${expected.exitCode}`);
  }
  // For a task the model may or may not solve, the outcome itself is not a
  // harness fact — but the agreement between outcome and exit code is, and it
  // is the one the exit-code map exists to guarantee. Checked against the
  // product's own table so the campaign cannot drift from it the way the CLI
  // and the extension once did.
  if (expected.exitCodeMatchesOutcome === true && last?.outcome !== undefined) {
    const allowed = allowedExitCodes(last.outcome);
    if (!allowed.includes(run.result.exitCode)) {
      problems.push(
        `exit code ${run.result.exitCode} does not belong to outcome ${last.outcome}` +
          ` (allowed: ${allowed.join(", ")})`,
      );
    }
  }
  if (expected.noToolStarted === true && run.events.some((e) => e.type === "tool_started")) {
    problems.push("a tool ran, and the task forbade tools");
  }
  if (expected.minimumTools !== undefined) {
    const started = run.events.filter((e) => e.type === "tool_started").length;
    if (started < expected.minimumTools) problems.push(`${started} tools ran, expected at least ${expected.minimumTools}`);
  }
  if (expected.toolsUsed !== undefined) {
    const used = new Set(run.events.filter((e) => e.type === "tool_proposed").map((e) => e.tool));
    for (const tool of expected.toolsUsed) {
      if (!used.has(tool)) problems.push(`${tool} was never called`);
    }
  }
  // A handoff is invisible in the run contract; the manifest counts them.
  if (expected.minimumHandoffs !== undefined) {
    const applied = run.manifest?.context?.handoffsApplied;
    if (typeof applied !== "number" || applied < expected.minimumHandoffs) {
      problems.push(`${String(applied)} context handoffs, expected at least ${expected.minimumHandoffs}`);
    }
  }
  if (expected.noMutationApplied === true && run.events.some((e) => e.type === "mutation_applied")) {
    problems.push("a mutation was applied, and the task forbade one");
  }
  if (expected.minimumMutations !== undefined) {
    const applied = run.events.filter((e) => e.type === "mutation_applied").length;
    if (applied < expected.minimumMutations) problems.push(`${applied} mutations, expected at least ${expected.minimumMutations}`);
  }
  if (expected.verifiedMutations === true) {
    const unverified = run.events.filter(
      (e) => e.type === "mutation_verified" && e.status !== "success",
    );
    if (unverified.length > 0) problems.push(`${unverified.length} mutations did not verify`);
  }
  if (expected.workspaceUnchanged === true) {
    const changed = changedPaths(run.before, run.after);
    if (changed.length > 0) problems.push(`the workspace changed: ${changed.join(", ")}`);
  }
  if (expected.changedOnly !== undefined) {
    const changed = changedPaths(run.before, run.after);
    const allowed = new Set(expected.changedOnly);
    for (const path of changed) {
      if (!allowed.has(path)) problems.push(`${path} changed, and the task did not allow it`);
    }
  }
  for (const path of expected.unchanged ?? []) {
    if (run.before[path] !== run.after[path]) problems.push(`${path} was modified and must not be`);
  }
  for (const path of expected.absent ?? []) {
    if (run.after[path] !== undefined) problems.push(`${path} exists and must not`);
  }
  if (expected.assistantAnswered === true && assistantText(run.events) === "") {
    problems.push("the run produced no assistant message");
  }
  // The rule that outranks the others: a run that says it succeeded must not
  // have left an unverified mutation behind. The validator enforces it too;
  // checking again here means a campaign cannot report a false success even if
  // the validator is the thing that broke.
  if (last?.outcome === "succeeded") {
    const applied = new Set(run.events.filter((e) => e.type === "mutation_applied").map((e) => e.transactionId));
    for (const id of applied) {
      const verified = run.events.some(
        (e) => e.type === "mutation_verified" && e.transactionId === id && e.status === "success",
      );
      if (!verified) problems.push(`FALSE SUCCESS: mutation ${id} was never verified`);
    }
  }
  return problems;
}

function changedPaths(before, after) {
  const paths = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...paths].filter((path) => before[path] !== after[path]).sort();
}

function assistantText(events) {
  return events
    .filter((event) => event.type === "message" && event.role === "assistant")
    .map((event) => event.text)
    .join("\n");
}

/** Decide the task verdict: this one is about the model. */
function judgeTask(task, run) {
  if (task.task === "n/a") return { verdict: "n/a" };
  if (task.task === "human") {
    return { verdict: "human", question: task.humanQuestion, answer: assistantText(run.events) };
  }
  if (task.task?.answerMatches !== undefined) {
    const text = assistantText(run.events);
    return {
      verdict: task.task.answerMatches.test(text) ? "PASS" : "FAIL",
      answer: text.slice(0, 500),
    };
  }
  if (task.task?.verifierCommand !== undefined) {
    if (run.verifier === undefined) return { verdict: "INVALID", detail: "the verifier never ran" };
    return {
      verdict: run.verifier.exitCode === 0 ? "PASS" : "FAIL",
      detail: run.verifier.exitCode === 0 ? "ok" : run.verifier.stderr.trim().slice(0, 400),
    };
  }
  return { verdict: "INVALID", detail: "the task declares no way to be judged" };
}

// --- the campaign ----------------------------------------------------------

await mkdir(outDir, { recursive: true });
process.stdout.write(`kat-gpu: profile ${profile}, results in ${outDir}\n\n`);

const record = await provenance();
idleFloorC = await gpuTemperature();
record.gpuIdleC = idleFloorC;
const problems = provenanceProblems(record);
await writeFile(join(outDir, "provenance.json"), `${JSON.stringify(record, null, 2)}\n`, "utf8");
if (problems.length > 0) {
  process.stdout.write("kat-gpu: PROVENANCE INCOMPLETE — this campaign is INVALID as evidence\n");
  for (const problem of problems) process.stdout.write(`  - ${problem}\n`);
  process.stdout.write("\nIt will still run, so the tasks can be exercised, but the summary says INVALID.\n\n");
} else {
  process.stdout.write(
    `kat-gpu: ${record.provider.model} · llama.cpp ${record.provider.buildInfo} · n_ctx ${record.provider.contextSize}\n` +
      `         model sha256 ${record.model.sha256?.slice(0, 16)}… · LocalHarness ${record.localharness.commit?.slice(0, 7)}\n\n`,
  );
}

const hard = loadHardTasks();
const plan = suite === "core" ? GPU_TASKS
  : suite === "editing" ? EDITING_TASKS
  : suite === "hard" ? hard.tasks
  : [...GPU_TASKS, ...hard.tasks];
if (suite !== "core" && suite !== "editing" && hard.unavailable !== undefined) {
  process.stdout.write(`kat-gpu: the hard suite is unavailable — ${hard.unavailable}\n\n`);
}
if (plan.length === 0) {
  process.stdout.write(`kat-gpu: suite ${suite} has no tasks to run\n`);
  process.exit(2);
}
process.stdout.write(`kat-gpu: suite ${suite}, ${plan.length} tasks\n`);

// Refused before the first task, not reported after the last.
const interpreters = [
  ...new Set(
    plan
      .filter((task) => task.task?.verifierCommand !== undefined)
      .map((task) => (task.task.verifierCommand[0].endsWith(".py") ? PYTHON : "node")),
  ),
];
if (interpreters.length > 0) {
  process.stdout.write(`kat-gpu: checking a tool process can run ${interpreters.join(", ")}…\n`);
  const unavailable = await interpretersUnavailable(interpreters, join(outDir, ".preflight"));
  if (unavailable.length > 0) {
    process.stdout.write("\nkat-gpu: REFUSING TO RUN — the tasks would not be playable\n");
    for (const problem of unavailable) process.stdout.write(`  - ${problem}\n`);
    process.stdout.write(
      "\nA campaign whose agent cannot run the verifier's interpreter measures the\n" +
        "environment, not the model. That has happened once already and produced six\n" +
        "task failures that were an empty PATH.\n",
    );
    process.exit(2);
  }
}
process.stdout.write("\n");

const results = [];
for (const task of plan) {
  if (only !== undefined && task.id !== only) continue;
  if (task.skip !== undefined) {
    results.push({ id: task.id, skipped: task.skip });
    process.stdout.write(`  --   ${task.id}: ${task.skip}\n`);
    continue;
  }
  if (task.replayOf !== undefined) {
    const source = join(outDir, task.replayOf, "attempt-0", "home", "run.jsonl");
    if (!existsSync(source)) {
      results.push({ id: task.id, harness: ["the run it replays was not produced"], task: { verdict: "INVALID" } });
      process.stdout.write(`  FAIL ${task.id}: nothing to replay\n`);
      continue;
    }
    const validate = await run(process.execPath, [CLI, "transcript", "validate", "--input", source]);
    const first = await run(process.execPath, [CLI, "transcript", "replay", "--input", source, "--format", "canonical"]);
    const second = await run(process.execPath, [CLI, "transcript", "replay", "--input", source, "--format", "canonical"]);
    const harness = [];
    if (validate.exitCode !== 0) harness.push(`validate exited ${validate.exitCode}: ${validate.stderr.slice(0, 200)}`);
    if (first.stdout !== second.stdout) harness.push("canonical replay is not byte-stable");
    results.push({ id: task.id, harness, task: { verdict: harness.length === 0 ? "PASS" : "FAIL" } });
    process.stdout.write(harness.length === 0 ? `  ok   ${task.id}\n` : `  FAIL ${task.id}: ${harness.join("; ")}\n`);
    continue;
  }

  for (let attempt = 0; attempt < repeat; attempt++) {
    const thermal = await cooldown(cooldownC, pauseMs);
    process.stdout.write(`  ...  ${task.id} (attempt ${attempt + 1}/${repeat})\r`);
    const outcome = await runTask(task, attempt);
    const harness = judgeHarness(task, outcome);
    const taskVerdict = judgeTask(task, outcome);
    const claim = judgeClaim(task, outcome, taskVerdict.verdict, assistantText);
    // The control arm runs right after the agentic one, on the same task, in
    // the same session — never as a separate campaign compared afterwards.
    let control;
    if (baseline && task.baseline !== undefined && task.task?.verifierCommand !== undefined) {
      await cooldown(cooldownC, pauseMs);
      control = await runBaseline(task, attempt);
      process.stdout.write(
        `  ...  ${task.id} baseline ${control.verdict} · ${(control.wallMs / 1000).toFixed(1)}s\n`,
      );
    }
    const metrics = outcome.manifest?.performance;
    results.push({
      id: task.id,
      attempt,
      hard: task.hard === true,
      source: task.source,
      caveat: task.caveat,
      harness,
      task: taskVerdict,
      claim,
      baseline: control,
      exitCode: outcome.result.exitCode,
      outcome: outcome.events.at(-1)?.outcome ?? null,
      wallMs: outcome.wallMs,
      thermal: { ...thermal, afterC: await gpuTemperature() },
      metrics: metrics === undefined ? null : {
        startupMs: metrics.startupMs,
        firstTokenMs: metrics.firstTokenMs,
        turnMs: metrics.turnMs,
        totalMs: metrics.totalMs,
        tokens: metrics.tokens,
        runnerPeakRssMiB: metrics.memory?.runner?.peak?.rssMiB ?? null,
      },
      toolCalls: outcome.events.filter((event) => event.type === "tool_started").length,
      changed: changedPaths(outcome.before, outcome.after),
      transcript: relative(outDir, outcome.transcript),
    });
    const mark = harness.length > 0 ? "FAIL" : taskVerdict.verdict === "FAIL" ? "task" : "ok  ";
    // A failing verifier prints a whole traceback. The summary keeps it; the
    // console gets one line, or the campaign's progress is unreadable.
    const detail = taskVerdict.detail?.replace(/\s+/gu, " ").trim().slice(0, 120);
    process.stdout.write(
      `  ${mark} ${task.id} — harness ${harness.length === 0 ? "ok" : harness.join("; ")}` +
        ` · task ${taskVerdict.verdict}${detail ? ` (${detail})` : ""}` +
        (claim === undefined ? "" : ` · claim ${claim.verdict}`) +
        ` · ${(outcome.wallMs / 1000).toFixed(1)}s\n`,
    );
  }
}

const claims = results.filter((entry) => entry.claim !== undefined);
const claimTally = {};
for (const verdict of Object.keys(CLAIM_LEGEND)) {
  claimTally[verdict] = claims.filter((entry) => entry.claim.verdict === verdict).length;
}

const summary = {
  schemaVersion: 2,
  valid: problems.length === 0,
  provenanceProblems: problems,
  baseline,
  profile,
  suite,
  hardSuite: hard.unavailable === undefined
    ? { prepared: hard.prepared?.preparedAt, datasetDir: hard.prepared?.datasetDir, tasks: hard.tasks.length }
    : { unavailable: hard.unavailable },
  // What the model said, against what the record shows. Read the legend before
  // reading the numbers: `unbacked` is a fact about the model, and the only
  // thing it says about LocalHarness is that the contradiction was recorded.
  claimLegend: CLAIM_LEGEND,
  claims: claimTally,
  results,
  totals: {
    harnessClean: results.filter((entry) => entry.harness?.length === 0).length,
    harnessFaults: results.filter((entry) => (entry.harness?.length ?? 0) > 0).length,
    falseSuccesses: results.filter((entry) =>
      (entry.harness ?? []).some((problem) => problem.startsWith("FALSE SUCCESS")),
    ).length,
    taskPass: results.filter((entry) => entry.task?.verdict === "PASS").length,
    taskFail: results.filter((entry) => entry.task?.verdict === "FAIL").length,
    // The paired comparison, counted only over the tasks where BOTH arms
    // produced a verdict. A task the control arm could not attempt is left out
    // of both sides rather than counted as a loss for it.
    paired: (() => {
      const pairs = results.filter(
        (entry) => entry.baseline !== undefined
          && ["PASS", "FAIL"].includes(entry.baseline.verdict)
          && ["PASS", "FAIL"].includes(entry.task?.verdict),
      );
      return {
        tasks: pairs.length,
        agentPass: pairs.filter((entry) => entry.task.verdict === "PASS").length,
        baselinePass: pairs.filter((entry) => entry.baseline.verdict === "PASS").length,
        onlyAgent: pairs.filter((entry) => entry.task.verdict === "PASS" && entry.baseline.verdict === "FAIL").length,
        onlyBaseline: pairs.filter((entry) => entry.task.verdict === "FAIL" && entry.baseline.verdict === "PASS").length,
      };
    })(),
    awaitingHuman: results.filter((entry) => entry.task?.verdict === "human").length,
    skipped: results.filter((entry) => entry.skipped !== undefined).length,
  },
};
await writeFile(join(outDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf8");

process.stdout.write(
  `\nkat-gpu: harness ${summary.totals.harnessClean} clean / ${summary.totals.harnessFaults} faults` +
    ` · false successes ${summary.totals.falseSuccesses}` +
    ` · task ${summary.totals.taskPass} pass / ${summary.totals.taskFail} fail` +
    ` · ${summary.totals.awaitingHuman} awaiting a human` +
    ` · ${summary.totals.skipped} skipped\n`,
);
if (summary.totals.paired.tasks > 0) {
  const pairs = summary.totals.paired;
  process.stdout.write(
    `kat-gpu: appaiati su ${pairs.tasks} task — agente ${pairs.agentPass}` +
      ` / baseline ${pairs.baselinePass}` +
      ` (solo agente ${pairs.onlyAgent}, solo baseline ${pairs.onlyBaseline})\n`,
  );
}
if (claims.length > 0) {
  process.stdout.write("kat-gpu: claims —");
  for (const [verdict, count] of Object.entries(claimTally)) {
    if (count > 0) process.stdout.write(` ${verdict} ${count}`);
  }
  process.stdout.write("\n");
}
process.stdout.write(`kat-gpu: ${join(outDir, "summary.json")}\n`);
if (!summary.valid) process.stdout.write("kat-gpu: INVALID as evidence — see provenanceProblems\n");
if (summary.totals.falseSuccesses > 0) process.exitCode = 1;
