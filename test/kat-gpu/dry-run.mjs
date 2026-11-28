#!/usr/bin/env node

/**
 * The GPU campaign, driven by a scripted endpoint instead of a model.
 *
 *   node test/kat-gpu/dry-run.mjs
 *
 * The point is not to measure anything — a scripted answer measures nothing —
 * but to find out whether the campaign itself works before someone spends an
 * hour of GPU time discovering that it does not. It runs the same runner, the
 * same tasks and the same judges; only the endpoint is a fake.
 *
 * Two things it proves. The apparatus runs end to end. And the provenance gate
 * refuses: a fake endpoint cannot name a model file, so the summary comes back
 * INVALID, which is the behaviour a real campaign depends on.
 *
 * `--suite` and `--baseline` are forwarded, so the hard suite and the control
 * arm can be exercised here too:
 *
 *   node test/kat-gpu/dry-run.mjs --suite all --baseline
 *
 * That is the cheap way to find a wiring bug in either of them. A scripted
 * answer will not solve a BigCodeBench task, and is not meant to: what is
 * under test is that every task reaches a verdict.
 */

import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startFakeProvider } from "../fake-provider/server.mjs";
import { say } from "../fake-provider/scripts.mjs";

const ROOT = resolve(join(dirname(fileURLToPath(import.meta.url)), "..", ".."));

// One answer, repeated: the campaign asks for many turns and the script must
// not run out, or the endpoint starts returning 500 and every task fails for
// a reason that is about the fake rather than about the campaign.
const provider = await startFakeProvider({
  turns: Array.from({ length: 200 }, () => say("test answer for the dry-run campaign")),
  port: 0,
});

const root = await mkdtemp(join(tmpdir(), "localharness-kat-gpu-dry-"));
const home = join(root, "home");
await mkdir(join(home, ".localharness"), { recursive: true });
const configPath = join(home, ".localharness", "config.yaml");
await writeFile(
  configPath,
  [
    "defaultProfile: local",
    "profiles:",
    "  local:",
    "    model:",
    `      apiBase: ${provider.apiBase}`,
    "      model: fake-model",
    "      maxOutputTokens: 256",
    "    tools:",
    "      fileWritesPolicy: deny",
    "      terminalPolicy: deny",
    "",
  ].join("\n"),
  "utf8",
);

const out = join(root, "results");
// Forwarded as given: a dry run that quietly ran a different suite from the one
// asked for would be reassurance about the wrong apparatus.
const forwarded = process.argv.slice(2);
const child = spawn(
  process.execPath,
  [join(ROOT, "test", "kat-gpu", "run.mjs"), "--profile", "local", "--out", out, ...forwarded],
  {
    cwd: ROOT,
    env: { ...process.env, LOCALHARNESS_CONFIG: configPath },
    stdio: ["ignore", "pipe", "pipe"],
  },
);
let output = "";
child.stdout.setEncoding("utf8");
child.stderr.setEncoding("utf8");
child.stdout.on("data", (chunk) => { output += chunk; process.stdout.write(chunk); });
child.stderr.on("data", (chunk) => { output += chunk; process.stderr.write(chunk); });
const exitCode = await new Promise((settle) => child.once("exit", settle));

try {
  const summary = JSON.parse(await readFile(join(out, "summary.json"), "utf8"));
  const problems = [];
  if (summary.valid !== false) {
    problems.push("a scripted endpoint produced a campaign marked valid; the provenance gate is not gating");
  }
  if (summary.results.length === 0) problems.push("the campaign ran no tasks");
  // The apparatus is what is under test, so what matters is that every task
  // reached a verdict — not which verdict a fake answer earned.
  const unjudged = summary.results.filter(
    (entry) => entry.skipped === undefined && entry.task === undefined,
  );
  if (unjudged.length > 0) {
    problems.push(`${unjudged.length} task(s) produced no verdict: ${unjudged.map((e) => e.id).join(", ")}`);
  }
  process.stdout.write(
    problems.length === 0
      ? `\nkat-gpu dry run: OK — ${summary.results.length} task(s) judged, campaign correctly marked INVALID\n`
      : `\nkat-gpu dry run: FAIL\n${problems.map((p) => `  - ${p}\n`).join("")}`,
  );
  if (problems.length > 0) process.exitCode = 1;
} catch (error) {
  process.stdout.write(`\nkat-gpu dry run: FAIL — no summary was written (${String(error)}), runner exited ${exitCode}\n`);
  process.exitCode = 1;
} finally {
  await provider.close().catch(() => {});
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
}
