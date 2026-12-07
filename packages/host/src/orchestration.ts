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
  conversationFromEvents,
  historyFromEvents,
  latestChatProfile,
  type LocalHarnessConfig,
  type OrchestratorOptions,
  type TranscriptReasoningPolicy,
} from "@localharness/core";
import type {
  ChatMessage,
  HistoryRebuiltEvent,
  TranscriptEvent,
} from "@localharness/protocol";
import { modelEndpointIsPrivate } from "./history.js";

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
  | "reasoningReplay"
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
    // Exact reasoning for a rebuild that keeps the endpoint: on by default,
    // off with LOCALHARNESS_REASONING_REPLAY=0, never a profile key.
    reasoningReplay: reasoningReplayPolicy(env),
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
  const secretValues = credentialValues(env);
  return {
    maxBytes: config.transcripts.reasoningMaxBytes ?? DEFAULT_REASONING_MAX_BYTES,
    ...(secretValues.length > 0 ? { secretValues } : {}),
  };
}

/** Values of the credential-named environment variables, 8 characters or more. */
function credentialValues(env: NodeJS.ProcessEnv): string[] {
  return Object.entries(env)
    .filter(([name, value]) => CREDENTIAL_NAME.test(name) && typeof value === "string" && value.length >= 8)
    .map(([, value]) => value as string);
}

/** Set to `0` to stop writing the exact reasoning a rebuild needs. */
export const REASONING_REPLAY_ENV = "LOCALHARNESS_REASONING_REPLAY";

/**
 * The exact-reasoning record a rebuild reads (`reasoning_replay`): on unless
 * `LOCALHARNESS_REASONING_REPLAY=0` (or `off`, `false`, `no`). An environment
 * variable, not a profile key, so the configuration shared with older hosts
 * does not change. When on, the values of credential-named environment
 * variables join the built-in secret patterns: a reasoning that quotes one is
 * not written.
 */
export function reasoningReplayPolicy(
  env: NodeJS.ProcessEnv = process.env,
): OrchestratorOptions["reasoningReplay"] {
  const value = env[REASONING_REPLAY_ENV]?.trim().toLowerCase();
  if (value === "0" || value === "off" || value === "false" || value === "no") return false;
  const secretValues = credentialValues(env);
  return secretValues.length > 0 ? { secretValues } : {};
}

/**
 * Whether a stored chat is reopened under the profile it last ran on, at the
 * same kind of endpoint. Only then may a rebuild be exact: the reasoning a
 * local model wrote must not travel to another endpoint (a cloud profile)
 * because the chat was opened while that one was active. Read the events as
 * stored, before the host appends its own `chat_profile`. A chat that names no
 * profile is not the same one.
 */
export function sameChatProfile(
  events: readonly TranscriptEvent[],
  active: { profile: string; location?: "local" | "remote" },
): boolean {
  const stored = latestChatProfile(events);
  if (stored === undefined || stored.profile !== active.profile) return false;
  return stored.location === undefined || active.location === undefined || stored.location === active.location;
}

/** Why a host rebuilt its orchestrator from the transcript. */
export type HistoryRebuildCause = HistoryRebuiltEvent["cause"];

/** The rebuilt conversation, and the trace line that says why and with what. */
export interface RebuiltConversation {
  initialHistory: ChatMessage[];
  /** Present only for a rebuild that keeps the endpoint. */
  initialReminders?: OrchestratorOptions["initialReminders"];
  /** For the transcript: append it before the orchestrator is built. */
  event: Omit<HistoryRebuiltEvent, "seq" | "timestamp">;
}

/**
 * Rebuild a chat's history from its events for a new orchestrator, the one
 * seam every host uses (CLI, web, editor).
 *
 * A rebuild that keeps the endpoint (a chat reopened under the profile it
 * ran on, see sameChatProfile; the host reloaded; a session policy changed)
 * is exact only toward an endpoint on this machine or the user's own network
 * (modelEndpointIsPrivate: loopback, private ranges, the tailnet, `.ts.net`,
 * ULA). It restores the reasoning and the reminder envelopes the provider
 * history carried, the messages a compaction kept verbatim (`keptMessages`)
 * included, so the next request has the last one as its prefix and
 * llama-server keeps its cache. A profile switch, an undo and any rebuild
 * toward a remote endpoint or a hosted provider rebuild as before, without
 * them: stored reasoning never goes back out of the user's network, and an
 * undo already changes the conversation.
 *
 * The projection is the profile's, the one the live loop applies: see
 * `observationProjection` above.
 */
export function rebuildConversation(
  events: readonly TranscriptEvent[],
  config: LocalHarnessConfig,
  cause: HistoryRebuildCause,
  surface: HistoryRebuiltEvent["surface"],
): RebuiltConversation {
  const projection = config.agent.observationProjection;
  const exact = cause !== "profile_switch" && cause !== "undo" && modelEndpointIsPrivate(config);
  if (exact) {
    const conversation = conversationFromEvents(events, projection, { keptReasoning: true });
    return {
      initialHistory: conversation.history,
      initialReminders: conversation.reminders,
      event: {
        type: "history_rebuilt",
        surface,
        cause,
        exact,
        messageCount: conversation.history.length,
        reasoningMessages: conversation.reasoningMessages,
        reasoningBytes: conversation.reasoningBytes,
        reasoningWithheld: conversation.reasoningWithheld,
        reminders: conversation.reminders.length,
      },
    };
  }
  const history = historyFromEvents(events, projection);
  const reasoning = history.filter(
    (message) => typeof message.reasoning_content === "string" && message.reasoning_content !== "",
  );
  return {
    initialHistory: history,
    event: {
      type: "history_rebuilt",
      surface,
      cause,
      exact,
      messageCount: history.length,
      reasoningMessages: reasoning.length,
      reasoningBytes: reasoning.reduce(
        (total, message) => total + Buffer.byteLength(message.reasoning_content ?? "", "utf8"),
        0,
      ),
      reasoningWithheld: 0,
      reminders: 0,
    },
  };
}
