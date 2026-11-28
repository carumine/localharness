/**
 * Startup capability probe. What the server reports decides what the host may
 * do: an image sent to a text-only endpoint fails the whole turn with HTTP 500,
 * so `supportsImages` defaults to false everywhere until a probe says otherwise.
 */

import type { LocalHarnessConfig } from "@localharness/core";
import type { LlamaCppClient } from "@localharness/provider-llamacpp";

/** Both probes share one budget; a server that accepts but never answers must not hang startup. */
export const DEFAULT_PROBE_TIMEOUT_MS = 5_000;

export interface RuntimeProbe {
  /** Model ids exactly as the server reported them. */
  ids: string[];
  /** First id reduced to a readable name (llama-server reports a gguf path). */
  label: string;
  /** Effective n_ctx, or undefined on a server that does not expose /props. */
  contextSize?: number;
  supportsImages: boolean;
  /** Where the vision statement came from; unreported is not text-only proof. */
  visionSource: "props" | "models" | "unreported";
  /** Chat-template capability facts, absent on generic OpenAI endpoints. */
  supportsTools?: boolean;
  supportsToolCalls?: boolean;
  /** llama-server build string, when /props reports one. */
  buildInfo?: string;
  /** Digest of the chat template the server will apply, when reported. */
  chatTemplateFingerprint?: string;
}

/**
 * Ask one endpoint what it is. Failure is the caller's to present: a host
 * reports an honest offline state instead of synthesizing a model name or a
 * context size it never observed.
 */
export async function probeRuntime(
  client: LlamaCppClient,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
): Promise<RuntimeProbe> {
  const signal = AbortSignal.timeout(timeoutMs);
  const [model, server] = await Promise.all([
    client.probeModel(signal),
    client.probeServer(signal),
  ]);
  return {
    ids: model.ids,
    label: modelLabel(model.ids),
    contextSize: server.contextSize,
    supportsImages: server.supportsImages ?? model.supportsImages,
    visionSource:
      server.supportsImages !== undefined
        ? "props"
        : model.capabilitiesReported
          ? "models"
          : "unreported",
    ...(server.supportsTools !== undefined
      ? { supportsTools: server.supportsTools }
      : {}),
    ...(server.supportsToolCalls !== undefined
      ? { supportsToolCalls: server.supportsToolCalls }
      : {}),
    ...(server.buildInfo ? { buildInfo: server.buildInfo } : {}),
    ...(server.chatTemplateFingerprint
      ? { chatTemplateFingerprint: server.chatTemplateFingerprint }
      : {}),
  };
}

/**
 * Reconcile the profile's vision claim with what the endpoint reported.
 *
 * The probe is authoritative for llama-server, which answers /props with
 * `modalities.vision` and cannot be wrong about its own mmproj. It is silent,
 * not negative, for a remote OpenAI-compatible catalog: QwenCloud and friends
 * list ids without capability metadata and expose no /props at all, so
 * probing there can only ever conclude "text-only" — a conclusion about the
 * endpoint's API surface, not about the model.
 *
 * `model.supportsImages` is how the operator settles that. It wins outright,
 * in both directions, and it must survive a probe that never returned: a
 * connection error is evidence about the link, never about vision. Absent a
 * claim the probe decides, and absent both the answer is false, because an
 * image sent to a text-only server fails the whole turn with HTTP 500.
 */
export function imageSupport(
  declared: boolean | undefined,
  probed?: boolean,
): boolean {
  return declared ?? probed ?? false;
}

/**
 * Reconcile the profile's context window with what the endpoint reported.
 *
 * llama-server states its n_ctx and cannot be wrong about it. A remote
 * OpenAI-compatible endpoint states nothing, and a host that knows no window
 * can neither hand a context over nor stop before the provider refuses the
 * request. `model.contextSize` is the operator's statement for that case, and
 * like `model.supportsImages` it has to survive a probe that never returned.
 *
 * When both are known the smaller wins: a declared size above the server's is
 * a mistake the server would punish with truncation, and one below it is a
 * choice — to work within part of a large window — that is the profile's to
 * make.
 */
export function contextWindow(
  declared: number | undefined,
  probed?: number,
): number | undefined {
  const reported = probed !== undefined && probed > 0 ? probed : undefined;
  if (declared === undefined) return reported;
  return reported === undefined ? declared : Math.min(declared, reported);
}

/** Strip directories and the .gguf suffix so a UI can show a model, not a path. */
function modelLabel(ids: readonly string[]): string {
  const first = ids[0];
  if (first === undefined || first === "") return "no model id";
  return (first.split(/[\\/]/).pop() ?? first).replace(/\.gguf$/i, "");
}

/**
 * Whether the endpoint is ready for this profile: one answer for the startup
 * check, the status line and the gate before a generation.
 *
 * - `ready`: it answered and lists `model.model` (or the profile names none);
 * - `unreachable`: it did not answer within the probe budget;
 * - `different`: it answered and lists other models only;
 * - `unlisted`: it answered and lists nothing, so the name cannot be checked.
 *
 * `stop` is true when the profile asks for the listed model
 * (`model.requireListedModel`) and the endpoint does not prove it.
 */
export interface ModelReadiness {
  state: "ready" | "unreachable" | "different" | "unlisted";
  /** One sentence for a status line or an error, hint included. */
  message: string;
  stop: boolean;
}

type ReadinessModel = Pick<
  LocalHarnessConfig["model"],
  "apiBase" | "model" | "requireListedModel" | "unreachableHint"
>;

/** The readiness of an endpoint, from the ids it listed or from the error it gave. */
export function modelReadiness(
  model: ReadinessModel,
  outcome: { ids: readonly string[] } | { error: unknown },
): ModelReadiness {
  const required = model.requireListedModel === true;
  if ("error" in outcome) {
    return { state: "unreachable", message: unreachableMessage(model, outcome.error), stop: required };
  }
  const { ids } = outcome;
  if (model.model === undefined || ids.includes(model.model)) {
    return { state: "ready", message: `${model.model ?? modelLabel(ids)} ready`, stop: false };
  }
  if (ids.length === 0) {
    return {
      state: "unlisted",
      message: `the server at ${model.apiBase} lists no model, so "${model.model}" cannot be confirmed`,
      stop: required,
    };
  }
  const shown = ids.slice(0, 3).map((id) => `"${id}"`).join(", ") + (ids.length > 3 ? ", ..." : "");
  return {
    state: "different",
    message: `the server at ${model.apiBase} serves ${shown}, not "${model.model}"`,
    stop: required,
  };
}

/** The endpoint did not answer: the fact, then the profile's hint (where to start it). */
export function unreachableMessage(model: Pick<ReadinessModel, "apiBase" | "unreachableHint">, error: unknown): string {
  const why = errorText(error);
  const fact = `the model server at ${model.apiBase} did not answer${why ? ` (${why})` : ""}`;
  return model.unreachableHint ? `${fact}. ${model.unreachableHint}` : fact;
}

function errorText(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") return "no answer within the probe time";
    const cause = (error as { cause?: { code?: unknown } }).cause;
    const code = typeof cause?.code === "string" ? cause.code : undefined;
    return code ? `${error.message}: ${code}` : error.message;
  }
  return error === undefined ? "" : String(error);
}
