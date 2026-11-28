/**
 * delegate_task: the model hands a sub-task to another profile.
 *
 * The parent names a profile from `delegate.profiles` and writes the task; the
 * host runs a worker on it (see worker.ts) and returns the worker's report.
 * Why a second loop rather than a bigger window: the worker's reading stays in
 * its own context, the parent gets a page of conclusions; a stronger remote
 * model can take the design question, a cheaper one the mechanical search, a
 * second local model a second reading of the same code.
 *
 * Read-only by default. `delegate.allowWrites: true` lets the parent ask for
 * the editing tools and the terminal; the worker then edits through its own
 * transactional tools and verification, and the parent still has to check.
 * Never nested: a worker cannot delegate or consult.
 */

import { workerAllowedForClient, type DelegateConfig, type GenerateFn, type LocalHarnessConfig, type ToolsConfig } from "@localharness/core";
import type { Observation, RawExecution, ToolAdapter, Verification } from "@localharness/protocol";
import {
  loadGlobalConfigCatalog,
  resolveWithinWorkspace,
  type LoadedConfigCatalog,
} from "@localharness/tools-node";
import { describeWorker, runWorker, type WorkerMode, type WorkerProfile } from "./worker.js";

/** Stamp an observation at the boundary where the host sees it (as tools-node does). */
function observe(source: Observation["source"], message: string): Observation {
  return { timestamp: new Date().toISOString(), message, source };
}

const MAX_TASK_CHARS = 6_000;
const MAX_CONTEXT_CHARS = 12_000;
const MAX_PATHS = 20;
const MAX_REPORT_CHARS = 16_000;

export interface DelegateToolOptions {
  /** Where the profiles come from; default the global configuration file. */
  loadCatalog?: () => Promise<LoadedConfigCatalog>;
  /** Injected in tests: the worker's generation function, no endpoint. */
  generateFor?: (profile: WorkerProfile) => GenerateFn;
  /** The delegating profile's tool policies: the worker gets the stricter of the two. */
  parentTools?: ToolsConfig;
  /**
   * Set when the session is under `privacy.dataClass: client`: the delegating
   * profile's endpoint, the only one a worker may run on.
   */
  clientEndpoint?: Pick<LocalHarnessConfig["model"], "provider" | "apiBase">;
}

const PREAMBLE_READ =
  "You are a worker agent. Another agent working on this repository delegated the task below to you. " +
  "You have read-only tools: read, search and inspect, do not try to change files or run commands. " +
  "Do the task, then finish with a REPORT in at most about 600 words: what you found, exact file paths " +
  "and line numbers, what you verified and how, what remains open. Do not ask questions; if something " +
  "blocks you, report why. Your report is advice for the other agent, which will act on it with its own tools.";

const PREAMBLE_WRITE =
  "You are a worker agent. Another agent working on this repository delegated the task below to you. " +
  "Do the task with your tools, run the relevant checks, then finish with a REPORT in at most about 600 words: " +
  "what you changed (files and lines), what you verified and how, what remains open. Do not ask questions; " +
  "if something blocks you, report why.";

export function delegateTaskTool(
  workspaceRoot: string,
  config: DelegateConfig,
  options: DelegateToolOptions = {},
): ToolAdapter {
  const loadCatalog = options.loadCatalog ?? (() => loadGlobalConfigCatalog());
  let calls = 0;

  const fail = (code: string, message: string): RawExecution => ({
    observations: [observe("system", message)],
    changedPaths: [],
    error: { code, message },
  });

  return {
    spec: {
      name: "delegate_task",
      description:
        "Delegate a self-contained sub-task to another model (a worker) that runs in its own fresh context " +
        "on this repository and returns a report. Use it for a long reading or search you do not want in your " +
        "context, a second opinion from a stronger model, or an independent check. Write the task so the worker " +
        "needs nothing else: goal, where to look, what to report. The report is the worker's opinion: verify " +
        "what matters with your tools. " +
        `Profiles: ${config.profiles.join(", ")}. At most ${config.maxCalls} per session.`,
      parameters: {
        type: "object",
        properties: {
          profile: {
            type: "string",
            enum: config.profiles,
            description: "Which worker profile runs the task.",
          },
          task: {
            type: "string",
            description: "The complete task, with the goal and what to report back.",
          },
          context: {
            type: "string",
            description: "Optional: constraints, error output, what you already know.",
          },
          paths: {
            type: "array",
            items: { type: "string" },
            maxItems: MAX_PATHS,
            description: "Optional: workspace files the worker should start from.",
          },
          ...(config.allowWrites
            ? {
                mode: {
                  type: "string",
                  enum: ["read", "write"],
                  description: "read (default): inspect only. write: the worker may edit files and run commands.",
                },
              }
            : {}),
        },
        required: ["profile", "task"],
        additionalProperties: false,
      },
      // A worker on a remote profile sends the task and what it reads off the
      // machine, and a writing worker changes the workspace: never readonly.
      readonly: false,
      category: "network",
    },

    async execute(args, context): Promise<RawExecution> {
      try {
        const profileName = typeof args.profile === "string" ? args.profile : "";
        if (!config.profiles.includes(profileName)) {
          return fail("DELEGATE_PROFILE", `profile must be one of: ${config.profiles.join(", ")}`);
        }
        const task = typeof args.task === "string" ? args.task.trim() : "";
        if (task === "") return fail("INVALID_ARGS", "task must not be empty");
        if (task.length > MAX_TASK_CHARS) {
          return fail("INVALID_ARGS", `task is ${task.length} characters; keep it under ${MAX_TASK_CHARS}`);
        }
        const extra =
          typeof args.context === "string" && args.context.trim() !== ""
            ? args.context.slice(0, MAX_CONTEXT_CHARS)
            : undefined;
        const rawPaths = Array.isArray(args.paths) ? args.paths : [];
        if (rawPaths.length > MAX_PATHS) return fail("INVALID_ARGS", `at most ${MAX_PATHS} paths`);
        const paths: string[] = [];
        for (const p of rawPaths) {
          if (typeof p !== "string") return fail("INVALID_ARGS", "paths must be strings");
          resolveWithinWorkspace(workspaceRoot, p);
          paths.push(p);
        }
        const mode: WorkerMode = config.allowWrites && args.mode === "write" ? "write" : "read";

        if (calls >= config.maxCalls) {
          return fail("DELEGATE_LIMIT", `delegation limit reached (${config.maxCalls} per session): continue with what you have`);
        }
        const catalog = await loadCatalog();
        const loaded = catalog.profiles.find((p) => p.name === profileName);
        if (!loaded) return fail("DELEGATE_PROFILE", `profile "${profileName}" is not in the configuration file`);
        if (options.clientEndpoint && !workerAllowedForClient(options.clientEndpoint, loaded.config.model)) {
          return fail(
            "DELEGATE_PRIVACY",
            `profile "${profileName}" runs on another endpoint or on the Anthropic API: with privacy.dataClass: client the worker would send the client's code there`,
          );
        }
        const profile: WorkerProfile = { name: loaded.name, config: loaded.config };

        calls += 1;
        const text = [
          task,
          ...(extra ? ["", "## Context from the delegating agent", extra] : []),
          ...(paths.length > 0 ? ["", "## Start from these files", ...paths.map((p) => `- ${p}`)] : []),
        ].join("\n");
        const report = await runWorker({
          workspaceRoot,
          profile,
          task: text,
          preamble: mode === "write" ? PREAMBLE_WRITE : PREAMBLE_READ,
          mode,
          maxGenerations: config.maxGenerations,
          timeoutMs: config.timeoutMs,
          ...(context?.signal ? { signal: context.signal } : {}),
          ...(options.generateFor ? { generate: options.generateFor(profile) } : {}),
          ...(options.parentTools ? { parentTools: options.parentTools } : {}),
        });
        if (report.ended === "cancelled") {
          return { observations: [observe("system", "cancelled by the user during the delegation")], changedPaths: [], error: { code: "CANCELLED", message: "cancelled by the user during the delegation" } };
        }
        const body = (report.finalText ?? "").trim();
        if (body === "") {
          return fail(
            "DELEGATE_NO_REPORT",
            `the worker ended without a report (${report.ended ? `host ended it: ${report.ended}; ` : ""}${report.stopReason}: ${report.detail}); ` +
              `${report.generations} generations, ${report.toolCalls} tool calls`,
          );
        }
        const clipped = body.length > MAX_REPORT_CHARS ? `${body.slice(0, MAX_REPORT_CHARS)}\n[... report truncated]` : body;
        const header =
          `${describeWorker(report, "REPORT")} Delegation ${calls} of ${config.maxCalls}. ` +
          "It is another model's account, not a host-verified fact: check what matters with your tools.";
        return {
          observations: [observe("stdout", `${header}\n\n${clipped}`)],
          changedPaths: [],
          verificationHint: {
            reported: true,
            profile: report.profile,
            mode,
            generations: report.generations,
            toolCalls: report.toolCalls,
            promptTokens: report.promptTokens,
            completionTokens: report.completionTokens,
            elapsedMs: report.elapsedMs,
            stopReason: report.stopReason,
          },
        };
      } catch (error) {
        if (context?.signal?.aborted) {
          return { observations: [observe("system", "cancelled by the user during the delegation")], changedPaths: [], error: { code: "CANCELLED", message: "cancelled by the user during the delegation" } };
        }
        const code = (error as { code?: string }).code ?? "DELEGATE_FAILED";
        return fail(code, String(error instanceof Error ? error.message : error));
      }
    },

    async verify(_args, raw): Promise<Verification> {
      if (raw.verificationHint?.reported !== true) {
        return { status: "failure", details: "no worker report completed" };
      }
      return {
        status: "success",
        details:
          "delegation completed. The host verified THAT the worker reported, not that the report is right: " +
          `it ran on profile ${String(raw.verificationHint.profile)} in ${String(raw.verificationHint.mode)} mode ` +
          "and its text is NOT a host-verified fact.",
      };
    },
  };
}
