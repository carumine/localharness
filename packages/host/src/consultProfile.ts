/**
 * consult_expert through a profile of the configuration file.
 *
 * The CLI consultant (tools-node, `consult.command`) runs the Claude Code CLI
 * in print mode. This one takes `consult.profile` instead: the same dossier
 * — question, files, context, the redacted diff — goes to that profile's
 * model, which reads the workspace through a read-only worker loop (worker.ts)
 * and answers with advice. It lets a remote OpenAI-compatible model, or Claude
 * through `provider-anthropic`, be the consultant without the CLI installed.
 *
 * Same contract as the CLI consultant: the host builds the dossier, the
 * answer is advice and never verification, `maxCalls` per session.
 */

import type { ConsultConfig, GenerateFn, ToolsConfig } from "@localharness/core";
import type { Observation, RawExecution, ToolAdapter, Verification } from "@localharness/protocol";
import {
  consultDiff,
  consultPrompt,
  loadGlobalConfigCatalog,
  resolveWithinWorkspace,
  type LoadedConfigCatalog,
} from "@localharness/tools-node";
import { describeWorker, runWorker, type WorkerProfile } from "./worker.js";

/** Stamp an observation at the boundary where the host sees it (as tools-node does). */
function observe(source: Observation["source"], message: string): Observation {
  return { timestamp: new Date().toISOString(), message, source };
}

const MAX_QUESTION_CHARS = 4_000;
const MAX_CONTEXT_CHARS = 12_000;
const MAX_PATHS = 20;
const MAX_ANSWER_CHARS = 20_000;
/** A consultation reads and answers; it does not need a long loop. */
const CONSULT_GENERATIONS = 16;

const PREAMBLE =
  "You are consulted by a smaller local coding model working in this repository. Give it ADVICE: a clear " +
  "recommendation, the reasoning in short, and concrete next steps it can carry out (files, functions, the " +
  "order of the changes, how to test them). You have read-only tools: read what you need, change nothing. " +
  "Be concise: the answer goes into a small model's context. If the question rests on a wrong premise, say so first.";

export interface ConsultProfileToolOptions {
  loadCatalog?: () => Promise<LoadedConfigCatalog>;
  /** Injected in tests. */
  generateFor?: (profile: WorkerProfile) => GenerateFn;
  /** The delegating profile's tool policies: the worker gets the stricter of the two. */
  parentTools?: ToolsConfig;
}

export function consultProfileTool(
  workspaceRoot: string,
  config: ConsultConfig & { profile: string },
  options: ConsultProfileToolOptions = {},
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
      name: "consult_expert",
      description:
        "Ask a stronger model for ADVICE on architecture, design, or a problem you could not solve " +
        "after several attempts. Slow and paid: use it rarely, with a precise question. The expert " +
        "reads the repository itself (read-only) and sees your current diff. Its answer is an " +
        "opinion, not a verified fact: you still make the changes and run the tests. " +
        `At most ${config.maxCalls} per session.`,
      parameters: {
        type: "object",
        properties: {
          question: { type: "string", description: "The precise question, with what you already tried and what failed." },
          context: { type: "string", description: "Optional: error output, constraints, the plan you are considering." },
          paths: {
            type: "array",
            items: { type: "string" },
            maxItems: MAX_PATHS,
            description: "Optional: workspace files the expert should read first.",
          },
        },
        required: ["question"],
        additionalProperties: false,
      },
      readonly: false,
      category: "network",
    },

    async execute(args, context): Promise<RawExecution> {
      try {
        const question = typeof args.question === "string" ? args.question.trim() : "";
        if (question === "") return fail("INVALID_ARGS", "question must not be empty");
        if (question.length > MAX_QUESTION_CHARS) {
          return fail("INVALID_ARGS", `question is ${question.length} characters; keep it under ${MAX_QUESTION_CHARS} and put details in "context"`);
        }
        const extra = typeof args.context === "string" && args.context.trim() !== "" ? args.context.slice(0, MAX_CONTEXT_CHARS) : undefined;
        const rawPaths = Array.isArray(args.paths) ? args.paths : [];
        if (rawPaths.length > MAX_PATHS) return fail("INVALID_ARGS", `at most ${MAX_PATHS} paths`);
        const paths: string[] = [];
        for (const p of rawPaths) {
          if (typeof p !== "string") return fail("INVALID_ARGS", "paths must be strings");
          resolveWithinWorkspace(workspaceRoot, p);
          paths.push(p);
        }
        if (calls >= config.maxCalls) {
          return fail("CONSULT_LIMIT", `consultation limit reached (${config.maxCalls} per session): continue with what you have`);
        }
        const catalog = await loadCatalog();
        const loaded = catalog.profiles.find((p) => p.name === config.profile);
        if (!loaded) return fail("CONSULT_PROFILE", `consult.profile "${config.profile}" is not in the configuration file`);
        const profile: WorkerProfile = { name: loaded.name, config: loaded.config };

        const { diff, diffNote } = await consultDiff(workspaceRoot, config.maxDiffChars, context?.signal);
        const dossier = consultPrompt({ question, ...(extra ? { context: extra } : {}), paths, diff, diffNote });
        calls += 1;
        const report = await runWorker({
          workspaceRoot,
          profile,
          task: dossier,
          preamble: PREAMBLE,
          mode: "read",
          maxGenerations: CONSULT_GENERATIONS,
          timeoutMs: config.timeoutMs,
          ...(context?.signal ? { signal: context.signal } : {}),
          ...(options.generateFor ? { generate: options.generateFor(profile) } : {}),
          ...(options.parentTools ? { parentTools: options.parentTools } : {}),
        });
        if (report.ended === "cancelled") {
          return { observations: [observe("system", "cancelled by the user during the consultation")], changedPaths: [], error: { code: "CANCELLED", message: "cancelled by the user during the consultation" } };
        }
        const answer = (report.finalText ?? "").trim();
        if (answer === "") {
          return fail("CONSULT_FAILED", `the consultation ended without an answer (${report.stopReason}: ${report.detail})`);
        }
        const clipped = answer.length > MAX_ANSWER_CHARS ? `${answer.slice(0, MAX_ANSWER_CHARS)}\n[... answer truncated]` : answer;
        const header =
          `${describeWorker(report, "ADVICE")} Consultation ${calls} of ${config.maxCalls}. ` +
          "It is another model's opinion, not a verified fact: apply it with your tools and check it with tests.";
        return {
          observations: [observe("stdout", `${header}\n\n${clipped}`)],
          changedPaths: [],
          verificationHint: { answered: true, calls, profile: report.profile, generations: report.generations, elapsedMs: report.elapsedMs },
        };
      } catch (error) {
        if (context?.signal?.aborted) {
          return { observations: [observe("system", "cancelled by the user during the consultation")], changedPaths: [], error: { code: "CANCELLED", message: "cancelled by the user during the consultation" } };
        }
        const code = (error as { code?: string }).code ?? "CONSULT_FAILED";
        return fail(code, String(error instanceof Error ? error.message : error));
      }
    },

    async verify(_args, raw): Promise<Verification> {
      if (raw.verificationHint?.answered !== true) return { status: "failure", details: "no consultation completed" };
      return {
        status: "success",
        details:
          "consultation completed. The host verified THAT an answer was received, not that it is right: " +
          "it is advice from another model and NOT a host-verified fact.",
      };
    },
  };
}
