#!/usr/bin/env node
/**
 * The shipped binary, not the built tree.
 *
 * The contract suite runs `node apps/cli/dist/main.js`, which proves the CLI
 * and assumes the packaging. This run proves the packaging: the standalone
 * executable carries its own Node, its own bundle and its tree-sitter
 * grammars, and every one of those can be broken by a build change without a
 * single unit test noticing. A user who downloads the binary meets this
 * artifact and nothing else.
 *
 *   node test/cli-smoke/run.mjs [--build] [--keep]
 *
 * Without --build an existing dist-standalone is used; with it the binary is
 * rebuilt first. When no binary exists at all the run reports "not verified"
 * and exits 2 rather than silently passing.
 *
 * The endpoint is scripted and the HOME, workspace and config are temporary:
 * the smoke never touches a real model or a real chat.
 */

import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseRunJsonl } from "@localharness/protocol";
import { createEnvironment, listTranscripts, writeConfig } from "../contract/harness/environment.mjs";
import { startFakeProvider } from "../fake-provider/server.mjs";
import { say, writeFile as writeFileStep } from "../fake-provider/scripts.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const args = process.argv.slice(2);
const keep = args.includes("--keep");
const exe = join(
  REPO_ROOT,
  "dist-standalone",
  process.platform === "win32" ? "localharness.exe" : "localharness",
);

/**
 * Run the binary to completion without blocking this process.
 *
 * Everything the child talks to — the scripted endpoint — lives here, so the
 * event loop has to stay free while the child runs.
 */
function runToCompletion(command, args, options = {}) {
  return new Promise((settle, reject) => {
    const child = spawn(command, args, {
      cwd: environment.workspace,
      env: environment.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      ...options,
    });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { err += chunk; });
    child.once("error", reject);
    child.once("exit", (code, signal) =>
      settle({ status: signal === null ? code : 99, stdout: out, stderr: err }),
    );
  });
}

const checks = [];
async function check(name, body) {
  try {
    await body();
    checks.push({ name, ok: true });
    process.stdout.write(`  ok   ${name}\n`);
  } catch (error) {
    checks.push({ name, ok: false });
    process.stdout.write(`  FAIL ${name}: ${error}\n`);
  }
}

if (args.includes("--build")) {
  process.stdout.write("cli-smoke: rebuilding the standalone binary\n");
  execFileSync(process.execPath, [join(REPO_ROOT, "scripts", "build-standalone.mjs")], {
    cwd: REPO_ROOT,
    stdio: "inherit",
  });
}

if (!existsSync(exe)) {
  process.stdout.write(
    `cli-smoke: not verified — ${exe} does not exist.\n` +
      "Run with --build, or run npm run build:standalone first.\n",
  );
  process.exit(2);
}

/**
 * One answer and one gated mutation: enough to prove the binary can reach an
 * endpoint, run a tool, write to the workspace and persist a transcript. A
 * packaging failure shows up in every one of those, usually as a missing
 * module or a grammar the bundle forgot.
 */
const turns = [
  say("Il binario risponde."),
  writeFileStep("creato.txt", ["dal binario"]),
  say("Done."),
];

const environment = await createEnvironment({ id: "cli-smoke", profile: "alpha" });
await writeFile(join(environment.workspace, "base.txt"), "base\n", "utf8");
execFileSync("git", ["init", "--initial-branch=main"], { cwd: environment.workspace, stdio: "ignore" });
execFileSync("git", ["config", "user.email", "smoke@localharness.invalid"], { cwd: environment.workspace });
execFileSync("git", ["config", "user.name", "LocalHarness Smoke"], { cwd: environment.workspace });
execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: environment.workspace });
execFileSync("git", ["add", "."], { cwd: environment.workspace });
execFileSync("git", ["commit", "-m", "test: initial workspace"], { cwd: environment.workspace, stdio: "ignore" });
const provider = await startFakeProvider({ turns, port: 0 });
await writeConfig(environment, [
  {
    name: "alpha",
    apiBase: `http://127.0.0.1:${provider.port}/v1`,
    fileWritesPolicy: "ask",
  },
]);

let output = "";
let stderr = "";
let answered = 0;
const child = spawn(exe, [], {
  cwd: environment.workspace,
  env: environment.env,
  stdio: ["pipe", "pipe", "pipe"],
});
child.stdout.setEncoding("utf8");
child.stderr.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
  output += chunk;
  // The consent question is the binary's own text; answering it by matching
  // that text is the same thing a person does.
  const prompts = occurrences(output, "Confirm › run ");
  while (answered < prompts) {
    answered += 1;
    child.stdin.write("y\n");
  }
});
child.stderr.on("data", (chunk) => {
  stderr += chunk;
});

try {
  await check("the binary starts and reaches its prompt", async () => {
    await waitFor(() => output.includes("You › "), "the first prompt");
  });

  await check("it answers from the configured endpoint", async () => {
    child.stdin.write("Rispondi\n");
    await waitFor(
      () => output.includes("Il binario risponde"),
      "the scripted answer",
    );
  });

  await check("it runs a gated tool and writes to the workspace", async () => {
    child.stdin.write("Create the file\n");
    await waitFor(() => output.includes("Done"), "the turn to finish");
    const content = await readFile(join(environment.workspace, "creato.txt"), "utf8");
    if (!content.includes("dal binario")) {
      throw new Error(`unexpected content: ${JSON.stringify(content)}`);
    }
  });

  await check("it persists a transcript under the private HOME", async () => {
    const transcripts = await listTranscripts(environment.transcriptsDir);
    if (transcripts.length === 0) throw new Error("no transcript was written");
    const text = await readFile(transcripts[transcripts.length - 1], "utf8");
    const kinds = text
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line).type);
    for (const required of ["user_message", "tool_call_finished", "turn_stopped"]) {
      if (!kinds.includes(required)) {
        throw new Error(`transcript has no ${required} event`);
      }
    }
  });

  await check("interactive controls stay host-side and remain usable", async () => {
    child.stdin.write("/status\n");
    await waitFor(() => output.includes("mode profile"), "the status card");
    child.stdin.write("/permissions deny\n");
    await waitFor(() => output.includes("session permissions: deny"), "the permission override");
    child.stdin.write("/permissions profile\n");
    await waitFor(() => output.includes("session permissions: profile"), "the profile permissions");
    child.stdin.write("/diff\n");
    await waitFor(() => output.includes("no tracked Git change"), "the Git diff result");
    child.stdin.write("/undo\n");
    await waitFor(
      () => output.includes("reverted change"),
      "the verified mutation undo",
    );
    if (existsSync(join(environment.workspace, "creato.txt"))) {
      throw new Error("/undo did not restore the workspace");
    }
    child.stdin.write("/new\n");
    await waitFor(() => output.includes("new conversation opened"), "the new chat");
  });

  await check("tree-sitter grammars travel with the binary", async () => {
    child.stdin.write("/exit\n");
    child.stdin.end();
    await waitFor(() => child.exitCode !== null, "the binary to exit", 20_000);
    // A missing grammar directory surfaces as a load error on stderr rather
    // than as a failed turn, which is exactly the kind of packaging break a
    // functional assertion alone would sail past.
    if (/cannot find module|ENOENT.*wasm|failed to load/iu.test(stderr)) {
      throw new Error(`packaging errors on stderr: ${stderr.slice(0, 400)}`);
    }
  });

  // Everything above ran the binary where it was built. The package is meant
  // to be downloaded and put somewhere, and a dependency on its build
  // location would only show up there — which is where these run.
  const moved = await mkdtemp(join(tmpdir(), "localharness-standalone-"));
  const movedExe = join(moved, process.platform === "win32" ? "localharness.exe" : "localharness");

  await check("the package works when copied out of the repository", async () => {
    await cp(join(REPO_ROOT, "dist-standalone"), moved, { recursive: true });
    const { stdout: help } = await runToCompletion(movedExe, ["--help"]);
    if (!help.includes("localharness run")) {
      throw new Error(`the moved binary did not print its usage: ${help.slice(0, 200)}`);
    }
  });

  await check("--version names the package version, not unknown", async () => {
    // No package.json travels with the executable: the version is written into
    // the bundle at build time, and a missing one used to print "unknown".
    const expected = JSON.parse(await readFile(join(REPO_ROOT, "apps", "cli", "package.json"), "utf8")).version;
    const { stdout: version } = await runToCompletion(movedExe, ["--version"]);
    if (!version.startsWith(`localharness ${expected} (build `)) {
      throw new Error(`--version printed ${JSON.stringify(version.trim())}, expected ${expected}`);
    }
  });

  await check("it runs headless from the moved package, with no Node in sight", async () => {
    const promptPath = join(moved, "prompt.txt");
    const transcript = join(moved, "run.jsonl");
    const artifacts = join(moved, "artifacts");
    await writeFile(promptPath, "Rispondi", "utf8");
    provider.rescript([say("Il binario spostato risponde")]);
    // Asynchronous on purpose. The scripted provider runs inside THIS process,
    // so a synchronous spawn blocks the event loop that has to answer the
    // child's request: the run then waits out its provider timeout and fails
    // for a reason that has nothing to do with the binary under test.
    const result = await runToCompletion(movedExe, [
      "run", "--profile", "alpha", "--input", promptPath, "--format", "jsonl",
      "--transcript", transcript, "--artifacts", artifacts,
    ]);
    if (result.status !== 0) {
      throw new Error(`headless from the moved package exited ${result.status}: ${result.stderr}`);
    }
    const events = parseRunJsonl(await readFile(transcript, "utf8"));
    if (events.at(-1)?.outcome !== "succeeded") {
      throw new Error(`unexpected outcome: ${JSON.stringify(events.at(-1))}`);
    }
    // The manifest has to say it came from the standalone; a package that
    // reports itself as a Node run cannot be told apart in a KAT summary.
    const manifest = JSON.parse(
      await readFile(join(artifacts, `${events[0].runId}.manifest.json`), "utf8"),
    );
    if (manifest.localharness?.standalone !== true) {
      throw new Error(`the manifest does not identify the standalone: ${JSON.stringify(manifest.localharness)}`);
    }
  });

  await check("the manifest hashes describe the files that shipped", async () => {
    const manifest = JSON.parse(
      await readFile(join(moved, "localharness-standalone.manifest.json"), "utf8"),
    );
    for (const [name, expected] of Object.entries(manifest.files)) {
      const actual = createHash("sha256")
        .update(await readFile(join(moved, name)))
        .digest("hex");
      if (actual !== expected) throw new Error(`${name} does not match its manifest hash`);
    }
  });

  if (!keep) await rm(moved, { recursive: true, force: true }).catch(() => {});
} finally {
  if (child.exitCode === null) child.kill();
  await provider.close().catch(() => {});
  if (!keep) await environment.cleanup().catch(() => {});
  else process.stdout.write(`cli-smoke: kept ${environment.workspace}\n`);
}

const failed = checks.filter((entry) => !entry.ok);
if (failed.length > 0) {
  process.stdout.write(`\nTerminal:\n${output.slice(-2000)}\n`);
  if (stderr) process.stdout.write(`\nstderr:\n${stderr.slice(-2000)}\n`);
}
process.stdout.write(
  `\ncli-smoke: ${checks.length - failed.length}/${checks.length} checks passed\n`,
);
process.exit(failed.length === 0 ? 0 : 1);

function occurrences(text, needle) {
  let count = 0;
  let index = text.indexOf(needle);
  while (index >= 0) {
    count += 1;
    index = text.indexOf(needle, index + needle.length);
  }
  return count;
}

async function waitFor(predicate, description, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${description}`);
    }
    await new Promise((wait) => setTimeout(wait, 25));
  }
}
