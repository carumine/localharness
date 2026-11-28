/**
 * Validation of the `delegate:` section — the profiles the model may hand a
 * sub-task to, through the `delegate_task` tool, and the bounds of one
 * delegation.
 *
 * It follows `consult:` and `images:`: absence means no delegation and no
 * tool, never a worker the user did not name. A delegation starts a second,
 * bounded agent loop on another profile of the same configuration file — a
 * stronger remote model for a design question, a cheaper one for a mechanical
 * search, a different local model for a second reading — with its own fresh
 * context, so the parent's window does not pay for the worker's reading. The
 * worker's report comes back as text to the parent, and it is the parent's
 * tools and tests that decide whether the work holds.
 */

import {
  ConfigError,
  optionalBoolean,
  optionalNumber,
} from "./primitives.js";
import type { DelegateConfig } from "./types.js";

export const DELEGATE_KEYS = [
  "profiles",
  "maxCalls",
  "maxGenerations",
  "timeoutMs",
  "allowWrites",
] as const;

/**
 * Build the section, or `undefined` when the profile does not declare one.
 * `present` rather than an emptiness test: `delegate: {}` is a request, and
 * it fails loudly instead of quietly giving the model no worker.
 */
export function buildDelegate(
  delegate: Record<string, unknown>,
  present: boolean,
): DelegateConfig | undefined {
  if (!present) return undefined;

  const raw = delegate.profiles;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ConfigError(
      `"delegate.profiles" must name at least one profile of this file: the host will not pick a worker for you`,
    );
  }
  const profiles: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string" || entry.trim() === "") {
      throw new ConfigError(`"delegate.profiles" entries must be non-empty profile names`);
    }
    if (!profiles.includes(entry)) profiles.push(entry);
  }

  return {
    profiles,
    // Per session. A delegation is a whole agent loop elsewhere; four is
    // enough to split a task, and a parent that delegates every step is
    // visible as a refusal.
    maxCalls:
      optionalNumber(delegate, "delegate", "maxCalls", { integer: true, min: 1, max: 50 }) ?? 4,
    // Generations the worker may spend on one task before the host ends it.
    maxGenerations:
      optionalNumber(delegate, "delegate", "maxGenerations", { integer: true, min: 1, max: 200 }) ?? 24,
    // Twenty minutes: a local worker reads at tens of tokens per second.
    timeoutMs:
      optionalNumber(delegate, "delegate", "timeoutMs", {
        integer: true,
        min: 30_000,
        max: 3_600_000,
      }) ?? 1_200_000,
    // Workers read by default. Writes are the parent's job unless the profile
    // owner says otherwise; even then every edit goes through the worker's
    // own transactional tools and verification.
    allowWrites: optionalBoolean(delegate, "delegate", "allowWrites") ?? false,
  };
}
