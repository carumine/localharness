/**
 * Validators and builders for the model and agent sections of a LocalHarness
 * configuration. Kept in a dedicated module so the key lists and the
 * construction logic travel together, and validate.ts stays focused on the
 * document-level orchestration.
 */

import { DEFAULT_CONFIG } from "./defaults.js";
import { DEFAULT_BUDGET } from "../budget.js";
import {
  asSection,
  ConfigError,
  optionalBoolean,
  optionalEnvironmentVariable,
  optionalLiteral,
  optionalNumber,
  optionalString,
  rejectUnknownKeys,
} from "./primitives.js";
import type { AgentConfig, ModelConfig } from "./types.js";
import type { ContextHandoffPolicy } from "../turn/options.js";

/** Deferred by resolveProfile until the unsupported profile is selected. */
export class UnsupportedProviderError extends ConfigError {}

export const MODEL_KEYS = [
  "provider",
  "apiBase",
  "apiKeyEnv",
  "apiKey",
  "model",
  "supportsImages",
  "requireListedModel",
  "unreachableHint",
  "contextSize",
  "temperature",
  "maxOutputTokens",
  "topK",
  "topP",
  "repeatPenalty",
  "repeatLastN",
  "dryMultiplier",
  "reasoningEffort",
  "preserveThinking",
  "chatTemplateKwargs",
] as const;

/** Open `agent:` and reject misspelled or unsupported keys. */
export function agentSection(root: Record<string, unknown>): Record<string, unknown> {
  const agent = asSection(root, "agent");
  rejectUnknownKeys(agent, "agent", AGENT_KEYS);
  return agent;
}

export const AGENT_KEYS = [
  "stopAfterRepeatedFailure",
  "maxIdenticalCalls",
  "maxToolCallsPerGeneration",
  "textLoopGuard",
  "degenerateOutputRetries",
  "providerRetries",
  "contextHandoff",
  "selfCorrection",
  "turnCost",
  "toolResultContextShare",
] as const;

export const SELF_CORRECTION_KEYS = [
  "enabled",
  "settleMs",
  "maxAttempts",
  "maxDiagnostics",
] as const;

export const TURN_COST_KEYS = ["warnTokens", "stopTokens"] as const;

export const CONTEXT_HANDOFF_KEYS = [
  "enabled",
  "triggerRatio",
  // Accepted and ignored: handoffs are unlimited, and a configuration
  // written when they were capped must still load.
  "maxPerTurn",
  "style",
  "keepRecentRatio",
  "restoreRatio",
] as const;

export const CONTEXT_HANDOFF_STYLES = ["handoff", "compact"] as const;

export function buildModel(
  model: Record<string, unknown>,
  apiBase: string,
): ModelConfig {
  // Anthropic was a worker-only provider. Keep its old profiles readable,
  // but never let an inactive one hide the error for the profile selected.
  if (model.provider === "anthropic") {
    throw new UnsupportedProviderError(
      "this profile uses a provider LocalHarness no longer supports",
    );
  }
  const provider = optionalLiteral(model, "model", "provider", ["openai"] as const);
  const requireListedModel = optionalBoolean(model, "model", "requireListedModel");
  if (requireListedModel === true && (typeof model.model !== "string" || model.model.trim() === "")) {
    throw new ConfigError(
      '"model.requireListedModel" needs "model.model": name the model the endpoint must list',
    );
  }
  // An empty hint is the default spelled out, not a mistake.
  const unreachableHint =
    model.unreachableHint === "" ? undefined : optionalString(model, "model", "unreachableHint");
  if (unreachableHint !== undefined && unreachableHint.length > 300) {
    throw new ConfigError('"model.unreachableHint" must be at most 300 characters');
  }
  return {
    ...(provider === undefined ? {} : { provider }),
    apiBase,
    apiKeyEnv: optionalEnvironmentVariable(model, "model", "apiKeyEnv"),
    apiKey: optionalString(model, "model", "apiKey"),
    model: optionalString(model, "model", "model"),
    supportsImages: optionalBoolean(model, "model", "supportsImages"),
    ...(requireListedModel === undefined ? {} : { requireListedModel }),
    ...(unreachableHint === undefined ? {} : { unreachableHint: unreachableHint.trim() }),
    // 2048 is below any window a tool loop fits in; the ceiling only catches
    // a value typed in bytes or with a digit too many.
    contextSize: optionalNumber(model, "model", "contextSize", {
      integer: true,
      min: 2_048,
      max: 16_777_216,
    }),
    temperature: optionalNumber(model, "model", "temperature", { min: 0 }),
    maxOutputTokens:
      optionalNumber(model, "model", "maxOutputTokens", {
        integer: true,
        min: 1,
      }) ?? DEFAULT_CONFIG.model.maxOutputTokens,
    topK: optionalNumber(model, "model", "topK", { integer: true, min: 0 }),
    topP: optionalNumber(model, "model", "topP", { min: 0, max: 1 }),
    repeatPenalty: optionalNumber(model, "model", "repeatPenalty", { min: 0 }),
    // -1 keeps llama-server's "whole context" convention.
    repeatLastN: optionalNumber(model, "model", "repeatLastN", {
      integer: true,
      min: -1,
    }),
    dryMultiplier: optionalNumber(model, "model", "dryMultiplier", { min: 0 }),
    // Rejected rather than forwarded when unknown: llama-server silently
    // ignores every value except "none", so a typo would otherwise read as
    // "reasoning disabled" while thinking stays on.
    reasoningEffort: optionalLiteral(model, "model", "reasoningEffort", [
      "none",
      "low",
      "medium",
      // GLM-5.x templates know only low/high and treat any other value as "max" (in one measured
      // agent session reasoning took 65% of the time); Qwen templates accept it as well.
      "high",
      "xhigh",
    ] as const),
    preserveThinking: optionalBoolean(model, "model", "preserveThinking"),
    chatTemplateKwargs: chatTemplateKwargs(model.chatTemplateKwargs),
  };
}

/**
 * `model.chatTemplateKwargs`: a flat map of template variables. Values are
 * what a Jinja template can branch on — text, a flag or a number — and
 * nothing nested, which no llama-server template reads.
 */
function chatTemplateKwargs(
  raw: unknown,
): Record<string, string | boolean | number> | undefined {
  if (raw === undefined) return undefined;
  const path = "model.chatTemplateKwargs";
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ConfigError(`"${path}" must be a mapping of template variables`);
  }
  const kwargs: Record<string, string | boolean | number> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new ConfigError(`"${path}" key ${JSON.stringify(key)} is not a template variable name`);
    }
    if (
      typeof value !== "string" &&
      typeof value !== "boolean" &&
      !(typeof value === "number" && Number.isFinite(value))
    ) {
      throw new ConfigError(`"${path}.${key}" must be a string, a boolean or a number`);
    }
    kwargs[key] = value;
  }
  return Object.keys(kwargs).length > 0 ? kwargs : undefined;
}

/**
 * The already-opened `agent` sections, passed by name rather than by position.
 * Four sections of the same `Record<string, unknown>` type make a positional
 * list a transposition waiting to happen: swapping two arguments would compile
 * cleanly and validate the wrong policy.
 */
export interface AgentSections {
  agent: Record<string, unknown>;
  contextHandoff: Record<string, unknown>;
  selfCorrection: Record<string, unknown>;
  turnCost: Record<string, unknown>;
}

export function buildAgent(sections: AgentSections): AgentConfig {
  const { agent, contextHandoff, selfCorrection, turnCost } = sections;
  const defaults = DEFAULT_CONFIG.agent;
  const path = "agent.selfCorrection";
  // Fresh-context handoff. Opt-in: absent or `enabled: false`
  // resolves to undefined. The trigger defaults to 0.8 — early enough that the
  // note is written with room to spare, late enough that a normal task never
  // sees one.
  const handoffPath = "agent.contextHandoff";
  const handoffEnabled = optionalBoolean(contextHandoff, handoffPath, "enabled");
  if (agent.contextHandoff !== undefined && handoffEnabled === undefined) {
    throw new ConfigError(`"${handoffPath}.enabled" is required`);
  }
  let handoffPolicy: ContextHandoffPolicy | undefined;
  if (handoffEnabled === true) {
    const handoffRatio =
      optionalNumber(contextHandoff, handoffPath, "triggerRatio", { min: 0 }) ?? 0.8;
    if (handoffRatio < 0.25 || handoffRatio >= 0.95) {
      throw new ConfigError(`"${handoffPath}.triggerRatio" must be >= 0.25 and < 0.95`);
    }
    // "compact" keeps the newest messages and the current text of recent
    // files beside a detailed summary; "handoff" stays the default because it
    // is the one the benchmark suite measured.
    const style = optionalLiteral(contextHandoff, handoffPath, "style", CONTEXT_HANDOFF_STYLES);
    const ratios = {} as { keepRecentRatio?: number; restoreRatio?: number };
    for (const key of ["keepRecentRatio", "restoreRatio"] as const) {
      const value = optionalNumber(contextHandoff, handoffPath, key, { min: 0, max: 0.3 });
      if (value === undefined) continue;
      if (style !== "compact") {
        throw new ConfigError(`"${handoffPath}.${key}" applies only to style: compact`);
      }
      ratios[key] = value;
    }
    handoffPolicy = {
      triggerRatio: handoffRatio,
      ...(style === undefined ? {} : { style }),
      ...ratios,
    };
  }
  return {
    contextHandoff: handoffPolicy,
    stopAfterRepeatedFailure:
      optionalNumber(agent, "agent", "stopAfterRepeatedFailure", {
        integer: true,
        min: 1,
      }) ?? DEFAULT_BUDGET.stopAfterRepeatedFailure,
    maxIdenticalCalls:
      optionalNumber(agent, "agent", "maxIdenticalCalls", {
        integer: true,
        min: 1,
      }) ?? DEFAULT_BUDGET.maxIdenticalCalls,
    // A positive integer only: zero would silently discard every call the
    // model makes, and a fraction would truncate at an unstated position.
    maxToolCallsPerGeneration:
      optionalNumber(agent, "agent", "maxToolCallsPerGeneration", {
        integer: true,
        min: 1,
      }) ?? defaults.maxToolCallsPerGeneration,
    // 0 turns the ceiling off. Above a half, one result and the answer to it
    // no longer fit together in the window the ceiling exists to protect.
    toolResultContextShare:
      optionalNumber(agent, "agent", "toolResultContextShare", { min: 0, max: 0.5 }) ??
      defaults.toolResultContextShare,
    textLoopGuard:
      optionalBoolean(agent, "agent", "textLoopGuard") ?? defaults.textLoopGuard,
    // Bounded like malformedToolCallRetries: each retry re-sends the whole
    // prompt, and a model that loops three times in a row on the same history
    // is not going to be talked out of it by a fourth identical request.
    degenerateOutputRetries:
      optionalNumber(agent, "agent", "degenerateOutputRetries", {
        integer: true,
        min: 0,
        max: 3,
      }) ?? defaults.degenerateOutputRetries,
    // Each retry re-sends the whole prompt — on a cloud profile, a hundred
    // thousand tokens paid again — so it is bounded like the loop retries,
    // and it only ever answers a failure of the connection, never a refusal.
    providerRetries:
      optionalNumber(agent, "agent", "providerRetries", {
        integer: true,
        min: 0,
        max: 3,
      }) ?? defaults.providerRetries,
    selfCorrection: {
      enabled:
        optionalBoolean(selfCorrection, path, "enabled") ??
        defaults.selfCorrection.enabled,
      settleMs:
        optionalNumber(selfCorrection, path, "settleMs", {
          integer: true,
          min: 0,
          max: 10_000,
        }) ?? defaults.selfCorrection.settleMs,
      maxAttempts:
        optionalNumber(selfCorrection, path, "maxAttempts", {
          integer: true,
          min: 1,
          max: 10,
        }) ?? defaults.selfCorrection.maxAttempts,
      maxDiagnostics:
        optionalNumber(selfCorrection, path, "maxDiagnostics", {
          integer: true,
          min: 1,
          max: 100,
        }) ?? defaults.selfCorrection.maxDiagnostics,
    },
    turnCost: {
      warnTokens:
        optionalNumber(turnCost, "agent.turnCost", "warnTokens", {
          integer: true,
          min: 1,
        }) ?? defaults.turnCost.warnTokens,
      // Zero is the documented way to say "never stop on spend", so unlike
      // every other budget here it is a legal value, not a rejected one.
      stopTokens:
        optionalNumber(turnCost, "agent.turnCost", "stopTokens", {
          integer: true,
          min: 0,
        }) ?? defaults.turnCost.stopTokens,
    },
  };
}
