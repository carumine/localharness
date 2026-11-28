/**
 * consult_expert: the local model asks a stronger model for advice.
 *
 * For the questions a small local model handles worst — architecture, design,
 * a bug it has failed to fix several times — it can hand a bounded dossier to
 * a consultant (by default the Claude Code CLI in print mode, `claude -p`)
 * and read back its advice. The consultant runs inside the workspace with
 * read-only tools, so it can open the files it needs instead of guessing from
 * a summary, and it cannot change anything.
 *
 * Three rules shape it:
 *
 * - **The host builds the dossier, the model only asks.** The model writes the
 *   question and may name files and add context; the host adds the current
 *   diff, bounded and with secret-looking lines redacted, and never sends
 *   environment files. What leaves the machine is decided here, not by the
 *   model.
 * - **Advice is not verification.** The answer comes back as another model's
 *   opinion. `verify` checks only that a consultation completed; whether the
 *   advice is right is decided by the tools and the tests, as for every other
 *   change.
 * - **It is paid and bounded.** `consult.maxCalls` per session, a timeout per
 *   call, and category "network" so the policy can ask the human first.
 *
 * Unlike the old Advisor (a small model relaying to a remote one, triggered by
 * the host), this is a tool the working model calls when it judges it needs a
 * stronger opinion, and the consultant reads the workspace itself.
 *
 * With `consult.editor: claude-code` the consultant is the Claude Code
 * extension of the same VS Code window instead of a process (editor.ts): the
 * user sees the request in its panel and sends it.
 */

import type { ConsultConfig } from "@localharness/core";
import type { RawExecution, ToolAdapter, Verification } from "@localharness/protocol";
import {
  ToolArgumentError,
  cancelledExecution,
  observe,
  requireString,
  resolveWithinWorkspace,
  sanitizedChildEnv,
} from "../common.js";
import { execToolProcess, type ExecToolProcessResult } from "../execution/process/execToolProcess.js";
import { runGit } from "../git/runGit.js";
import {
  defaultConsultDirectory,
  editorPrompt,
  removeEditorExchange,
  waitForAnswer,
  writeEditorRequest,
  type EditorConsultant,
} from "./editor.js";

const MAX_QUESTION_CHARS = 4_000;
const MAX_CONTEXT_CHARS = 12_000;
const MAX_PATHS = 20;
const MAX_ANSWER_CHARS = 20_000;
/** Read-only tools for the consultant: it may look, never change. */
const CONSULTANT_TOOLS = "Read,Grep,Glob";
const CONSULTANT_DENIED = "Bash,Edit,Write,MultiEdit,NotebookEdit,WebFetch,WebSearch";
/** Environment and key files never enter the diff of the dossier. */
const DIFF_EXCLUDES = [
  ":(exclude,glob)**/.env",
  ":(exclude,glob)**/.env.*",
  ":(exclude,glob)**/*.pem",
  ":(exclude,glob)**/*.key",
  ":(exclude,glob)**/id_rsa*",
  ":(exclude,glob)**/id_ed25519*",
  ":(exclude,glob)**/*secret*",
  ":(exclude,glob)**/*credential*",
];
const SECRET_LINE =
  /(api[_-]?key|secret|token|passw(or)?d|private[_-]?key|authorization|bearer|BEGIN [A-Z ]*PRIVATE KEY)/iu;

/** Diff headers carry paths, never values: they stay as they are. */
const DIFF_HEADER = /^(\+\+\+ |--- |@@|diff --git |index |new file mode |deleted file mode |similarity index |rename (from|to) )/u;

/**
 * Replace secret-looking diff lines; the consultant needs the shape of a change,
 * not its credentials. Context lines (leading space) are redacted too: a
 * `password:` line next to a change used to leave in clear (found in a security review).
 */
export function redactSecrets(text: string): { text: string; redacted: number } {
  let redacted = 0;
  const lines = text.split("\n").map((line) => {
    if (/^[+\- ]/u.test(line) && !DIFF_HEADER.test(line) && SECRET_LINE.test(line)) {
      redacted += 1;
      return `${line[0]}[line redacted by the host: it looked like a credential]`;
    }
    return line;
  });
  return { text: lines.join("\n"), redacted };
}

export interface ConsultRunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  cancelled: boolean;
}

/** The process seam, replaced in tests so no real consultant is started. */
export type ConsultRunner = (
  command: string,
  args: readonly string[],
  options: { cwd: string; timeoutMs: number; signal?: AbortSignal },
) => Promise<ConsultRunResult>;

const defaultRunner: ConsultRunner = async (command, args, options) => {
  const result: ExecToolProcessResult = await execToolProcess(command, args, {
    cwd: options.cwd,
    timeoutMs: options.timeoutMs,
    maxOutputChars: 400_000,
    ...(options.signal ? { signal: options.signal } : {}),
    // The consultant is a remote service by definition.
    network: "online",
    // Its own credentials live in its config directory; an API key in the
    // environment is the one sensitive name it is deliberately given.
    env: sanitizedChildEnv(
      process.env,
      process.env.ANTHROPIC_API_KEY ? { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY } : {},
      { allowSensitiveOverrides: true },
    ),
  });
  return result;
};

export interface ConsultToolOptions {
  runner?: ConsultRunner;
  /** With `consult.editor`: opens the request in Claude Code; supplied by the VS Code host. */
  editor?: EditorConsultant;
  /** With `consult.editor`: where the exchange folders go; default ~/.localharness/consult. */
  consultDirectory?: string;
  /** With `consult.editor`: how often the answer file is looked for (tests shorten it). */
  pollMs?: number;
  /**
   * With `consult.editor`: false deletes the exchange folder once the wait is
   * over (the chat is not recorded, so its dossier is not kept either).
   */
  keepExchange?: () => boolean;
}

/** The bounded, redacted diff of the dossier; exported so a profile-based consultant builds the same one. */
export async function consultDiff(
  workspaceRoot: string,
  maxDiffChars: number,
  signal?: AbortSignal,
): Promise<{ diff: string; diffNote: string }> {
  if (maxDiffChars <= 0) return { diff: "", diffNote: "left out by the profile" };
  const git = await runGit(
    workspaceRoot,
    ["diff", "--no-color", "HEAD", "--", ".", ...DIFF_EXCLUDES],
    signal,
  ).catch(() => undefined);
  if (git === undefined || git.exitCode !== 0) {
    return { diff: "", diffNote: "not available: not a git repository or no commit yet" };
  }
  const { text, redacted } = redactSecrets(git.stdout);
  const truncated = text.length > maxDiffChars;
  return {
    diff: truncated ? `${text.slice(0, maxDiffChars)}\n[... truncated]` : text,
    diffNote:
      `${truncated ? `first ${maxDiffChars} of ${text.length}` : `${text.length}`} characters` +
      (redacted > 0 ? `, ${redacted} secret-looking lines redacted` : "") +
      ", environment and key files excluded",
  };
}

/** The dossier text the consultant receives; exported so both consultants send the same one. */
export function consultPrompt(input: {
  question: string;
  context?: string;
  paths: string[];
  diff: string;
  diffNote: string;
  /** Through the editor: the repository's path and the file the answer goes to. */
  workspaceRoot?: string;
  answerPath?: string;
}): string {
  const editor = input.answerPath !== undefined;
  return [
    input.workspaceRoot
      ? `You are consulted by a smaller local coding model working in the repository ${input.workspaceRoot}.`
      : "You are consulted by a smaller local coding model working in this repository (your current directory).",
    "Give it ADVICE: a clear recommendation, the reasoning in short, and concrete next steps it can carry out",
    editor
      ? "(files, functions, the order of the changes, how to test them). Read any file you need; change nothing in the repository."
      : "(files, functions, the order of the changes, how to test them). You may read files with your read-only tools;",
    editor
      ? "Be concise: the answer goes into a small model's context."
      : "you cannot and must not change anything. Be concise: the answer goes into a small model's context.",
    "If the question rests on a wrong premise, say so first.",
    ...(editor ? ["", `Write your advice, and only that, to ${input.answerPath}: the local model is waiting for that file.`] : []),
    "",
    "## Question",
    input.question,
    ...(input.context ? ["", "## Context from the local model", input.context] : []),
    ...(input.paths.length > 0
      ? ["", "## Files the local model points to", ...input.paths.map((p) => `- ${p}`)]
      : []),
    "",
    `## Current uncommitted diff (${input.diffNote})`,
    input.diff === "" ? "(none)" : input.diff,
  ].join("\n");
}

export function consultExpertTool(
  workspaceRoot: string,
  config: ConsultConfig,
  options: ConsultToolOptions = {},
): ToolAdapter {
  const run = options.runner ?? defaultRunner;
  const command = config.command ?? "claude";
  let calls = 0;

  const fail = (code: string, message: string): RawExecution => ({
    observations: [observe("system", message)],
    changedPaths: [],
    error: { code, message },
  });

  const advice = (from: string, answer: string, seconds: string, cost?: number): RawExecution => {
    const clipped =
      answer.length > MAX_ANSWER_CHARS ? `${answer.slice(0, MAX_ANSWER_CHARS)}\n[... answer truncated]` : answer;
    const header =
      `ADVICE from ${from} (consultation ${calls} of ${config.maxCalls}, ${seconds}s` +
      (cost !== undefined ? `, $${cost.toFixed(2)}` : "") +
      `). It is another model's opinion, not a verified fact: apply it with your tools and check it with tests.`;
    return {
      observations: [observe("stdout", `${header}\n\n${clipped}`)],
      changedPaths: [],
      verificationHint: { answered: true, calls, seconds: Number(seconds), ...(cost !== undefined ? { cost } : {}) },
    };
  };

  /** The editor consultant: dossier to a file, request prefilled in Claude Code, answer read back from a file. */
  const consultInEditor = async (input: {
    question: string;
    context?: string;
    paths: string[];
    diff: string;
    diffNote: string;
    signal?: AbortSignal;
  }): Promise<RawExecution> => {
    if (!options.editor) {
      return fail("CONSULT_NO_EDITOR", "this host cannot reach the Claude Code extension: consult.editor works in VS Code only");
    }
    const { signal, ...dossier } = input;
    const exchange = await writeEditorRequest(options.consultDirectory ?? defaultConsultDirectory(), (answerPath) =>
      consultPrompt({ ...dossier, workspaceRoot, answerPath }),
    );
    const started = Date.now();
    try {
      await options.editor({
        prompt: editorPrompt(exchange, workspaceRoot),
        ...(config.session ? { session: config.session } : {}),
        requestPath: exchange.requestPath,
        answerPath: exchange.answerPath,
      });
    } catch (error) {
      return fail(
        "CONSULT_FAILED",
        `could not open the request in Claude Code: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    calls += 1;
    const waited = await waitForAnswer(exchange.answerPath, {
      timeoutMs: config.timeoutMs,
      ...(options.pollMs !== undefined ? { pollMs: options.pollMs } : {}),
      ...(signal ? { signal } : {}),
    });
    if (options.keepExchange && !options.keepExchange()) {
      await removeEditorExchange(exchange).catch(() => undefined);
    }
    const seconds = ((Date.now() - started) / 1000).toFixed(0);
    if (waited.status === "cancelled") return cancelledExecution("the consultation");
    if (waited.status === "timeout") {
      return fail(
        "CONSULT_TIMEOUT",
        `no answer in ${exchange.answerPath} within ${config.timeoutMs / 1000}s: the request was not sent in the ` +
          `Claude Code tab, or Claude Code did not write the file. Continue with what you have.`,
      );
    }
    const from = `Claude Code in the editor${config.session ? ` (session ${config.session.slice(0, 8)})` : ""}`;
    return advice(from, waited.text, seconds);
  };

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
          question: {
            type: "string",
            description: "The precise question, with what you already tried and what failed.",
          },
          context: {
            type: "string",
            description: "Optional: error output, constraints, the plan you are considering.",
          },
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
      // The dossier leaves the machine: "readonly" describes the workspace,
      // and this tool acts outside it, like web_fetch.
      readonly: false,
      category: "network",
    },

    async execute(args, context): Promise<RawExecution> {
      try {
        if (context?.signal?.aborted) return cancelledExecution("the consultation");
        const question = requireString(args, "question").trim();
        if (question === "") throw new ToolArgumentError("INVALID_ARGS", "question must not be empty");
        if (question.length > MAX_QUESTION_CHARS) {
          throw new ToolArgumentError(
            "INVALID_ARGS",
            `question is ${question.length} characters; keep it under ${MAX_QUESTION_CHARS} and put details in "context"`,
          );
        }
        const extra =
          typeof args.context === "string" && args.context.trim() !== ""
            ? args.context.slice(0, MAX_CONTEXT_CHARS)
            : undefined;
        const rawPaths = Array.isArray(args.paths) ? args.paths : [];
        if (rawPaths.length > MAX_PATHS) {
          throw new ToolArgumentError("INVALID_ARGS", `at most ${MAX_PATHS} paths`);
        }
        const paths = rawPaths.map((p) => {
          if (typeof p !== "string") throw new ToolArgumentError("INVALID_ARGS", "paths must be strings");
          resolveWithinWorkspace(workspaceRoot, p);
          return p;
        });

        if (calls >= config.maxCalls) {
          return fail(
            "CONSULT_LIMIT",
            `consultation limit reached (${config.maxCalls} per session): continue with what you have`,
          );
        }

        const { diff, diffNote } = await consultDiff(workspaceRoot, config.maxDiffChars, context?.signal);
        if (config.editor) {
          return await consultInEditor({
            question,
            ...(extra ? { context: extra } : {}),
            paths,
            diff,
            diffNote,
            ...(context?.signal ? { signal: context.signal } : {}),
          });
        }
        const prompt = consultPrompt({ question, ...(extra ? { context: extra } : {}), paths, diff, diffNote });
        const cliArgs = [
          "-p",
          prompt,
          "--output-format",
          "json",
          "--allowedTools",
          CONSULTANT_TOOLS,
          "--disallowedTools",
          CONSULTANT_DENIED,
          // No MCP servers (no external connectors, faster start) and no entry
          // in the user's session list for every consultation.
          "--strict-mcp-config",
          "--no-session-persistence",
          ...(config.model ? ["--model", config.model] : []),
        ];
        calls += 1;
        const started = Date.now();
        const result = await run(command, cliArgs, {
          cwd: workspaceRoot,
          timeoutMs: config.timeoutMs,
          ...(context?.signal ? { signal: context.signal } : {}),
        });
        const seconds = ((Date.now() - started) / 1000).toFixed(0);
        if (result.cancelled || context?.signal?.aborted) return cancelledExecution("the consultation");
        if (result.timedOut) {
          return fail("CONSULT_TIMEOUT", `the consultant did not answer within ${config.timeoutMs / 1000}s`);
        }
        if (result.exitCode === -1) {
          return fail("CONSULT_NOT_FOUND", `consultant command not found: ${command}`);
        }

        let answer: string | undefined;
        let cost: number | undefined;
        let isError = result.exitCode !== 0;
        try {
          const parsed = JSON.parse(result.stdout) as {
            result?: unknown;
            is_error?: unknown;
            total_cost_usd?: unknown;
          };
          if (typeof parsed.result === "string") answer = parsed.result;
          if (parsed.is_error === true) isError = true;
          if (typeof parsed.total_cost_usd === "number") cost = parsed.total_cost_usd;
        } catch {
          // Not JSON: a CLI without --output-format json, or an error printed as text.
          answer = result.stdout.trim() === "" ? undefined : result.stdout.trim();
        }
        if (isError || answer === undefined || answer.trim() === "") {
          const why = (answer ?? result.stderr ?? "").trim().slice(0, 600) || `exit code ${result.exitCode}`;
          return fail("CONSULT_FAILED", `the consultation failed: ${why}`);
        }
        return advice(config.model ?? command, answer, seconds, cost);
      } catch (error) {
        if (context?.signal?.aborted) return cancelledExecution("the consultation");
        if (error instanceof ToolArgumentError) return fail(error.code, error.message);
        return fail("CONSULT_FAILED", String(error));
      }
    },

    async verify(_args, raw): Promise<Verification> {
      if (raw.verificationHint?.answered !== true) {
        return { status: "failure", details: "no consultation completed" };
      }
      return {
        status: "success",
        details:
          "consultation completed. The host verified THAT an answer was received, not that it is " +
          "right: it is advice from another model and NOT a host-verified fact.",
      };
    },
  };
}
