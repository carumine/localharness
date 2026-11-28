#!/usr/bin/env node

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseRunJsonl } from "@localharness/protocol";
import { callTool, neverEnds, say } from "../fake-provider/scripts.mjs";
import { startFakeProvider } from "../fake-provider/server.mjs";

const ROOT = resolve(join(fileURLToPath(new URL(".", import.meta.url)), "..", ".."));
const CLI = join(ROOT, "apps", "cli", "dist", "main.js");
const root = await mkdtemp(join(tmpdir(), "localharness-headless-"));
const home = join(root, "home");
const workspace = join(root, "workspace");
const config = join(home, ".localharness", "config.yaml");
const prompt = join(root, "prompt.txt");
const transcript = join(root, "run.jsonl");
const artifacts = join(root, "artifacts");
const provider = await startFakeProvider({ turns: [say("headless ok")], port: 0 });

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
      "      reasoningEffort: none",
      "      preserveThinking: true",
      "    tools:",
      "      fileWritesPolicy: deny",
      "      terminalPolicy: deny",
      "    agent:",
      "      maxIdenticalCalls: 6",
      "      contextEpoch:",
      "        triggerRatio: 0.9",
      "        minimumReclaimBytes: 4096",
      "        minimumGeneration: 2",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(prompt, "answer with one word", "utf8");

  let stdout = "";
  let stderr = "";
  const child = spawn(
    process.execPath,
    [CLI, "run", "--profile", "alpha", "--input", prompt, "--format", "jsonl", "--transcript", transcript, "--artifacts", artifacts],
    {
      cwd: workspace,
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        LOCALHARNESS_CONFIG: config,
        LOCALHARNESS_WORKSPACE: workspace,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const exitCode = await new Promise((resolveExit, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolveExit(signal === null ? code : 99));
  });
  if (exitCode !== 0) throw new Error(`headless exited ${exitCode}: ${stderr}`);
  const outputEvents = parseRunJsonl(stdout);
  const diskEvents = parseRunJsonl(await readFile(transcript, "utf8"));
  if (JSON.stringify(outputEvents) !== JSON.stringify(diskEvents)) {
    throw new Error("stdout JSONL differs from transcript JSONL");
  }
  if (outputEvents.at(-1)?.type !== "run_finished" || outputEvents.at(-1)?.outcome !== "succeeded") {
    throw new Error(`unexpected final event: ${JSON.stringify(outputEvents.at(-1))}`);
  }
  if (!outputEvents.some((event) => event.type === "message" && event.role === "assistant" && event.text.includes("headless ok"))) {
    throw new Error("assistant message was not persisted");
  }
  const manifest = JSON.parse(await readFile(join(artifacts, `${outputEvents[0].runId}.manifest.json`), "utf8"));
  if (manifest.outcome !== "succeeded" || manifest.exitCode !== 0) {
    throw new Error(`unexpected artifact manifest: ${JSON.stringify(manifest)}`);
  }
  if (
    !manifest.performance ||
    typeof manifest.performance.startupMs !== "number" ||
    typeof manifest.performance.turnMs !== "number" ||
    typeof manifest.performance.totalMs !== "number" ||
    typeof manifest.performance.memory?.runner?.peak?.rssMiB !== "number" ||
    manifest.performance.memory.runner.peakKind !== "sampled" ||
    manifest.performance.memory.runner.sampleIntervalMs !== 250
  ) {
    throw new Error(`headless performance metrics missing: ${JSON.stringify(manifest)}`);
  }
  const { startupMs, turnMs, totalMs, memory, startupStages } = manifest.performance;
  const runnerMemory = memory.runner;
  if (
    ![startupMs, turnMs, totalMs].every((value) => Number.isFinite(value) && value >= 0) ||
    totalMs < startupMs ||
    totalMs < turnMs ||
    runnerMemory.peak.rssMiB < runnerMemory.before.rssMiB ||
    runnerMemory.peak.rssMiB < runnerMemory.after.rssMiB
  ) {
    throw new Error(`invalid headless performance metrics: ${JSON.stringify(manifest.performance)}`);
  }
  // Startup is broken down by stage, and the stages have to add up to the
  // number they claim to explain — a breakdown that does not reconcile with
  // its own total is decoration.
  const stageNames = ["arguments", "input", "config", "transcript", "journalRecovery", "composition"];
  for (const stage of stageNames) {
    if (typeof startupStages?.[stage] !== "number") {
      throw new Error(`startup stage ${stage} is missing: ${JSON.stringify(startupStages)}`);
    }
  }
  const stagesBeforeRunStarted = ["arguments", "input", "config", "transcript"]
    .reduce((sum, stage) => sum + startupStages[stage], 0);
  if (Math.abs(stagesBeforeRunStarted - startupMs) > 1) {
    throw new Error(
      `startup stages do not reconcile with startupMs: ${stagesBeforeRunStarted} vs ${startupMs}`,
    );
  }
  if (manifest.transcript?.eventCount !== outputEvents.length) {
    throw new Error(`manifest event count does not match JSONL: ${JSON.stringify(manifest)}`);
  }
  // Provenance: the manifest has to identify what ran and what it read, and a
  // hash of the transcript that is actually the hash of the file on disk.
  const transcriptSha = createHash("sha256").update(await readFile(transcript)).digest("hex");
  if (manifest.transcript?.sha256 !== transcriptSha) {
    throw new Error(`manifest transcript hash does not match the file it names`);
  }
  const inputSha = createHash("sha256").update(await readFile(prompt)).digest("hex");
  if (manifest.input?.sha256 !== inputSha) {
    throw new Error(`manifest input hash does not match the prompt that was read`);
  }
  if (typeof manifest.localharness?.version !== "string" || typeof manifest.localharness?.buildId !== "string") {
    throw new Error(`manifest carries no product identity: ${JSON.stringify(manifest.localharness)}`);
  }
  // The endpoint is redacted: a manifest is meant to be shareable evidence.
  if (typeof manifest.provider?.endpoint !== "string" || manifest.provider.endpoint.includes("?")) {
    throw new Error(`manifest endpoint is not redacted: ${JSON.stringify(manifest.provider)}`);
  }
  if (
    manifest.provider?.request?.reasoningEffort !== "none" ||
    manifest.provider?.request?.preserveThinking !== true
  ) {
    throw new Error(`manifest omitted reasoning policy: ${JSON.stringify(manifest.provider)}`);
  }
  if (
    manifest.context?.epochPolicy?.triggerRatio !== 0.9 ||
    manifest.context.epochPolicy.minimumReclaimBytes !== 4096 ||
    manifest.context.epochPolicy.minimumGeneration !== 2 ||
    manifest.context.epochsApplied !== 0 ||
    manifest.context.reasoningBytesRemoved !== 0 ||
    manifest.context.reclaimedContextBytes !== 0
  ) {
    throw new Error(`manifest omitted context epoch policy: ${JSON.stringify(manifest.context)}`);
  }
  // Handoffs are opt-in: an unconfigured profile says so, and applied none.
  if (manifest.context.handoffPolicy !== "disabled" || manifest.context.handoffsApplied !== 0) {
    throw new Error(`manifest omitted the handoff policy: ${JSON.stringify(manifest.context)}`);
  }
  if (
    manifest.performance.tokens?.processedPrompt !== 100 ||
    manifest.performance.tokens?.cachedPrompt !== "measurement_unavailable"
  ) {
    throw new Error(`manifest cache accounting is incorrect: ${JSON.stringify(manifest.performance.tokens)}`);
  }
  // What could not be measured says so, rather than defaulting to zero.
  if (manifest.performance.memory.provider !== "measurement_unavailable") {
    throw new Error("provider RSS is not measurable from here and must say so");
  }
  if (manifest.performance.memory.vram !== "measurement_unavailable") {
    throw new Error("VRAM is not measurable from here and must say so");
  }
  const isolation = manifest.isolation;
  // There is no operating-system boundary in the product, so a run that
  // declares anything but host-filtered is declaring a boundary it does not have.
  const hostFiltered =
    isolation?.level === "host-filtered" &&
    isolation?.backend === "none";
  if (
    !hostFiltered ||
    isolation?.sshPolicy !== "blocked" ||
    isolation?.targetBackend !== "windows-native-codex"
  ) {
    throw new Error(`headless isolation declaration is incorrect: ${JSON.stringify(manifest)}`);
  }

  provider.rescript([callTool("run_command", { command: "echo must-not-run" }), say("denied")]);
  const deniedTranscript = join(root, "denied.jsonl");
  let deniedOutput = "";
  let deniedError = "";
  const deniedChild = spawn(
    process.execPath,
    [CLI, "run", "--profile", "alpha", "--input", prompt, "--format", "jsonl", "--transcript", deniedTranscript],
    {
      cwd: workspace,
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        LOCALHARNESS_CONFIG: config,
        LOCALHARNESS_WORKSPACE: workspace,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  deniedChild.stdout.setEncoding("utf8");
  deniedChild.stderr.setEncoding("utf8");
  deniedChild.stdout.on("data", (chunk) => { deniedOutput += chunk; });
  deniedChild.stderr.on("data", (chunk) => { deniedError += chunk; });
  const deniedExit = await new Promise((resolveExit, reject) => {
    deniedChild.once("error", reject);
    deniedChild.once("exit", (code, signal) => resolveExit(signal === null ? code : 99));
  });
  if (deniedExit !== 10) throw new Error(`denial exited ${deniedExit}: ${deniedError}`);
  const deniedEvents = parseRunJsonl(deniedOutput);
  if (deniedEvents.at(-1)?.outcome !== "denied" || deniedEvents.some((event) => event.type === "tool_started")) {
    throw new Error(`denial lifecycle was not fail-closed: ${JSON.stringify(deniedEvents)}`);
  }

  provider.rescript([neverEnds()]);
  const timeoutTranscript = join(root, "timeout.jsonl");
  let timeoutOutput = "";
  const timeoutChild = spawn(
    process.execPath,
    [CLI, "run", "--profile", "alpha", "--input", prompt, "--format", "jsonl", "--timeout-ms", "50", "--transcript", timeoutTranscript],
    {
      cwd: workspace,
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        LOCALHARNESS_CONFIG: config,
        LOCALHARNESS_WORKSPACE: workspace,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  timeoutChild.stdout.setEncoding("utf8");
  timeoutChild.stdout.on("data", (chunk) => { timeoutOutput += chunk; });
  const timeoutExit = await new Promise((resolveExit, reject) => {
    timeoutChild.once("error", reject);
    timeoutChild.once("exit", (code, signal) => resolveExit(signal === null ? code : 99));
  });
  const timeoutEvents = parseRunJsonl(timeoutOutput);
  if (timeoutExit !== 12 || timeoutEvents.at(-1)?.outcome !== "timed_out") {
    throw new Error(`timeout lifecycle was not bounded: exit=${timeoutExit} events=${JSON.stringify(timeoutEvents)}`);
  }
  process.stdout.write(`headless smoke: PASS (${outputEvents.length} success, ${deniedEvents.length} denial, ${timeoutEvents.length} timeout events)\n`);
} finally {
  await provider.close().catch(() => {});
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
}
