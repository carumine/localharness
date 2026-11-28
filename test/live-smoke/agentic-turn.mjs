#!/usr/bin/env node
/**
 * One real agentic turn against a real model, verified from outside.
 *
 * The Extension Host E2E proves the packaged artifact installs, activates and
 * reaches its endpoint; the contract suite proves the hosts agree. Neither
 * involves a model that can be wrong. This does: a live `llama-server` gets a
 * small, honest bug to fix in a scratch workspace, through the **shipped CLI**
 * — the same core, tools, policy and verification the extension composes, with
 * a terminal instead of a webview.
 *
 * The postcondition is checked here, not read from the transcript: the fixed
 * function is executed and its answer compared. A model that says it fixed the
 * bug and a workspace where the bug is gone are different claims, and only the
 * second one counts.
 *
 *   node test/live-smoke/agentic-turn.mjs --api-base http://127.0.0.1:8080/v1
 *
 * Everything lives under an isolated HOME in `.tmp/`: the operator's own chats,
 * config and journals are never touched.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const CLI_ENTRY = join(REPO_ROOT, "apps", "cli", "dist", "main.js");

const args = process.argv.slice(2);
const valueAfter = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const apiBase = valueAfter("--api-base") ?? "http://127.0.0.1:8080/v1";
const model = valueAfter("--model");
const keep = args.includes("--keep");

/** The bug: the loop stops one element short, so the total is wrong. */
const BUGGY_SOURCE = [
  "export function total(values) {",
  "  let sum = 0;",
  "  for (let index = 0; index < values.length - 1; index += 1) {",
  "    sum += values[index];",
  "  }",
  "  return sum;",
  "}",
  "",
].join("\n");

const TASK =
  "In src/total.js the total function ignores the last element: total([1, 2, 3]) " +
  "returns 3 instead of 6. Fix src/total.js with edit_file, then stop.";

function log(message) {
  process.stdout.write(`${message}\n`);
}

async function main() {
  if (!existsSync(CLI_ENTRY)) {
    log(`NOT VERIFIED: ${CLI_ENTRY} is missing — run "npm run build" first.`);
    return 2;
  }
  try {
    const response = await fetch(`${apiBase}/models`, { signal: AbortSignal.timeout(5_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
  } catch (error) {
    log(`NOT VERIFIED: ${apiBase} is not answering (${String(error)}). Start llama-server first.`);
    return 2;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const root = join(REPO_ROOT, ".tmp", `live-agentic-${stamp}`);
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  await mkdir(join(home, ".localharness"), { recursive: true });
  await mkdir(join(workspace, "src"), { recursive: true });
  await writeFile(join(workspace, "src", "total.js"), BUGGY_SOURCE, "utf8");
  await writeFile(
    join(home, ".localharness", "config.yaml"),
    [
      "defaultProfile: live",
      "profiles:",
      "  live:",
      "    model:",
      `      apiBase: ${apiBase}`,
      ...(model ? [`      model: ${model}`] : []),
      "      maxOutputTokens: 2048",
      "    tools:",
      // Consent is exercised, not disabled: the driver answers the prompt the
      // way a person would, and a refusal would still leave the file untouched.
      "      fileWritesPolicy: ask",
      "      terminalPolicy: ask",
      "",
    ].join("\n"),
    "utf8",
  );

  const environment = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    LOCALHARNESS_CONFIG: join(home, ".localharness", "config.yaml"),
    LOCALHARNESS_PROFILE: "live",
    LOCALHARNESS_WORKSPACE: workspace,
  };

  log(`workspace: ${workspace.replace(REPO_ROOT, ".")}`);
  log(`task: ${TASK}`);
  log("waiting for a real model to work; this is not a unit test\n");

  const child = spawn(process.execPath, [CLI_ENTRY], {
    cwd: workspace,
    env: environment,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let output = "";
  let stderr = "";
  let answered = 0;
  const startedAt = Date.now();
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    output += chunk;
    process.stdout.write(chunk);
    const prompts = count(output, "[confirm] allow ");
    while (answered < prompts) {
      answered += 1;
      child.stdin.write("y\n");
    }
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  await waitFor(() => output.includes("you> "), 120_000, "the CLI prompt", () => output + stderr);
  child.stdin.write(`${TASK}\n`);
  // One prompt for the banner, one when the turn is over.
  await waitFor(() => count(output, "you> ") > 1, 900_000, "the turn to finish", () => output);
  const elapsedMs = Date.now() - startedAt;
  child.stdin.write("/exit\n");
  child.stdin.end();
  await new Promise((done) => child.once("exit", done));

  // The postcondition, executed rather than believed.
  const fixedPath = join(workspace, "src", "total.js");
  const source = await readFile(fixedPath, "utf8").catch(() => "");
  let answer;
  try {
    const module = await import(`${new URL(`file:///${fixedPath.replaceAll("\\", "/")}`).href}?t=${Date.now()}`);
    answer = module.total([1, 2, 3]);
  } catch (error) {
    answer = `did not load: ${String(error)}`;
  }

  const transcript = await newestTranscript(join(home, ".localharness", "transcripts"));
  const events = transcript ? await readEvents(transcript) : [];
  const calls = events.filter((event) => event.type === "tool_call_finished");
  const stop = events.findLast((event) => event.type === "turn_stopped");
  const metrics = events.filter((event) => event.type === "generation_metrics");
  const tokens = metrics.reduce(
    (sum, event) => sum + (event.metrics?.completionTokens ?? 0),
    0,
  );

  log("\n--- live agentic turn ---");
  log(`- elapsed: ${(elapsedMs / 1000).toFixed(1)} s`);
  log(`- generations: ${metrics.length}, completion tokens: ${tokens}`);
  log(`- tool calls: ${calls.map((call) => `${nameOf(events, call.callId)}=${call.outcome.status}`).join(", ") || "none"}`);
  log(`- consent prompts answered: ${answered}`);
  log(`- stop reason: ${stop?.reason ?? "none recorded"}`);
  log(`- total([1, 2, 3]) now returns: ${JSON.stringify(answer)}`);
  const fixed = answer === 6;
  log(`- postcondition: ${fixed ? "PASS — the bug is gone" : "FAIL — the bug survived"}`);
  if (!fixed) log(`  current source:\n${source}`);
  if (!keep) log(`\n(run directory kept: ${root.replace(REPO_ROOT, ".")})`);

  return fixed ? 0 : 1;
}

function nameOf(events, callId) {
  const proposal = events.find(
    (event) => event.type === "tool_call_proposed" && event.request.callId === callId,
  );
  return proposal?.request.name ?? "tool";
}

function count(text, needle) {
  let total = 0;
  let index = text.indexOf(needle);
  while (index >= 0) {
    total += 1;
    index = text.indexOf(needle, index + needle.length);
  }
  return total;
}

async function newestTranscript(directory) {
  const { readdir } = await import("node:fs/promises");
  const names = (await readdir(directory).catch(() => [])).filter((name) =>
    name.endsWith(".jsonl"),
  );
  return names.length > 0 ? join(directory, names.sort().at(-1)) : undefined;
}

async function readEvents(path) {
  const text = await readFile(path, "utf8");
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));
}

async function waitFor(predicate, timeoutMs, description, dump) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(
        `timed out after ${timeoutMs}ms waiting for ${description}:\n${dump().slice(-2_000)}`,
      );
    }
    await new Promise((done) => setTimeout(done, 200));
  }
}

process.exit(await main());
