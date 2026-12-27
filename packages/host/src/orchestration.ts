/**
 * The profile-derived half of a host's orchestrator wiring: the options whose
 * value follows purely from configuration, kept in one place so a new agent
 * knob reaches the CLI, the editor and the benchmark at once.
 *
 * Everything a host genuinely owns — its tools, transcript, system message,
 * consent flow and review layer — stays at the call site.
 */

import {
  DEFAULT_REASONING_MAX_BYTES,
  type LocalHarnessConfig,
  type OrchestratorOptions,
  type TranscriptReasoningPolicy,
} from "@localharness/core";
import { TURN_GUARDS } from "./autotune.js";

/** The orchestrator options that are a pure function of the active profile. */
export type ProfileOrchestratorOptions = Pick<
  OrchestratorOptions,
  | "maxMalformedToolCallRetries"
  | "maxDegenerateOutputRetries"
  | "maxProviderRetries"
  | "maxToolCallsPerGeneration"
  | "contextHandoff"
  | "toolResultContextShare"
  | "transcriptReasoning"
  | "getContextSize"
  | "budget"
  | "turnCost"
>;

/**
 * Derive those options. `getContextSize` is read at every generation rather
 * than captured, so a host may probe n_ctx after the orchestrator exists and
 * still feed the context-pressure guard (warn, then stop).
 */
export function profileOrchestratorOptions(
  config: LocalHarnessConfig,
  getContextSize: () => number | undefined,
  env: NodeJS.ProcessEnv = process.env,
): ProfileOrchestratorOptions {
  const transcriptReasoning = reasoningPolicy(config, env);
  return {
    maxMalformedToolCallRetries: TURN_GUARDS.malformedToolCallRetries,
    // The loop guard lives in the host's generate function and the retry in
    // core; without this line the guard aborts and no host ever retries.
    maxDegenerateOutputRetries: TURN_GUARDS.degenerateOutputRetries,
    maxProviderRetries: TURN_GUARDS.providerRetries,
    maxToolCallsPerGeneration: TURN_GUARDS.maxToolCallsPerGeneration,
    // Automatic context handoff is always armed by the host. The core derives
    // its trigger from the current window; compact is the measured automatic
    // style, while /compact keeps its own explicit request.
    // No ratios here: the automatic controller takes them from TURN_GUARDS,
    // while an explicit /compact keeps the legacy option defaults.
    contextHandoff: { style: "compact" },
    // The bound no profile has to ask for: one result never takes more than
    // this share of the window (core/turn/resultCap.ts). Replay needs nothing
    // from here, because each cut records its own ceiling in the transcript.
    toolResultContextShare: TURN_GUARDS.toolResultContextShare,
    // Reasoning record (transcripts.reasoning): off unless the profile asks,
    // and the same rule in every host, so the bench, the field runs and the
    // editor record the same thing.
    ...(transcriptReasoning ? { transcriptReasoning } : {}),
    getContextSize,
    budget: {
      stopAfterRepeatedFailure: TURN_GUARDS.stopAfterRepeatedFailure,
      maxIdenticalCalls: TURN_GUARDS.maxIdenticalCalls,
    },
    // Turn spending is a separate, profile-owned guard (compito 4, point 5).
    turnCost: config.agent.turnCost,
  };
}

/** Environment variable names that hold a credential, as the support report reads them. */
const CREDENTIAL_NAME = /(?:api[_-]?key|token|secret|passw(?:or)?d|credential)/iu;

/**
 * The profile's reasoning record, or undefined when it records none. The
 * values of credential-named environment variables are masked wherever the
 * reasoning quotes them: the model's commands see this environment, so a
 * value can reach the reasoning through their output.
 */
export function reasoningPolicy(
  config: LocalHarnessConfig,
  env: NodeJS.ProcessEnv = process.env,
): TranscriptReasoningPolicy | undefined {
  if (config.transcripts?.reasoning !== true) return undefined;
  const secretValues = Object.entries(env)
    .filter(([name, value]) => CREDENTIAL_NAME.test(name) && typeof value === "string" && value.length >= 8)
    .map(([, value]) => value as string);
  return {
    maxBytes: config.transcripts.reasoningMaxBytes ?? DEFAULT_REASONING_MAX_BYTES,
    ...(secretValues.length > 0 ? { secretValues } : {}),
  };
}
