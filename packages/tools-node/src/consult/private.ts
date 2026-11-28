/**
 * consult_expert in the abstract mode (`consult.mode: abstract`): advice from
 * Claude without the workspace leaving the machine.
 *
 * The dossier consultants (tool.ts) hand Claude the diff and the repository.
 * This one hands it a question and nothing else, and every step between the
 * local model and the network is the host's:
 *
 * 1. **Fixed form.** The local model fills four fields — problem,
 *    constraints, alternatives considered, question — in the abstract, without
 *    code and without names. There is no `context`, no `paths`, no diff.
 * 2. **Scanner.** The host scans the text for secrets, code, encoded blobs,
 *    the workspace's identifiers and identity, the profile's blocked terms,
 *    hosts, addresses, paths and personal identifiers. A secret, code or a
 *    blob blocks; the rest blocks or is masked with placeholders, as the
 *    profile says. A blocked question goes back to the model with the
 *    reasons, at most twice in a row.
 * 3. **Preview.** The user sees the exact bytes of the request, the
 *    recipient, the declared retention and the SHA-256, and approves them on
 *    the surface they are using. Nothing skips it: no session mode, no
 *    `allow`, and a host with no one to ask (`localharness run`) does not
 *    offer the tool at all.
 * 4. **Audit.** A record is appended before the request leaves; if it
 *    cannot be written, nothing is sent.
 * 5. **One request.** The host's transport sends the approved bytes to the
 *    Messages API — no tools, no directory, no retry — and the answer comes
 *    back with the placeholders replaced by the names they stand for.
 *
 * The scanner sees strings, not meaning: the preview is the last check.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  findingSummary,
  protectOutgoing,
  restorePlaceholders,
  type ConsultConfig,
  type DataClass,
  type PrivacyConfig,
  type PrivacyFinding,
} from "@localharness/core";
import type { RawExecution, ToolAdapter, Verification } from "@localharness/protocol";
import { cancelledExecution, observe } from "../common.js";
import type { ConsultAudit } from "./audit.js";
import { consultVocabulary, workspaceVocabulary, type WorkspaceVocabulary } from "./workspaceVocabulary.js";

/** The fields of the fixed form and their limits, in the order they are sent. */
const FIELDS = [
  { key: "problem", heading: "Problem", max: 3_000, required: true },
  { key: "constraints", heading: "Constraints", max: 2_000, required: false },
  { key: "alternatives", heading: "Alternatives considered", max: 2_000, required: false },
  { key: "question", heading: "Question", max: 1_500, required: true },
] as const;
const MAX_ANSWER_CHARS = 20_000;
/** A blocked question may be rewritten twice in a row; then the model goes on without advice. */
export const MAX_BLOCKED_ROUNDS = 2;
const DEFAULT_ENDPOINT_BASE = "https://api.anthropic.com";

/** The system prompt: fixed, with no data about this machine or workspace. */
export const PRIVATE_CONSULT_SYSTEM =
  "You are a senior software architect consulted by a developer's local coding assistant. The question is " +
  "deliberately abstract: it contains no code, and names, hosts and paths may have been replaced by placeholders " +
  "such as <IDENT_1> or <HOST_1>; refer to them by the same placeholders. Give a clear recommendation, the " +
  "reasoning in short, and concrete next steps. If the question rests on a wrong premise, say so first. Do not " +
  "ask for code, names or data.";

/** What the user approves: everything about the request, and its exact bytes. */
export interface ConsultPreview {
  id: string;
  profile?: string;
  dataClass: DataClass;
  recipient: { provider: "anthropic"; model: string; endpoint: string };
  retention: string;
  /** The message as it reads. */
  text: string;
  /** The exact request body (UTF-8 JSON): the bytes that leave, the bytes the SHA-256 covers. */
  body: string;
  bytes: number;
  sha256: string;
  scanner: { status: "clean" | "masked"; findings: Record<string, number>; placeholders: number };
}

export interface ConsultApproval {
  approved: boolean;
  /** Where the user answered: "cli", "web", "vscode". */
  surface: string;
}

/** The host's question to the user; absent, the abstract consultant is not offered. */
export type ConsultApprovalFn = (preview: ConsultPreview, signal?: AbortSignal) => Promise<ConsultApproval>;

/** The host's sender of the approved bytes (provider-anthropic's createConsultTransport). */
export type ConsultTransport = (request: {
  body: string;
  sha256: string;
  timeoutMs: number;
  signal?: AbortSignal;
}) => Promise<{
  text: string;
  stopReason?: string;
  model?: string;
  usage?: { inputTokens?: number; outputTokens?: number };
}>;

export interface PrivateConsultOptions {
  privacy: PrivacyConfig;
  approve: ConsultApprovalFn;
  transport: ConsultTransport;
  audit: ConsultAudit;
  /** Whether the key variable is set; checked before the user is asked. */
  hasKey: () => boolean;
  /**
   * Set when the key variable's name would reach the model's commands (the
   * child-environment filter does not recognise it as a secret): the tool
   * refuses, naming the problem, instead of using a key the terminal can read.
   */
  keyNameProblem?: string;
  profile?: string;
  /** Whether the chat is recorded: only then does the audit keep the text. */
  recording?: () => boolean;
  /** Replaced in tests. */
  vocabulary?: (root: string, signal?: AbortSignal) => Promise<WorkspaceVocabulary>;
}

export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** The fixed form, rendered: the message text. */
export function abstractQuestionText(fields: Partial<Record<(typeof FIELDS)[number]["key"], string>>): string {
  return FIELDS.filter((field) => fields[field.key]?.trim())
    .map((field) => `## ${field.heading}\n${fields[field.key]!.trim()}`)
    .join("\n\n");
}

/** The request body: compact JSON, serialized once; the preview, the hash and the transport use this string. */
export function consultRequestBody(model: string, maxTokens: number, text: string): string {
  return JSON.stringify({
    model,
    max_tokens: maxTokens,
    system: PRIVATE_CONSULT_SYSTEM,
    messages: [{ role: "user", content: text }],
  });
}

export function consultEndpoint(config: Pick<ConsultConfig, "baseUrl">): string {
  return `${config.baseUrl ?? DEFAULT_ENDPOINT_BASE}/v1/messages`;
}

/** The preview as text: the same on every surface. */
export function formatConsultPreview(preview: ConsultPreview): string {
  const found = Object.entries(preview.scanner.findings)
    .map(([category, count]) => `${category} ${count}`)
    .join(", ");
  return [
    "LocalHarness is about to send this request. Nothing else leaves: no tools, no files, no diff, no workspace.",
    `Recipient: Anthropic Messages API · model ${preview.recipient.model} · ${preview.recipient.endpoint}`,
    `Profile: ${preview.profile ?? "(unnamed)"} · data class: ${preview.dataClass}`,
    `Provider retention (declared in the profile): ${preview.retention}`,
    `Scanner: ${preview.scanner.status === "clean" ? "nothing found" : `masked ${preview.scanner.placeholders} value(s) with placeholders (${found}); the names stay on this machine`}`,
    `Size: ${preview.bytes} bytes · SHA-256: ${preview.sha256}`,
    "",
    "----- message -----",
    preview.text,
    "",
    "----- exact request body (UTF-8; the SHA-256 covers these bytes) -----",
    preview.body,
  ].join("\n");
}

function describeFindings(findings: readonly PrivacyFinding[]): string {
  return findings
    .slice(0, 20)
    .map((finding) => `- ${finding.category} (${finding.motive}): ${JSON.stringify(finding.value.slice(0, 80))}`)
    .join("\n");
}

export function privateConsultTool(
  workspaceRoot: string,
  config: ConsultConfig,
  options: PrivateConsultOptions,
): ToolAdapter {
  const model = config.model ?? "claude-opus-5-5";
  const maxTokens = config.maxTokens ?? 16_000;
  const endpoint = consultEndpoint(config);
  const readVocabulary = options.vocabulary ?? workspaceVocabulary;
  let calls = 0;
  let blockedStreak = 0;

  const fail = (code: string, message: string): RawExecution => ({
    observations: [observe("system", message)],
    changedPaths: [],
    error: { code, message },
  });

  return {
    spec: {
      name: "consult_expert",
      description:
        "Ask Claude, a stronger remote model, for ADVICE on architecture, design, or a problem you could not solve " +
        "after several attempts. PRIVATE MODE: describe the problem in the abstract, in the fixed form below. " +
        "Never include code, stack traces, file or class names, package names, hosts, URLs, paths, people or " +
        "company names: name only public technologies and versions. The host scans the text and blocks or masks " +
        "what it recognises, and the user reads and approves the exact request before it is sent. The expert " +
        "does not see the repository. Slow and paid: use it rarely. The answer is an opinion, not a verified " +
        `fact: you still make the changes and run the tests. At most ${config.maxCalls} per session.`,
      parameters: {
        type: "object",
        properties: {
          problem: {
            type: "string",
            maxLength: FIELDS[0].max,
            description: "The kind of problem, in general terms: what the system must do and what goes wrong (no code, no names).",
          },
          constraints: {
            type: "string",
            maxLength: FIELDS[1].max,
            description: "Optional: constraints and public technologies with versions (e.g. Java 21, Spring Boot 3, Kafka, Postgres 16).",
          },
          alternatives: {
            type: "string",
            maxLength: FIELDS[2].max,
            description: "Optional: the approaches considered or tried, and how they failed, in general terms.",
          },
          question: {
            type: "string",
            maxLength: FIELDS[3].max,
            description: "The precise question to answer.",
          },
        },
        required: ["problem", "question"],
        additionalProperties: false,
      },
      // The request leaves the machine: like web_fetch, it acts outside the workspace.
      readonly: false,
      category: "network",
    },

    async execute(args, context): Promise<RawExecution> {
      const signal = context?.signal;
      if (signal?.aborted) return cancelledExecution("the consultation");
      // Only the fixed form: a `context`, `paths` or anything else is refused, not dropped in silence.
      const extra = Object.keys(args).filter((key) => !FIELDS.some((field) => field.key === key));
      if (extra.length > 0) {
        return fail(
          "INVALID_ARGS",
          `consult_expert in private mode accepts only ${FIELDS.map((f) => f.key).join(", ")}; not ${extra.join(", ")}`,
        );
      }
      const fields: Partial<Record<(typeof FIELDS)[number]["key"], string>> = {};
      for (const field of FIELDS) {
        const value = args[field.key];
        if (value === undefined && !field.required) continue;
        if (typeof value !== "string" || (field.required && value.trim() === "")) {
          return fail("INVALID_ARGS", `"${field.key}" must be a non-empty string`);
        }
        if (value.length > field.max) {
          return fail("INVALID_ARGS", `"${field.key}" is ${value.length} characters; keep it under ${field.max}`);
        }
        fields[field.key] = value;
      }
      if (calls >= config.maxCalls) {
        return fail("CONSULT_LIMIT", `consultation limit reached (${config.maxCalls} per session): continue with what you have`);
      }
      if (blockedStreak > MAX_BLOCKED_ROUNDS) {
        return fail(
          "CONSULT_BLOCKED",
          `the host blocked ${blockedStreak} questions in a row: continue without the consultant, or ask the user`,
        );
      }
      if (options.keyNameProblem !== undefined) {
        return fail("CONSULT_KEY_NAME", options.keyNameProblem);
      }
      if (!options.hasKey()) {
        return fail(
          "CONSULT_NO_KEY",
          `the environment variable named by consult.apiKeyEnv (${config.apiKeyEnv}) is not set: no consultation is possible`,
        );
      }

      const text = abstractQuestionText(fields);
      let workspace: WorkspaceVocabulary;
      try {
        workspace = await readVocabulary(workspaceRoot, signal);
      } catch (error) {
        // Without the workspace's names the scanner would be half blind: nothing is sent.
        return fail("CONSULT_FAILED", `the workspace vocabulary could not be read, so nothing was sent: ${String(error)}`);
      }
      const vocabulary = consultVocabulary(workspace, options.privacy);
      const checked = protectOutgoing(text, vocabulary, options.privacy.onFinding);
      if (checked.status === "blocked") {
        blockedStreak += 1;
        return fail(
          "CONSULT_BLOCKED",
          `the host did not send the question (round ${blockedStreak} of ${MAX_BLOCKED_ROUNDS + 1}): it contains what must not leave this machine.\n` +
            `${describeFindings(checked.blocking)}\n` +
            "Rewrite it in the abstract: no code, no names of files, classes, packages, hosts, people or companies; " +
            "describe roles instead (\"the order service\", \"an internal host\").",
        );
      }

      const id = randomUUID();
      const body = consultRequestBody(model, maxTokens, checked.text);
      const sha256 = sha256Text(body);
      const preview: ConsultPreview = {
        id,
        ...(options.profile ? { profile: options.profile } : {}),
        dataClass: options.privacy.dataClass,
        recipient: { provider: "anthropic", model, endpoint },
        retention: config.retention ?? "not declared: check the retention of the Anthropic organization that owns the key",
        text: checked.text,
        body,
        bytes: new TextEncoder().encode(body).length,
        sha256,
        scanner: {
          status: checked.status,
          findings: findingSummary(checked.findings),
          placeholders: checked.table.length,
        },
      };

      let approval: ConsultApproval;
      try {
        approval = await options.approve(preview, signal);
      } catch (error) {
        if (signal?.aborted) return cancelledExecution("the consultation");
        return fail("CONSULT_DECLINED", `the preview could not be shown, so nothing was sent: ${String(error)}`);
      }
      if (signal?.aborted) return cancelledExecution("the consultation");
      const base = {
        id,
        profile: options.profile ?? null,
        dataClass: options.privacy.dataClass,
        recipient: preview.recipient,
        retention: preview.retention,
        sha256,
        bytes: preview.bytes,
        scanner: preview.scanner,
        surface: approval.surface,
      };
      if (!approval.approved) {
        await options.audit
          .append({ at: new Date().toISOString(), phase: "request", ...base, approved: false, sent: false })
          .catch(() => undefined);
        return fail(
          "CONSULT_DECLINED",
          "the user did not approve the request, and nothing was sent. Do not ask again unless the user asks for it.",
        );
      }
      try {
        await options.audit.append({
          at: new Date().toISOString(),
          phase: "request",
          ...base,
          approved: true,
          ...(options.recording?.() ? { body } : {}),
        });
      } catch (error) {
        return fail(
          "CONSULT_AUDIT",
          `the audit record could not be written, so nothing was sent: ${error instanceof Error ? error.message : String(error)}`,
        );
      }

      calls += 1;
      blockedStreak = 0;
      const started = Date.now();
      let result: Awaited<ReturnType<ConsultTransport>>;
      try {
        result = await options.transport({ body, sha256, timeoutMs: config.timeoutMs, ...(signal ? { signal } : {}) });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await options.audit
          .append({ at: new Date().toISOString(), phase: "outcome", id, outcome: "failed", error: message.slice(0, 500) })
          .catch(() => undefined);
        if (signal?.aborted) return cancelledExecution("the consultation");
        return fail("CONSULT_FAILED", `the consultation failed: ${message.slice(0, 600)}`);
      }
      const seconds = ((Date.now() - started) / 1000).toFixed(0);
      const answer = result.text.trim();
      await options.audit
        .append({
          at: new Date().toISOString(),
          phase: "outcome",
          id,
          outcome: result.stopReason === "refusal" ? "refused" : answer === "" ? "empty" : "answered",
          responseSha256: sha256Text(result.text),
          ...(result.stopReason ? { stopReason: result.stopReason } : {}),
          ...(result.usage ? { usage: result.usage } : {}),
          seconds: Number(seconds),
        })
        .catch(() => undefined);
      if (result.stopReason === "refusal" || answer === "") {
        return fail("CONSULT_FAILED", `the consultant gave no advice (${result.stopReason ?? "empty answer"})`);
      }
      const restored = restorePlaceholders(answer, checked.table);
      const clipped =
        restored.length > MAX_ANSWER_CHARS ? `${restored.slice(0, MAX_ANSWER_CHARS)}\n[... answer truncated]` : restored;
      const header =
        `ADVICE from ${result.model ?? model} in private mode (consultation ${calls} of ${config.maxCalls}, ${seconds}s` +
        (checked.table.length > 0 ? `, ${checked.table.length} placeholder(s) restored locally` : "") +
        "). It is another model's opinion, not a verified fact: apply it with your tools and check it with tests.";
      return {
        observations: [observe("stdout", `${header}\n\n${clipped}`)],
        changedPaths: [],
        verificationHint: { answered: true, calls, seconds: Number(seconds), sha256 },
      };
    },

    async verify(_args, raw): Promise<Verification> {
      if (raw.verificationHint?.answered !== true) return { status: "failure", details: "no consultation completed" };
      return {
        status: "success",
        details:
          "consultation completed. The host verified THAT an answer was received, not that it is right: it is " +
          "advice from another model and NOT a host-verified fact.",
      };
    },
  };
}
