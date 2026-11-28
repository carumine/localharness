/**
 * A worker: a second, bounded agent loop on another profile.
 *
 * Both `delegate_task` and the profile-based `consult_expert` run one. The
 * worker gets a fresh context (the parent's window does not pay for its
 * reading), the tools of its own profile filtered to what the caller allows
 * (read-only by default), its own policy, a generation budget and a timeout.
 * Its report is text: the parent's tools and tests, not this module, decide
 * whether what the worker says holds.
 *
 * The provider follows the worker profile's `model.provider`: an
 * OpenAI-compatible endpoint through `provider-llamacpp`, or Claude through
 * `provider-anthropic`.
 */

import { homedir } from "node:os";
import {
  TurnOrchestrator,
  Transcript,
  policyFromConfig,
  sensitiveFileInRequest,
  type GenerateFn,
  type LocalHarnessConfig,
  type PolicyFn,
  type ToolsConfig,
} from "@localharness/core";
import type { PolicyDecision, TranscriptEvent } from "@localharness/protocol";
import { createAnthropicGenerate, type AnthropicEffort } from "@localharness/provider-anthropic";
import { LlamaCppClient } from "@localharness/provider-llamacpp";
import {
  composeCodingSystemMessage,
  endpointLocation,
  loadWorkspacePolicy,
  modelApiKey,
  resolveShell,
  withWorkspacePolicy,
} from "@localharness/tools-node";
import { createGenerateFn } from "./generate.js";
import { profileOrchestratorOptions } from "./orchestration.js";
import { contextWindow, probeRuntime } from "./probe.js";
import { composeHostTools } from "./tools.js";

export interface WorkerProfile {
  name: string;
  config: LocalHarnessConfig;
}

export type WorkerMode = "read" | "write";

export interface WorkerRun {
  workspaceRoot: string;
  profile: WorkerProfile;
  /** The task text the worker receives as its one user message. */
  task: string;
  /** Host framing placed before the task, in the system prompt. */
  preamble: string;
  mode: WorkerMode;
  maxGenerations: number;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Injected in tests: no endpoint is contacted. */
  generate?: GenerateFn;
  /**
   * The delegating profile's tool policies. The worker never gets more than
   * its parent: each call is ruled by the stricter of the two.
   */
  parentTools?: ToolsConfig;
}

/** denied > needs_confirmation > allowed. */
function strictness(decision: PolicyDecision): number {
  return decision.ruling === "denied" ? 2 : decision.ruling === "needs_confirmation" ? 1 : 0;
}

/** The stricter of two policies, call by call. */
export function stricterPolicy(own: PolicyFn, parent: PolicyFn | undefined): PolicyFn {
  if (!parent) return own;
  return async (request, spec) => {
    const [a, b] = await Promise.all([own(request, spec), parent(request, spec)]);
    return strictness(b) > strictness(a) ? { ...b, reason: `${b.reason} (delegating profile)` } : a;
  };
}

/**
 * Environment, key and credential files: never read by a worker or a
 * consultant, whatever its profile's `tools.sensitiveFiles`.
 * The list is core's, shared with the main agent's policy.
 */
export function denySensitivePaths(policy: PolicyFn): PolicyFn {
  return (request, spec) => {
    const hit = sensitiveFileInRequest(request, spec?.category);
    return hit ? { ruling: "denied", reason: `${hit} looks like an environment, key or credential file` } : policy(request, spec);
  };
}

/**
 * The tool settings a worker's tools are built with, whatever its profile says:
 * - its search skips credential files, like its policy refuses them;
 * - no SSH, SCP or SFTP, even when both the worker's profile and the delegating
 *   one say `sshPolicy: allow`, and whatever `/ssh allow` opened in the parent
 *   chat. A worker runs unattended, so a remote shell stays with the human.
 */
export function workerToolsConfig(tools: ToolsConfig): ToolsConfig {
  return { ...tools, sensitiveFiles: "deny", sshPolicy: "blocked" };
}

export interface WorkerReport {
  profile: string;
  model?: string;
  location: "local" | "remote";
  finalText?: string;
  stopReason: string;
  detail: string;
  generations: number;
  toolCalls: number;
  promptTokens: number;
  completionTokens: number;
  elapsedMs: number;
  /** Why the host ended it early, when it did. */
  ended?: "generation_budget" | "timeout" | "cancelled";
}

/** Tools a worker must never have: no recursion, nothing that leaves the machine, no memory of the parent. */
const NEVER_FOR_WORKERS = new Set(["delegate_task", "consult_expert"]);

/** The generation function for a profile, following `model.provider`. */
export function workerGenerate(config: LocalHarnessConfig): {
  generate: GenerateFn;
  contextSize: () => Promise<number | undefined>;
} {
  if (config.model.provider === "anthropic") {
    const effort = anthropicEffort(config.model.reasoningEffort);
    const generate = createAnthropicGenerate({
      ...(config.model.model ? { model: config.model.model } : {}),
      ...(config.model.apiBase && !/127\.0\.0\.1|localhost/u.test(config.model.apiBase)
        ? { baseUrl: config.model.apiBase }
        : {}),
      ...(modelApiKey(config.model) ? { apiKey: modelApiKey(config.model) } : {}),
      ...(config.model.maxOutputTokens ? { maxTokens: config.model.maxOutputTokens } : {}),
      ...(effort ? { effort } : {}),
    });
    return { generate, contextSize: async () => config.model.contextSize ?? 200_000 };
  }
  const client = new LlamaCppClient({
    apiBase: config.model.apiBase,
    ...(modelApiKey(config.model) ? { apiKey: modelApiKey(config.model) } : {}),
    ...(config.model.model ? { model: config.model.model } : {}),
  });
  let known: number | undefined;
  return {
    generate: createGenerateFn(client, config, { getContextSize: () => known }),
    contextSize: async () => {
      try {
        known = contextWindow(config.model.contextSize, (await probeRuntime(client, 5_000)).contextSize);
      } catch {
        known = contextWindow(config.model.contextSize);
      }
      return known;
    },
  };
}

function anthropicEffort(effort: LocalHarnessConfig["model"]["reasoningEffort"]): AnthropicEffort | undefined {
  switch (effort) {
    case "low":
    case "medium":
    case "high":
    case "xhigh":
      return effort;
    default:
      return undefined;
  }
}

export async function runWorker(run: WorkerRun): Promise<WorkerReport> {
  const { workspaceRoot, profile } = run;
  const config = profile.config;
  const started = Date.now();
  const controller = new AbortController();
  let ended: WorkerReport["ended"] | undefined;
  const timer = setTimeout(() => {
    ended = "timeout";
    controller.abort();
  }, run.timeoutMs);
  const onParentAbort = (): void => {
    ended = "cancelled";
    controller.abort();
  };
  if (run.signal?.aborted) onParentAbort();
  else run.signal?.addEventListener("abort", onParentAbort, { once: true });

  let generations = 0;
  let toolCalls = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  const transcript = new Transcript((event: TranscriptEvent) => {
    if (event.type === "generation_metrics") {
      promptTokens += event.metrics.promptTokens ?? 0;
      completionTokens += event.metrics.completionTokens ?? 0;
    }
    if (event.type === "tool_call_finished") toolCalls += 1;
  });

  const provided = run.generate ? { generate: run.generate, contextSize: async () => config.model.contextSize } : workerGenerate(config);
  const contextSize = await provided.contextSize();
  const generate: GenerateFn = async (messages, tools, signal) => {
    generations += 1;
    if (generations > run.maxGenerations) {
      ended = "generation_budget";
      controller.abort();
      throw new Error(`worker generation budget exhausted (${run.maxGenerations})`);
    }
    return provided.generate(messages, tools, signal);
  };

  const all = composeHostTools({ workspaceRoot, config: { ...config, tools: workerToolsConfig(config.tools) } });
  const tools = all.filter((tool) => {
    const spec = tool.spec;
    if (NEVER_FOR_WORKERS.has(spec.name)) return false;
    // The browser is the parent's session: a worker never drives it.
    if (
      spec.category === "network" ||
      spec.category === "memory" ||
      spec.category === "mcp" ||
      spec.category === "browser"
    ) {
      return false;
    }
    return run.mode === "write" ? true : spec.readonly;
  });

  const workspacePolicy = await loadWorkspacePolicy(workspaceRoot);
  // A remote worker does not need the absolute path, which often names the
  // client and the project.
  const remote = config.model.provider === "anthropic" || endpointLocation(config.model.apiBase) === "remote";
  const systemMessage = composeCodingSystemMessage(
    `${run.preamble}\n\n${config.systemMessage}`,
    { workspaceRoot: remote ? "." : workspaceRoot, terminalShell: resolveShell(config.tools.shell).label },
  );
  const orchestrator = new TurnOrchestrator({
    generate,
    tools,
    transcript,
    systemMessage,
    ...profileOrchestratorOptions(config, () => contextSize),
    policy: denySensitivePaths(
      withWorkspacePolicy(
        stricterPolicy(
          policyFromConfig(config.tools, remote ? {} : { workspaceRoot, homeDir: homedir() }),
          run.parentTools ? policyFromConfig(run.parentTools, remote ? {} : { workspaceRoot, homeDir: homedir() }) : undefined,
        ),
        workspacePolicy,
      ),
    ),
    // A worker has no human beside it: whatever would need a confirmation is refused.
    confirm: async () => false,
  });

  try {
    const result = await orchestrator.runTurn(run.task, undefined, controller.signal);
    return {
      profile: profile.name,
      ...(config.model.model ? { model: config.model.model } : {}),
      location: config.model.provider === "anthropic" ? "remote" : endpointLocation(config.model.apiBase),
      ...(result.finalText ? { finalText: result.finalText } : {}),
      stopReason: result.stopReason,
      detail: result.detail,
      generations,
      toolCalls,
      promptTokens,
      completionTokens,
      elapsedMs: Date.now() - started,
      ...(ended ? { ended } : {}),
    };
  } catch (error) {
    return {
      profile: profile.name,
      ...(config.model.model ? { model: config.model.model } : {}),
      location: config.model.provider === "anthropic" ? "remote" : endpointLocation(config.model.apiBase),
      stopReason: ended ?? "error",
      detail: String(error instanceof Error ? error.message : error),
      generations,
      toolCalls,
      promptTokens,
      completionTokens,
      elapsedMs: Date.now() - started,
      ...(ended ? { ended } : {}),
    };
  } finally {
    clearTimeout(timer);
    run.signal?.removeEventListener("abort", onParentAbort);
  }
}

/** The report line every worker-backed tool puts first. */
export function describeWorker(report: WorkerReport, kind: "REPORT" | "ADVICE"): string {
  const seconds = (report.elapsedMs / 1000).toFixed(0);
  const how = `${report.generations} generations, ${report.toolCalls} tool calls, ${seconds}s, stop: ${report.stopReason}` +
    (report.ended ? ` (host ended it: ${report.ended})` : "");
  return `${kind} from worker "${report.profile}"${report.model ? ` (${report.model}` : " ("}${report.model ? ", " : ""}${report.location}; ${how}).`;
}
