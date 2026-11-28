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
  section,
} from "./primitives.js";
import type { AgentConfig, ModelConfig, ProgressNudgePolicy } from "./types.js";
import type {
  ContextHandoffPolicy,
  ToolRoutingGroup,
  ToolRoutingPolicy,
} from "../turn/options.js";
import type { ObservationProjectionPolicy } from "../turn/observationProjection.js";
import { MINIMUM_OBSERVATION_BUDGET_BYTES } from "../turn/observationProjection.js";
import type { StagnationLimits } from "../turn/stagnation.js";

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

/**
 * Open `agent:`. The two depth ceilings counted how many calls a turn made,
 * not whether it was going anywhere, and are gone; a profile that still sets
 * one is told so by name rather than accused of a typo.
 */
export function agentSection(root: Record<string, unknown>): Record<string, unknown> {
  const agent = asSection(root, "agent");
  for (const key of ["maxToolDepth", "maxReadOnlyDepth"]) {
    if (agent[key] !== undefined) {
      throw new ConfigError(
        `"agent.${key}" was removed: a turn is no longer stopped for the number of calls it makes. Delete the line (agent.turnCost.stopTokens bounds a turn by cost)`,
      );
    }
  }
  rejectUnknownKeys(agent, "agent", AGENT_KEYS);
  return agent;
}

export const AGENT_KEYS = [
  "stopAfterRepeatedFailure",
  "maxIdenticalCalls",
  "maxToolCallsPerGeneration",
  "reanchorPolicy",
  "textLoopGuard",
  "degenerateOutputRetries",
  "providerRetries",
  "contextEpoch",
  "contextHandoff",
  "toolRouting",
  "observationProjection",
  "stagnation",
  "progressNudge",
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
  "maxPerTurn",
  "style",
  "keepRecentRatio",
  "restoreRatio",
] as const;

export const CONTEXT_HANDOFF_STYLES = ["handoff", "compact"] as const;

export const CONTEXT_EPOCH_KEYS = [
  "triggerRatio",
  "minimumReclaimBytes",
  "minimumGeneration",
  "minimumGenerationGap",
] as const;

export const TOOL_ROUTING_KEYS = ["enabled", "include", "groups"] as const;

export const TOOL_ROUTING_GROUP_KEYS = ["name", "include", "when"] as const;

export const OBSERVATION_PROJECTION_KEYS = ["enabled", "tools"] as const;

export const STAGNATION_KEYS = [
  "maxFailedCalls",
  "maxFailedCallsSinceMutation",
  "maxSterileGenerations",
] as const;

export const PROGRESS_NUDGE_KEYS = ["afterReadOnlyCalls", "maxNudges"] as const;

/**
 * Read the optional conditional groups of `agent.toolRouting`.
 *
 * Shape only: whether a named tool exists is decided later, against the live
 * catalog, because only the orchestrator knows which tools this host actually
 * registered. Everything checkable here is checked here, and nothing is
 * coerced — a group written as a string, a `when` given as one word instead of
 * a list, or a stray key are all mistakes that would otherwise show up as a
 * group that never activates.
 */
function buildToolRoutingGroups(
  raw: unknown,
  path: string,
): ToolRoutingGroup[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new ConfigError(`"${path}.groups" must be an array of groups`);
  }
  if (raw.length === 0) {
    throw new ConfigError(`"${path}.groups" must not be empty when present`);
  }
  const groups: ToolRoutingGroup[] = [];
  const seenNames = new Set<string>();
  for (const [index, entry] of raw.entries()) {
    const at = `${path}.groups[${index}]`;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new ConfigError(`"${at}" must be an object`);
    }
    const group = section(
      { group: entry } as Record<string, unknown>,
      "group",
      TOOL_ROUTING_GROUP_KEYS,
      at,
    );
    const name = optionalString(group, at, "name");
    if (name === undefined) {
      throw new ConfigError(`"${at}.name" is required`);
    }
    if (seenNames.has(name)) {
      throw new ConfigError(`"${path}.groups" lists "${name}" more than once`);
    }
    seenNames.add(name);
    groups.push({
      name,
      include: stringList(group.include, `${at}.include`),
      when: stringList(group.when, `${at}.when`),
    });
  }
  return groups;
}

/** A required, non-empty list of non-empty, non-duplicated strings. */
function stringList(raw: unknown, path: string): string[] {
  if (!Array.isArray(raw)) {
    throw new ConfigError(`"${path}" is required and must be an array`);
  }
  if (raw.length === 0) throw new ConfigError(`"${path}" must not be empty`);
  const values: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== "string" || entry.trim() === "") {
      throw new ConfigError(`"${path}" entries must be non-empty strings`);
    }
    if (seen.has(entry)) {
      throw new ConfigError(`"${path}" lists "${entry}" more than once`);
    }
    seen.add(entry);
    values.push(entry);
  }
  return values;
}

export function buildModel(
  model: Record<string, unknown>,
  apiBase: string,
): ModelConfig {
  const provider = optionalLiteral(model, "model", "provider", ["openai", "anthropic"] as const);
  // A remote provider must name its own key variable: without it the key
  // resolution falls back to LOCALHARNESS_API_KEY (meant for llama-server) or
  // to the SDK's ambient credentials.
  if (provider === "anthropic" && model.apiKeyEnv === undefined) {
    throw new ConfigError(
      '"model.apiKeyEnv" is required with provider "anthropic": name the environment variable that holds the key',
    );
  }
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
 * Six sections of the same `Record<string, unknown>` type make a positional
 * list a transposition waiting to happen: swapping two arguments would compile
 * cleanly and validate the wrong policy.
 */
export interface AgentSections {
  agent: Record<string, unknown>;
  contextEpoch: Record<string, unknown>;
  contextHandoff: Record<string, unknown>;
  selfCorrection: Record<string, unknown>;
  turnCost: Record<string, unknown>;
  toolRouting: Record<string, unknown>;
  observationProjection: Record<string, unknown>;
  stagnation: Record<string, unknown>;
  progressNudge: Record<string, unknown>;
}

export function buildAgent(sections: AgentSections): AgentConfig {
  const {
    agent,
    contextEpoch,
    contextHandoff,
    selfCorrection,
    turnCost,
    toolRouting,
    observationProjection,
    stagnation,
    progressNudge,
  } = sections;
  const defaults = DEFAULT_CONFIG.agent;
  const path = "agent.selfCorrection";
  const epochPath = "agent.contextEpoch";
  const triggerRatio = optionalNumber(
    contextEpoch,
    epochPath,
    "triggerRatio",
    { min: 0 },
  );
  if (agent.contextEpoch !== undefined && triggerRatio === undefined) {
    throw new ConfigError(`"${epochPath}.triggerRatio" is required`);
  }
  const minimumReclaimBytes = optionalNumber(
    contextEpoch,
    epochPath,
    "minimumReclaimBytes",
    { integer: true, min: 1 },
  );
  if (agent.contextEpoch !== undefined && minimumReclaimBytes === undefined) {
    throw new ConfigError(`"${epochPath}.minimumReclaimBytes" is required`);
  }
  if (
    triggerRatio !== undefined &&
    (triggerRatio < 0.9 || triggerRatio >= 0.95)
  ) {
    throw new ConfigError(
      `"${epochPath}.triggerRatio" must be >= 0.9 and < 0.95`,
    );
  }
  // Fresh-context handoff. Opt-in like routing: absent or `enabled: false`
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
    const maxPerTurn = optionalNumber(contextHandoff, handoffPath, "maxPerTurn", {
      integer: true,
      min: 1,
      max: 5,
    });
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
      ...(maxPerTurn === undefined ? {} : { maxPerTurn }),
      ...(style === undefined ? {} : { style }),
      ...ratios,
    };
  }
  // Deterministic tool routing (P1A). The section is opt-in: absent or
  // `enabled: false` resolves to `undefined`, which downstream means "full
  // catalog, unchanged". When enabled, `include` is mandatory, non-empty, and
  // free of duplicates; a duplicate would state the same tool twice and an
  // empty list would advertise nothing, so both are refused here rather than
  // interpreted. Names are checked against the live catalog by the
  // orchestrator, which is the only place the catalog is known.
  const routingPath = "agent.toolRouting";
  const routingEnabled = optionalBoolean(toolRouting, routingPath, "enabled");
  if (agent.toolRouting !== undefined && routingEnabled === undefined) {
    throw new ConfigError(`"${routingPath}.enabled" is required`);
  }
  let toolRoutingPolicy: ToolRoutingPolicy | undefined;
  if (routingEnabled === true) {
    const includeRaw = toolRouting.include;
    if (!Array.isArray(includeRaw)) {
      throw new ConfigError(
        `"${routingPath}.include" is required and must be an array of tool names`,
      );
    }
    if (includeRaw.length === 0) {
      throw new ConfigError(`"${routingPath}.include" must not be empty`);
    }
    const include: string[] = [];
    const seen = new Set<string>();
    for (const entry of includeRaw) {
      if (typeof entry !== "string" || entry.trim() === "") {
        throw new ConfigError(
          `"${routingPath}.include" entries must be non-empty strings`,
        );
      }
      if (seen.has(entry)) {
        throw new ConfigError(
          `"${routingPath}.include" lists "${entry}" more than once`,
        );
      }
      seen.add(entry);
      include.push(entry);
    }
    const groups = buildToolRoutingGroups(toolRouting.groups, routingPath);
    toolRoutingPolicy = { include, ...(groups ? { groups } : {}) };
  }
  // First-emission observation projection (P2). Opt-in with the same shape as
  // routing: absent or `enabled: false` means every observation reaches the
  // provider verbatim. Budgets are per tool and mandatory when enabled —
  // there is deliberately no global default, because a ceiling that fits a
  // 64 KiB file read is the wrong ceiling for a build log, and inheriting one
  // silently would reshape a tool nobody asked about.
  const projectionPath = "agent.observationProjection";
  const projectionEnabled = optionalBoolean(
    observationProjection,
    projectionPath,
    "enabled",
  );
  if (agent.observationProjection !== undefined && projectionEnabled === undefined) {
    throw new ConfigError(`"${projectionPath}.enabled" is required`);
  }
  let projectionPolicy: ObservationProjectionPolicy | undefined;
  if (projectionEnabled === true) {
    const toolsRaw = observationProjection.tools;
    if (
      typeof toolsRaw !== "object" ||
      toolsRaw === null ||
      Array.isArray(toolsRaw)
    ) {
      throw new ConfigError(
        `"${projectionPath}.tools" is required and must map tool names to byte budgets`,
      );
    }
    const budgetsByTool: Record<string, number> = {};
    for (const [name, budget] of Object.entries(
      toolsRaw as Record<string, unknown>,
    )) {
      if (name.trim() === "") {
        throw new ConfigError(
          `"${projectionPath}.tools" keys must be non-empty tool names`,
        );
      }
      if (
        typeof budget !== "number" ||
        !Number.isInteger(budget) ||
        budget < MINIMUM_OBSERVATION_BUDGET_BYTES
      ) {
        throw new ConfigError(
          `"${projectionPath}.tools.${name}" must be an integer >= ${MINIMUM_OBSERVATION_BUDGET_BYTES}`,
        );
      }
      budgetsByTool[name] = budget;
    }
    if (Object.keys(budgetsByTool).length === 0) {
      throw new ConfigError(`"${projectionPath}.tools" must not be empty`);
    }
    projectionPolicy = { budgetsByTool };
  }
  // Anti-thrashing ceilings (P3). Both are plain optional numbers rather than
  // an `enabled` flag plus fields: each one arms independently, and a section
  // that named a ceiling while forgetting the flag would read as protection
  // that is not there. Zero is rejected, not treated as "off" — the way to
  // disable a ceiling is to omit it, so a zero can only be a mistake.
  const stagnationPath = "agent.stagnation";
  const maxFailedCalls = optionalNumber(
    stagnation,
    stagnationPath,
    "maxFailedCalls",
    { integer: true, min: 1 },
  );
  // Debt standing since the last verified mutation, rather than the turn
  // total. Independent of maxFailedCalls and never derived from it: a profile
  // may arm either, both or neither, and when both are armed the turn ends on
  // whichever is reached first.
  const maxFailedCallsSinceMutation = optionalNumber(
    stagnation,
    stagnationPath,
    "maxFailedCallsSinceMutation",
    { integer: true, min: 1 },
  );
  const maxSterileGenerations = optionalNumber(
    stagnation,
    stagnationPath,
    "maxSterileGenerations",
    { integer: true, min: 1 },
  );
  const armedNothing =
    maxFailedCalls === undefined &&
    maxFailedCallsSinceMutation === undefined &&
    maxSterileGenerations === undefined;
  if (agent.stagnation !== undefined && armedNothing) {
    throw new ConfigError(
      `"${stagnationPath}" must set maxFailedCalls, ` +
        `maxFailedCallsSinceMutation or maxSterileGenerations`,
    );
  }
  const stagnationLimits: StagnationLimits | undefined = armedNothing
    ? undefined
    : {
        ...(maxFailedCalls === undefined ? {} : { maxFailedCalls }),
        ...(maxFailedCallsSinceMutation === undefined
          ? {}
          : { maxFailedCallsSinceMutation }),
        ...(maxSterileGenerations === undefined
          ? {}
          : { maxSterileGenerations }),
      };
  // Progress checkpoint for long read-only runs. Presence arms it, like the
  // stagnation ceilings above, so the threshold is required: a section that
  // named only maxNudges would read as a checkpoint that never fires.
  const nudgePath = "agent.progressNudge";
  const afterReadOnlyCalls = optionalNumber(
    progressNudge,
    nudgePath,
    "afterReadOnlyCalls",
    { integer: true, min: 1 },
  );
  if (agent.progressNudge !== undefined && afterReadOnlyCalls === undefined) {
    throw new ConfigError(`"${nudgePath}.afterReadOnlyCalls" is required`);
  }
  const progressNudgePolicy: ProgressNudgePolicy | undefined =
    afterReadOnlyCalls === undefined
      ? undefined
      : {
          afterReadOnlyCalls,
          maxNudges:
            optionalNumber(progressNudge, nudgePath, "maxNudges", {
              integer: true,
              min: 1,
              max: 3,
            }) ?? 1,
        };
  return {
    contextEpoch:
      triggerRatio === undefined
        ? undefined
        : {
            triggerRatio,
            minimumReclaimBytes: minimumReclaimBytes!,
            minimumGeneration: optionalNumber(
              contextEpoch,
              epochPath,
              "minimumGeneration",
              { integer: true, min: 1 },
            ),
            minimumGenerationGap: optionalNumber(
              contextEpoch,
              epochPath,
              "minimumGenerationGap",
              { integer: true, min: 1 },
            ),
          },
    contextHandoff: handoffPolicy,
    toolRouting: toolRoutingPolicy,
    observationProjection: projectionPolicy,
    stagnation: stagnationLimits,
    progressNudge: progressNudgePolicy,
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
    reanchorPolicy:
      optionalBoolean(agent, "agent", "reanchorPolicy") ??
      defaults.reanchorPolicy,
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
