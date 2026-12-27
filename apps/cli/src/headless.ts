import { homedir } from "node:os";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { stdin, stderr } from "node:process";
import {
  ConfigError,
  policyFromConfig,
  Transcript,
  TurnOrchestrator,
  type TurnResult,
} from "@localharness/core";
import {
  artifactBuildId,
  composeHostTools,
  contextWindow,
  composeUserTurn,
  createGenerateFn,
  imageSupport,
  profileOrchestratorOptions,
  retiredKeysNotice,
  createRunProjectionState,
  probeRuntime,
  projectTranscriptEvent,
  type ComposedTurn,
  type MentionNote,
} from "@localharness/host";
import {
  RunEventBuffer,
  runFinished,
  type RunEventPayload,
  type RunEventType,
  type RunFinishedDecision,
  type RunMention,
  type RunMentionSummary,
} from "@localharness/protocol";
import { LlamaCppClient } from "@localharness/provider-llamacpp";
import {
  BackgroundProcessManager,
  artifactsPromptBlock,
  composeCodingSystemPrompt,
  createChatStorage,
  resolveRecording,
  currentProcessIsolation,
  endpointLocation,
  loadGlobalConfigCatalog,
  loadProjectInstructions,
  loadWorkspacePolicy,
  modelApiKey,
  recoverJournals,
  resolveRealWithinWorkspace,
  resolveShell,
  transcriptsDirectory,
  withWorkspacePolicy,
  workspaceWarningRecheck,
} from "@localharness/tools-node";
import { retiredOptionsNotice, type CliOptions } from "./options.js";
import { unlockStorage } from "./storage.js";
import { cliVersion } from "./version.js";

interface RunOptions extends CliOptions {
  command: "run";
  input: string;
  format: "jsonl";
}

interface MemorySnapshot {
  rssMiB: number;
  heapUsedMiB: number;
  externalMiB: number;
  arrayBuffersMiB: number;
}

function monotonicMs(): number {
  return Number(process.hrtime.bigint()) / 1_000_000;
}

function memorySnapshot(): MemorySnapshot {
  const memory = process.memoryUsage();
  const mib = 1024 * 1024;
  return {
    rssMiB: memory.rss / mib,
    heapUsedMiB: memory.heapUsed / mib,
    externalMiB: memory.external / mib,
    arrayBuffersMiB: memory.arrayBuffers / mib,
  };
}

/**
 * What a metric says when it could not be measured here.
 *
 * A missing field reads as "nobody looked"; a zero reads as "measured, and it
 * was zero". Neither is true of a figure this machine cannot obtain, and a
 * benchmark that averages an invented zero into its results is worse than one
 * that has a gap.
 */
const UNAVAILABLE = "measurement_unavailable" as const;

type Measured<T> = T | typeof UNAVAILABLE;

/**
 * Stage-by-stage startup timing.
 *
 * Each `mark` closes the stage that was running and opens the next, so the
 * durations sum to the elapsed time by construction rather than by an
 * arithmetic that can drift out of agreement with itself.
 */
class StageClock {
  private readonly durations = new Map<string, number>();
  private last: number;

  constructor(start: number) {
    this.last = start;
  }

  mark(stage: string): void {
    const now = monotonicMs();
    this.durations.set(stage, now - this.last);
    this.last = now;
  }

  snapshot(): Record<string, number> {
    return Object.fromEntries(this.durations);
  }
}

/** A throughput figure, or nothing when there is no duration to divide by. */
function rate(count: number, milliseconds: number): Measured<number> {
  if (count <= 0 || milliseconds <= 0) return UNAVAILABLE;
  return Number(((count * 1000) / milliseconds).toFixed(2));
}

async function fileSha256(path: string): Promise<Measured<string>> {
  try {
    return createHash("sha256").update(await readFile(path)).digest("hex");
  } catch {
    return UNAVAILABLE;
  }
}

/**
 * The endpoint with anything secret-shaped removed.
 *
 * A manifest is meant to be handed to someone else, and an OpenAI-compatible
 * base URL is allowed to carry a key in its query string. Host and port are
 * what a reader needs to tell two runs apart; the rest is not theirs.
 */
function redactEndpoint(apiBase: string): string {
  try {
    const url = new URL(apiBase);
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch {
    return "unparseable";
  }
}

/** True when running from the packaged single executable rather than Node. */
function isStandalone(): boolean {
  // The SEA entry point is the executable itself; a normal run has a script.
  return process.argv[1] === undefined || process.argv[1] === process.execPath;
}

/**
 * What the endpoint says it is running.
 *
 * llama-server answers /props with its build; other OpenAI-compatible servers
 * do not, and a remote catalog may answer nothing at all. Absence is reported
 * as such — inventing "llama.cpp" for whatever is at the other end would put
 * a claim in the provenance record that nobody checked.
 */
async function llamaRuntimeIdentity(client: LlamaCppClient): Promise<Measured<string>> {
  try {
    const probe = await client.probeServer();
    return probe.buildInfo !== undefined && probe.buildInfo.length > 0
      ? probe.buildInfo
      : UNAVAILABLE;
  } catch {
    return UNAVAILABLE;
  }
}

function peakMemory(a: MemorySnapshot, b: MemorySnapshot): MemorySnapshot {
  return {
    rssMiB: Math.max(a.rssMiB, b.rssMiB),
    heapUsedMiB: Math.max(a.heapUsedMiB, b.heapUsedMiB),
    externalMiB: Math.max(a.externalMiB, b.externalMiB),
    arrayBuffersMiB: Math.max(a.arrayBuffersMiB, b.arrayBuffersMiB),
  };
}

/** How long a cancelled turn may take to unwind before the run closes anyway. */
const CANCELLATION_GRACE_MS = 5_000;

const CANCELLATION_GRACE = Symbol("cancellation grace expired");

/**
 * Resolves only after cancellation was requested and the grace period passed.
 * Raced against the turn, it converts "the turn ignored the abort" from a hang
 * into a recorded, cancelled run.
 */
function cancellationGrace(
  signal: AbortSignal,
  graceMs: number,
): Promise<typeof CANCELLATION_GRACE> {
  return new Promise((resolveGrace) => {
    const arm = (): void => {
      const timer = setTimeout(() => resolveGrace(CANCELLATION_GRACE), graceMs);
      timer.unref();
    };
    if (signal.aborted) arm();
    else signal.addEventListener("abort", arm, { once: true });
  });
}

function appendRunEvent<T extends RunEventType>(
  stream: RunEventBuffer,
  type: T,
  payload: RunEventPayload<T>,
): void {
  stream.append(type, payload);
}

/**
 * The prompt, from a file or from stdin, without the byte-order mark.
 *
 * `Out-File -Encoding utf8` on Windows PowerShell 5.1 writes a BOM, and so do
 * several editors. Left in, it becomes the first character the model reads and
 * the first character of the hash recorded in the manifest — so two runs of
 * the same prompt would hash differently depending on which editor wrote it.
 * Nobody should have to know about encodings to ask a question.
 */
async function readPrompt(input: string): Promise<{ text: string; source: "file" | "stdin" }> {
  if (input === "-") {
    let text = "";
    for await (const chunk of stdin) text += chunk;
    return { text: text.replace(/^﻿/u, ""), source: "stdin" };
  }
  const text = await readFile(resolve(input), "utf8");
  return { text: text.replace(/^﻿/u, ""), source: "file" };
}

/**
 * Add file sizes to the shared mention notes without changing what was sent.
 * The size is metadata only: a failed stat must not turn a completed mention
 * expansion into a failed run, and workspace confinement stays in force for
 * paths that could not be attached in the first place.
 */
async function mentionRecord(
  note: MentionNote,
  workspaceRoot: string,
): Promise<RunMention> {
  let bytes: number | undefined;
  if (note.kind === "file" || note.kind === "image") {
    try {
      const absolute = await resolveRealWithinWorkspace(workspaceRoot, note.label);
      const info = await stat(absolute);
      if (info.isFile()) bytes = info.size;
    } catch {
      // Missing paths, workspace escapes and races are already described by
      // the mention outcome; an unavailable size is not a new error.
    }
  }
  return {
    kind: note.kind,
    label: note.label,
    ...(note.reason ? { reason: note.reason } : {}),
    ...(bytes !== undefined ? { bytes } : {}),
  };
}

async function mentionSummary(
  composed: ComposedTurn,
  workspaceRoot: string,
): Promise<RunMentionSummary> {
  return {
    attached: await Promise.all(
      composed.attached.map((note) => mentionRecord(note, workspaceRoot)),
    ),
    skipped: await Promise.all(
      composed.skipped.map((note) => mentionRecord(note, workspaceRoot)),
    ),
  };
}

function formatMentionNote(note: RunMention, attached: boolean): string {
  const clean = (value: string): string => value.replace(/[\r\n\t]+/g, " ");
  const what = note.kind === "mcp"
    ? `MCP ${clean(note.label)}`
    : note.kind === "image"
      ? `image ${clean(note.label)}`
      : clean(note.label);
  const size = note.bytes !== undefined ? ` · ${note.bytes} bytes` : "";
  const reason = !attached && note.reason ? ` · ${clean(note.reason)}` : "";
  return attached
    ? `  + Context  ${what}${size}\n`
    : `  ! Skipped  ${what}${size}${reason}\n`;
}

function reportMentions(mentions: RunMentionSummary): void {
  for (const note of mentions.attached) stderr.write(formatMentionNote(note, true));
  for (const note of mentions.skipped) stderr.write(formatMentionNote(note, false));
}

function resultOutcome(
  result: TurnResult,
  timedOut: boolean,
  denied: boolean,
  mutationFailed: boolean,
  toolFailedWithChanges: boolean,
): RunFinishedDecision {
  if (timedOut) return runFinished("timed_out", "timeout");
  if (denied) return runFinished("denied", "policy_denied");
  if (mutationFailed) return runFinished("failed", "mutation_verification_failed");
  // A tool that OBSERVED changes and then failed: the run fails anyway, but
  // for the right reason. `mutation_verification_failed` carries exit 15,
  // which tells the reader "unverified mutation or failed rollback" — that
  // is, suspect the integrity of the workspace. A red test that wrote a
  // temporary file is exit 14: a tool failed.
  if (toolFailedWithChanges) return runFinished("failed", "tool_failed");
  switch (result.stopReason) {
    case "completed": return runFinished("succeeded", "completed");
    case "cancelled": return runFinished("cancelled", "cancelled");
    default: return runFinished("failed", result.stopReason);
  }
}

/** Execute one non-interactive run. stdout remains a strict JSONL stream. */
export async function runHeadless(options: RunOptions): Promise<number> {
  const startedAtMs = monotonicMs();
  // Startup is measured in named stages rather than as one number. "It takes
  // 900 ms to start" is not something anyone can act on; "600 ms of it is
  // loading the catalog" is.
  const stages = new StageClock(startedAtMs);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(options.profile ? { LOCALHARNESS_PROFILE: options.profile } : {}),
    ...(options.record === undefined ? {} : { LOCALHARNESS_RECORDING: options.record ? "on" : "off" }),
  };
  const workspaceRoot = env.LOCALHARNESS_WORKSPACE ?? process.cwd();
  stages.mark("arguments");
  const prompt = await readPrompt(options.input);
  if (prompt.text.trim() === "") throw new ConfigError("input prompt is empty");
  const inputSha256 = createHash("sha256").update(prompt.text, "utf8").digest("hex");
  stages.mark("input");

  const catalog = await loadGlobalConfigCatalog(env);
  const loaded = catalog.active;
  const config = loaded.config;
  stages.mark("config");
  const retiredNotice = [retiredKeysNotice(config), retiredOptionsNotice(options.retiredOptions)]
    .filter((item): item is string => item !== undefined)
    .join(" ") || undefined;
  if (retiredNotice) process.stderr.write(`${retiredNotice}\n`);
  const apiBase = env.LOCALHARNESS_API_BASE ?? config.model.apiBase;
  const client = new LlamaCppClient({
    apiBase,
    apiKey: modelApiKey(config.model, env),
    model: config.model.model,
  });
  const runId = randomUUID();
  const transcriptPath = options.transcript
    ? resolve(options.transcript)
    : join(transcriptsDirectory(), `${runId}.jsonl`);
  // A run cannot ask for a passphrase: with encryption required the key comes
  // from storage.keyEnv, or the store stays locked and writes nothing.
  const storageKeys = await unlockStorage(config, { stderr, env });
  const storage = createChatStorage({
    ...(config.storage ? { encryption: config.storage.encryption } : {}),
    ...(storageKeys ? { keys: storageKeys } : {}),
  });
  // An explicit --transcript is the caller asking for that file: it is opened
  // at once (and refused if it exists), whatever the recording rule says. The
  // default file waits for the workspace policy, which may forbid recording;
  // the events emitted meanwhile are replayed into it from the buffer.
  let sink = options.transcript
    ? await storage.openRunSink(runId, transcriptPath)
    : undefined;
  const memoryBefore = memorySnapshot();
  let memoryPeak = memoryBefore;
  let samplingStopped = false;
  const memorySampler = setInterval(() => {
    memoryPeak = peakMemory(memoryPeak, memorySnapshot());
  }, 250);
  memorySampler.unref();
  const stopMemorySampler = (): MemorySnapshot => {
    if (!samplingStopped) {
      clearInterval(memorySampler);
      samplingStopped = true;
    }
    memoryPeak = peakMemory(memoryPeak, memorySnapshot());
    return memoryPeak;
  };
  const stream = new RunEventBuffer(runId, () => new Date().toISOString(), (event) => sink?.append(event));
  appendRunEvent(stream, "run_started", {
    profile: loaded.name,
    provider: {
      id: "llama.cpp",
      location: endpointLocation(apiBase),
      ...(config.model.model ? { model: config.model.model } : {}),
    },
    inputSource: prompt.source,
    approvalMode: "deny",
  });
  const runStartedAtMs = monotonicMs();
  stages.mark("transcript");

  await recoverJournals(workspaceRoot);
  stages.mark("journalRecovery");
  const instructions = await loadProjectInstructions(workspaceRoot);
  const workspacePolicy = await loadWorkspacePolicy(workspaceRoot);
  // A run cannot ask, so `ask` records nothing unless --transcript named a file.
  const recorded =
    options.transcript !== undefined ||
    resolveRecording({
      ...(config.storage ? { storage: config.storage } : {}),
      env,
      ...(workspacePolicy ? { workspacePolicy } : {}),
    }).mode === "on";
  if (sink === undefined && recorded) {
    const opened = await storage.openRunSink(runId, transcriptPath);
    for (const event of stream.all()) opened?.append(event);
    sink = opened;
  }
  const projection = createRunProjectionState({ failClosedApprovals: true });
  // Token accounting for the manifest, taken from the events the run itself
  // emitted rather than recomputed: the manifest must not be able to disagree
  // with the transcript it summarizes.
  const tokens = {
    prompt: 0,
    completion: 0,
    total: 0,
    cachedPrompt: 0,
    processedPrompt: 0,
  };
  let measuredGenerations = 0;
  let cachedPromptGenerations = 0;
  let processedPromptGenerations = 0;
  // Fresh-context handoffs (agent.contextHandoff): counted so a campaign can
  // tell a run that continued past a full window from one that never filled it.
  let contextHandoffs = 0;
  let firstTokenMs: number | undefined;
  const transcript = new Transcript((event) => {
    if (event.type === "generation_metrics") {
      measuredGenerations += 1;
      tokens.prompt += event.metrics.promptTokens ?? 0;
      tokens.completion += event.metrics.completionTokens ?? 0;
      tokens.total += event.metrics.totalTokens ?? 0;
      if (event.metrics.cachedPromptTokens !== undefined) {
        tokens.cachedPrompt += event.metrics.cachedPromptTokens;
        cachedPromptGenerations += 1;
      }
      if (event.metrics.processedPromptTokens !== undefined) {
        tokens.processedPrompt += event.metrics.processedPromptTokens;
        processedPromptGenerations += 1;
      }
      if (firstTokenMs === undefined && event.metrics.firstTokenMs !== undefined) {
        firstTokenMs = event.metrics.firstTokenMs;
      }
    }
    if (event.type === "context_handoff") {
      contextHandoffs += 1;
    }
    projectTranscriptEvent(event, stream, projection);
  });
  const systemPrompt = composeCodingSystemPrompt(
    config.systemMessage,
    { workspaceRoot, terminalShell: resolveShell(config.tools.shell).label },
    instructions,
    undefined,
    artifactsPromptBlock(config.artifacts),
  );
  // n_ctx and vision support, when the endpoint reports them, or the profile
  // declares them. Without either the context-pressure stop and a profile's
  // context handoff have no evidence to act on, and a long headless run meets
  // the server's own truncation instead. A probe that fails leaves the declared
  // values, or none: the run proceeds as before, blind to them.
  let contextSize = contextWindow(config.model.contextSize);
  let supportsImages = imageSupport(config.model.supportsImages);
  try {
    const probe = await probeRuntime(client, 5_000);
    supportsImages = imageSupport(config.model.supportsImages, probe.supportsImages);
    contextSize = contextWindow(config.model.contextSize, probe.contextSize);
  } catch {
    // The declared window and vision capability, if any, stand.
  }
  const generate = createGenerateFn(client, config, { getContextSize: () => contextSize });
  // A profile with tools.backgroundProcesses gets the same four tools here as
  // in the chat surfaces. Without a manager they were silently left out of
  // the catalogue. The processes are the run's: closeAll() below ends them with it.
  const processManager = config.tools.backgroundProcesses
    ? new BackgroundProcessManager()
    : undefined;
  const orchestrator = new TurnOrchestrator({
    generate,
    tools: composeHostTools({
      workspaceRoot,
      config,
      supportsImages: () => supportsImages,
      getContextSize: () => contextSize,
      autoCommitVerifiedMutations: true,
      ...(processManager ? { processManager } : {}),
    }),
    transcript,
    systemMessage: systemPrompt.message,
    systemPromptSourceBytes: systemPrompt.sourceBytes,
    ...profileOrchestratorOptions(config, () => contextSize),
    policy: withWorkspacePolicy(policyFromConfig(config.tools, { workspaceRoot, homeDir: homedir() }), workspacePolicy),
    // Headless mode is non-interactive and fail-closed: configured `ask`
    // decisions are denied rather than silently approved or prompted.
    confirm: async () => false,
    recheckWarnings: workspaceWarningRecheck(workspaceRoot),
    acknowledgeWarning: async () => undefined,
  });
  stages.mark("composition");
  const controller = new AbortController();
  let timedOut = false;
  let signalled: NodeJS.Signals | undefined;
  const timer = options.timeoutMs === undefined ? undefined : setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, options.timeoutMs);
  // Ctrl+C asks the turn to stop; it does not end the process here. The run
  // still owes its transcript a run_finished, and a second signal is left to
  // the default handler so a wedged run stays killable.
  const onSignal = (signal: NodeJS.Signals): void => {
    if (signalled !== undefined) {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
      process.kill(process.pid, signal);
      return;
    }
    signalled = signal;
    stderr.write(`${signal} received: cancelling the turn\n`);
    controller.abort();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  let exitCode = 17;
  try {
    const turnStartedAtMs = monotonicMs();
    // run has no MCP runtime at this point. Omitting the reader deliberately
    // leaves @mcp tokens as prose, exactly as composeUserTurn does for a host
    // without MCP servers; file and image mentions still use the session path.
    const composed = await composeUserTurn(prompt.text, workspaceRoot, { supportsImages });
    const mentions = await mentionSummary(composed, workspaceRoot);
    reportMentions(mentions);
    if (mentions.attached.length > 0 || mentions.skipped.length > 0) {
      projection.nextUserMessageMentions = mentions;
    }
    // Bounded: once cancellation is requested the run gets a fixed grace
    // period to unwind. Waiting forever for a turn that will not stop is how a
    // cancelled run ends up with no record of having been cancelled.
    const result = await Promise.race([
      orchestrator.runTurn(
        composed.text,
        composed.images.length > 0 ? composed.images : undefined,
        controller.signal,
      ),
      cancellationGrace(controller.signal, CANCELLATION_GRACE_MS),
    ]);
    const turnFinishedAtMs = monotonicMs();
    const final =
      result === CANCELLATION_GRACE
        ? runFinished(
            timedOut ? "timed_out" : "cancelled",
            timedOut ? "timeout" : "cancellation_grace_expired",
          )
        : resultOutcome(result, timedOut, projection.policyDenied, projection.mutationVerificationFailed, projection.toolFailedWithChanges);
    appendRunEvent(stream, "run_finished", final);
    const runFinishedAtMs = monotonicMs();
    if (options.artifacts !== undefined) {
      const memoryAfter = memorySnapshot();
      const peak = stopMemorySampler();
      const artifactDirectory = resolve(options.artifacts);
      await mkdir(artifactDirectory, { recursive: true });
      // The transcript is hashed after the flush, so the manifest describes
      // the file that exists rather than the one that was being written.
      await sink?.flush();
      const turnMs = turnFinishedAtMs - turnStartedAtMs;
      const manifest = {
        schemaVersion: 2,
        runId,
        // Identity: what claimed to run, and which bytes actually did.
        localharness: {
          version: await cliVersion(resolve(__dirname, "..", "..", "..", "package.json")),
          buildId: await artifactBuildId(),
          standalone: isStandalone(),
        },
        profile: loaded.name,
        provider: {
          id: "llama.cpp",
          location: endpointLocation(apiBase),
          // Redacted: an endpoint can carry a token in its query string, and a
          // manifest is meant to be shareable evidence.
          endpoint: redactEndpoint(apiBase),
          model: config.model.model ?? UNAVAILABLE,
          request: {
            reasoningEffort: config.model.reasoningEffort ?? UNAVAILABLE,
            preserveThinking: config.model.preserveThinking ?? UNAVAILABLE,
          },
          runtime: await llamaRuntimeIdentity(client),
        },
        input: { source: prompt.source, sha256: inputSha256, chars: prompt.text.length },
        context: {
          handoffPolicy: config.agent.contextHandoff ?? "disabled",
          handoffsApplied: contextHandoffs,
          contextSize: contextSize ?? UNAVAILABLE,
        },
        transcript: sink
          ? {
              path: transcriptPath,
              sha256: await fileSha256(transcriptPath),
              eventCount: stream.all().length,
            }
          : {
              // Not recorded: no file, so no path and no hash to claim.
              path: UNAVAILABLE,
              sha256: UNAVAILABLE,
              eventCount: stream.all().length,
            },
        isolation: currentProcessIsolation(),
        outcome: final.outcome,
        reason: final.reason,
        exitCode: final.exitCode,
        performance: {
          startupMs: runStartedAtMs - startedAtMs,
          startupStages: stages.snapshot(),
          firstTokenMs: firstTokenMs ?? UNAVAILABLE,
          turnMs,
          totalMs: runFinishedAtMs - startedAtMs,
          tokens: {
            prompt: tokens.prompt,
            cachedPrompt:
              measuredGenerations > 0 &&
              cachedPromptGenerations === measuredGenerations
                ? tokens.cachedPrompt
                : UNAVAILABLE,
            processedPrompt:
              measuredGenerations > 0 &&
              processedPromptGenerations === measuredGenerations
                ? tokens.processedPrompt
                : UNAVAILABLE,
            completion: tokens.completion,
            total: tokens.total,
            // Rates only where there is a duration to divide by: a run that
            // took no measurable time has no throughput, it has no data.
            tokensPerSecond: rate(tokens.completion, turnMs),
            promptTokensPerSecond: rate(tokens.prompt, turnMs),
          },
          memory: {
            runner: {
              before: memoryBefore,
              peak,
              after: memoryAfter,
              peakKind: "sampled",
              sampleIntervalMs: 250,
            },
            // The provider is a separate process this runner did not start and
            // may not even share a machine with.
            provider: UNAVAILABLE,
            vram: UNAVAILABLE,
          },
        },
      };
      const manifestPath = join(artifactDirectory, `${runId}.manifest.json`);
      await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    }
    exitCode = final.exitCode;
  } catch (error) {
    const failure = timedOut
      ? runFinished("timed_out", "timeout")
      : signalled !== undefined
        ? runFinished("cancelled", "cancelled")
        : runFinished("aborted", "internal_error");
    appendRunEvent(stream, "run_finished", failure);
    exitCode = failure.exitCode;
    stderr.write(`headless run failed: ${String(error)}\n`);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    stopMemorySampler();
    // Nothing a headless run started may outlive it.
    await processManager?.closeAll();
    // Flush before validating: a validation error must not be the reason the
    // tail of the transcript never reached disk.
    await sink?.flush();
    await sink?.close();
    // A stream this runner cannot validate is a defect in this runner, and it
    // must be reported as one — with the documented internal-error code and a
    // message naming the problem. Letting the throw escape produced exit code
    // 1, which is in no map, and swallowed stdout entirely, so a caller got
    // neither the events nor an explanation.
    try {
      stream.validate({ requireFinished: true });
    } catch (error) {
      exitCode = runFinished("aborted", "internal_error").exitCode;
      stderr.write(
        `the run produced a transcript this build cannot validate — this is a bug in LocalHarness, not in the run:\n  ${String(error)}\n  transcript: ${transcriptPath}\n`,
      );
    }
  }
  // Machine output is the same append-only stream written to the artifact.
  process.stdout.write(stream.toJsonl());
  return exitCode;
}
