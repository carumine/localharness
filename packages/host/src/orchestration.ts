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
  DEFAULT_TAIL_REMINDER,
  type LocalHarnessConfig,
  type OrchestratorOptions,
  type TranscriptReasoningPolicy,
} from "@localharness/core";

/** The orchestrator options that are a pure function of the active profile. */
export type ProfileOrchestratorOptions = Pick<
  OrchestratorOptions,
  | "tailReminder"
  | "maxMalformedToolCallRetries"
  | "maxDegenerateOutputRetries"
  | "maxProviderRetries"
  | "maxToolCallsPerGeneration"
  | "contextEpoch"
  | "contextHandoff"
  | "toolRouting"
  | "observationProjection"
  | "toolResultContextShare"
  | "stagnation"
  | "transcriptReasoning"
  | "maxReadOnlyCallsBeforeProgressNudge"
  | "maxProgressNudges"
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
    tailReminder: config.agent.reanchorPolicy ? DEFAULT_TAIL_REMINDER : undefined,
    maxMalformedToolCallRetries: config.editing.malformedToolCallRetries,
    // The loop guard lives in the host's generate function and the retry in
    // core; without this line the guard aborts and no host ever retries.
    maxDegenerateOutputRetries: config.agent.degenerateOutputRetries,
    maxProviderRetries: config.agent.providerRetries,
    maxToolCallsPerGeneration: config.agent.maxToolCallsPerGeneration,
    contextEpoch: config.agent.contextEpoch,
    // Fresh-context handoff near the window limit: opt-in per profile, and it
    // needs getContextSize below to know where the limit is.
    contextHandoff: config.agent.contextHandoff,
    // Deterministic catalog routing (P1A): the profile's resolved allowlist, or
    // undefined when absent/disabled, reaches the CLI, web, editor and bench
    // from this one place so every host advertises the same catalog.
    toolRouting: config.agent.toolRouting,
    // First-emission observation projection (P2). Same single seam: a host
    // that resumes a stored chat must pass this same policy to
    // historyFromEvents, or the rebuilt prefix will not match the one the
    // provider already has cached.
    observationProjection: config.agent.observationProjection,
    // The bound no profile has to ask for: one result never takes more than
    // this share of the window (core/turn/resultCap.ts). Replay needs nothing
    // from here, because each cut records its own ceiling in the transcript.
    toolResultContextShare: config.agent.toolResultContextShare,
    // Anti-thrashing ceilings (P3): armed only by a profile that asked for
    // them, for the same reason progress nudges stay disarmed below — the
    // measurement did not support imposing either on real work.
    stagnation: config.agent.stagnation,
    // Reasoning record (transcripts.reasoning): off unless the profile asks,
    // and the same rule in every host, so the bench, the field runs and the
    // editor record the same thing.
    ...(transcriptReasoning ? { transcriptReasoning } : {}),
    // Progress nudges stay disarmed unless the profile asks. A long analysis
    // can contain many valid reads, so the host imposes nothing; a profile
    // whose turns are analyses can arm agent.progressNudge and be told, once,
    // to deliver its findings instead of reading on.
    ...(config.agent.progressNudge
      ? {
          maxReadOnlyCallsBeforeProgressNudge:
            config.agent.progressNudge.afterReadOnlyCalls,
          maxProgressNudges: config.agent.progressNudge.maxNudges,
        }
      : {}),
    getContextSize,
    budget: config.agent,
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
