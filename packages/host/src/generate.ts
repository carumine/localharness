/**
 * The provider-bound half of a host: one GenerateFn assembled from a validated
 * profile.
 *
 * Every LocalHarness host drives the same orchestrator, so the sampling
 * parameters, the degeneration circuit breaker and the "a stream must end with
 * a done event" rule belong in one place. Hand-copied per host they drift, and
 * a benchmark that silently generates under different sampling settings than
 * the CLI measures nothing.
 */

import {
  StreamLoopGuard,
  maxOutputTokensFor,
  type GenerateFn,
  type LocalHarnessConfig,
} from "@localharness/core";
import {
  ProviderError,
  type ChatRequest,
  type LlamaCppClient,
  type StreamEvent,
} from "@localharness/provider-llamacpp";
import { DEFAULT_PROBE_TIMEOUT_MS, modelReadiness, unreachableMessage } from "./probe.js";

/** Stream events a host may render; `done` is never delivered here. */
export type LiveStreamEvent = Exclude<StreamEvent, { type: "done" }>;

export interface GenerateHooks {
  /**
   * Live telemetry for the host UI, delivered for every event before the
   * terminal `done` — whose payload becomes the orchestrator's result instead.
   * Purely presentational: the transcript, not a renderer, records what
   * happened.
   */
  onStreamEvent?: (event: LiveStreamEvent) => void;
  /** Probed n_ctx, stamped onto every generation's metrics when known. */
  getContextSize?: () => number | undefined;
  /** Sampling RNG seed, for hosts that need reproducible generations. */
  seed?: number;
  /**
   * Every failure of a generation, before it is rethrown to the orchestrator.
   *
   * Purely observational: the turn still stops exactly as it did. It exists so
   * the support diagnostic report can name a transport failure — a 401, a dead
   * endpoint — from the error object itself, instead of every host parsing the
   * sentence the stop detail happened to be written in.
   */
  onProviderError?: (error: unknown) => void;
}

/**
 * Project a profile onto llama-server's sampling surface. Unset fields stay
 * unset so the server's launch flags keep authority over them.
 */
export function samplingFrom(
  config: LocalHarnessConfig,
  contextSize?: number,
): Pick<
  ChatRequest,
  | "temperature"
  | "maxTokens"
  | "topK"
  | "topP"
  | "repeatPenalty"
  | "repeatLastN"
  | "dryMultiplier"
  | "reasoningEffort"
  | "preserveThinking"
  | "chatTemplateKwargs"
> {
  const { model } = config;
  return {
    temperature: model.temperature,
    // The server's window, not the legacy profile number, sets the output
    // allowance. An unknown window uses the shared 8,192 default.
    maxTokens: maxOutputTokensFor(contextSize),
    topK: model.topK,
    topP: model.topP,
    repeatPenalty: model.repeatPenalty,
    repeatLastN: model.repeatLastN,
    dryMultiplier: model.dryMultiplier,
    reasoningEffort: model.reasoningEffort,
    preserveThinking: model.preserveThinking,
    ...(model.chatTemplateKwargs ? { chatTemplateKwargs: model.chatTemplateKwargs } : {}),
  };
}

/**
 * Build the streaming generation function the orchestrator calls once per
 * model turn. The text-channel circuit breaker is armed here because a
 * verbatim loop never proposes a tool call, so LoopBudget alone cannot stop it
 * (a model once repeated a planning block verbatim); its abort is unmasked
 * back into the
 * degeneration error the orchestrator knows how to stop a turn on.
 */
export function createGenerateFn(
  client: LlamaCppClient,
  config: LocalHarnessConfig,
  hooks: GenerateHooks = {},
): GenerateFn {
  const { onStreamEvent, getContextSize, seed, onProviderError } =
    hooks;
  const ensureListed = listedModelGate(client, config);
  return async (messages, tools, signal) => {
    try {
      await ensureListed?.(signal);
    } catch (error) {
      onProviderError?.(error);
      throw error;
    }
    const guard = config.agent.textLoopGuard ? new StreamLoopGuard() : undefined;
    // Read the window for every request: a probe or a profile switch may have
    // changed it since the previous generation.
    const contextSize = getContextSize === undefined ? config.model.contextSize : getContextSize();
    const stream = client.streamChat({
      messages,
      tools,
      ...samplingFrom(config, contextSize),
      ...(seed === undefined ? {} : { seed }),
      signal: guard ? guard.extendSignal(signal) : signal,
    });
    try {
      for await (const event of stream) {
        if (event.type === "done") {
          return {
            message: event.turn.message,
            finishReason: event.turn.finishReason,
            metrics: { ...event.turn.metrics, contextSize: getContextSize?.() },
          };
        }
        if (event.type === "text_delta") guard?.feed("content", event.text);
        else if (event.type === "reasoning_delta") {
          guard?.feed("reasoning", event.text);
        } else if (event.type === "tool_call_delta" && event.arguments) {
          guard?.feed("tool_arguments", event.arguments);
        }
        onStreamEvent?.(event);
      }
    } catch (error) {
      const unmasked = withUnreachableHint(guard ? guard.unmask(error) : error, config);
      if (isConnectionFailure(unmasked)) ensureListed?.forget();
      onProviderError?.(unmasked);
      throw unmasked;
    }
    throw new Error("stream ended without a done event");
  };
}

type ListedModelGate = ((signal?: AbortSignal) => Promise<void>) & { forget(): void };

/**
 * `model.requireListedModel`: before the first generation, and again after a
 * connection failure, the endpoint must list `model.model`. A server on the
 * same port started with another model would otherwise receive the
 * conversation; a refusal here sends nothing but `GET /models`.
 */
function listedModelGate(client: LlamaCppClient, config: LocalHarnessConfig): ListedModelGate | undefined {
  if (config.model.requireListedModel !== true) return undefined;
  let confirmed = false;
  const gate = (async (signal?: AbortSignal) => {
    if (confirmed) return;
    const budget = AbortSignal.timeout(DEFAULT_PROBE_TIMEOUT_MS);
    let ids: string[];
    try {
      ids = (await client.probeModel(signal ? AbortSignal.any([signal, budget]) : budget)).ids;
    } catch (error) {
      if (signal?.aborted) throw error;
      // HTTP answers (a 401 from a wrong key) are facts of their own.
      if (error instanceof ProviderError && error.status !== undefined) throw error;
      throw new ProviderError(unreachableMessage(config.model, error), undefined, "PROVIDER_NETWORK");
    }
    const readiness = modelReadiness(config.model, { ids });
    if (readiness.stop) {
      throw new ProviderError(
        `${readiness.message}; this profile requires it (model.requireListedModel), so nothing was sent`,
        undefined,
        "PROVIDER_MODEL_NOT_LISTED",
      );
    }
    confirmed = true;
  }) as ListedModelGate;
  gate.forget = () => {
    confirmed = false;
  };
  return gate;
}

function isConnectionFailure(error: unknown): boolean {
  return error instanceof ProviderError && (error.code === "PROVIDER_NETWORK" || error.code === "PROVIDER_STALLED");
}

/** A refused connection, worded with the profile's hint (where to start the server). */
function withUnreachableHint(error: unknown, config: LocalHarnessConfig): unknown {
  const hint = config.model.unreachableHint;
  if (!hint || !(error instanceof ProviderError) || error.code !== "PROVIDER_NETWORK") return error;
  if (error.message.includes(hint)) return error;
  return new ProviderError(`${error.message}. ${hint}`, error.status, error.code, error.contextOverflow);
}
