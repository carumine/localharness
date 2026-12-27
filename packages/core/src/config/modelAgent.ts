/**
 * Validator and builder for the model section of a LocalHarness configuration.
 * Kept in a dedicated module so the key list and the construction logic travel
 * together, and validate.ts stays focused on the document-level orchestration.
 */

import {
  ConfigError,
  optionalBoolean,
  optionalEnvironmentVariable,
  optionalLiteral,
  optionalNumber,
  optionalString,
} from "./primitives.js";
import type { ModelConfig } from "./types.js";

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
  "reasoningEffort",
  "chatTemplateKwargs",
] as const;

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
