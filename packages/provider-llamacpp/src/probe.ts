/**
 * Capability probes. Absence of evidence is treated as absence of the
 * capability: an unreported vision projector means text-only, because sending
 * an image optimistically makes llama-server reject the whole turn with HTTP
 * 500. Probe failures never prevent an otherwise usable chat connection.
 */

import { createHash } from "node:crypto";
import { boundedErrorBody, ProviderError, type Transport } from "./transport.js";
import type { ModelProbe, ServerProbe } from "./types.js";

/**
 * Read model identity and multimodal support from one /models response.
 * Recent llama-server builds expose `models[].capabilities` while the
 * multi-model server also exposes `data[].architecture.input_modalities`.
 * Absence is treated as text-only: sending an image optimistically makes
 * llama-server reject the entire turn with HTTP 500 when no mmproj is loaded.
 */
export async function probeModel(
  transport: Transport,
  signal?: AbortSignal,
): Promise<ModelProbe> {
  const response = await fetch(`${transport.apiBase}/models`, {
    headers: transport.headers(),
    signal: signal ?? null,
  });
  if (!response.ok) {
    throw new ProviderError(
      `GET /models failed: ${response.status} ${await boundedErrorBody(response, "GET /models")}`,
      response.status,
    );
  }
  const body = (await response.json()) as {
    models?: Array<{ capabilities?: unknown }>;
    data?: Array<{
      id: string;
      architecture?: { input_modalities?: unknown };
    }>;
  };
  const capabilitiesReported =
    (body.models ?? []).some((model) => Array.isArray(model.capabilities)) ||
    (body.data ?? []).some((model) =>
      Array.isArray(model.architecture?.input_modalities),
    );
  const supportsImages =
    (body.models ?? []).some(
      (model) =>
        Array.isArray(model.capabilities) &&
        model.capabilities.includes("multimodal"),
    ) ||
    (body.data ?? []).some(
      (model) =>
        Array.isArray(model.architecture?.input_modalities) &&
        model.architecture.input_modalities.includes("image"),
    );
  return {
    ids: (body.data ?? []).map((model) => model.id),
    supportsImages,
    capabilitiesReported,
  };
}

/**
 * Read exact runtime properties from llama-server /props. In particular,
 * `modalities.vision` distinguishes an image projector from an audio-only
 * mmproj, both of which are described only as `multimodal` by /models.
 */
export async function probeServer(
  transport: Transport,
  signal?: AbortSignal,
): Promise<ServerProbe> {
  const base = transport.nativeBase;
  try {
    const response = await fetch(`${base}/props`, {
      headers: transport.headers(),
      signal: signal ?? null,
    });
    if (!response.ok) return {};
    const body = (await response.json()) as {
      default_generation_settings?: { n_ctx?: number };
      n_ctx?: number;
      total_slots?: number;
      modalities?: { vision?: unknown };
      chat_template_caps?: {
        supports_tools?: unknown;
        supports_tool_calls?: unknown;
      };
      build_info?: unknown;
      chat_template?: unknown;
    };
    // A top-level context can be shared across slots; do not invent a slot size.
    const fallbackContext = body.total_slots === undefined || body.total_slots === 1
      ? body.n_ctx : undefined;
    const contextSize = [body.default_generation_settings?.n_ctx, fallbackContext]
      .find((value) => typeof value === "number" && Number.isSafeInteger(value) && value > 0);
    return {
      contextSize,
      ...(typeof body.modalities?.vision === "boolean"
        ? { supportsImages: body.modalities.vision }
        : {}),
      ...(typeof body.chat_template_caps?.supports_tools === "boolean"
        ? { supportsTools: body.chat_template_caps.supports_tools }
        : {}),
      ...(typeof body.chat_template_caps?.supports_tool_calls === "boolean"
        ? { supportsToolCalls: body.chat_template_caps.supports_tool_calls }
        : {}),
      ...(typeof body.build_info === "string" && body.build_info !== ""
        ? { buildInfo: body.build_info }
        : {}),
      ...(typeof body.chat_template === "string" && body.chat_template !== ""
        ? {
            chatTemplateFingerprint: createHash("sha256")
              .update(body.chat_template)
              .digest("hex")
              .slice(0, 16),
          }
        : {}),
    };
  } catch {
    return {};
  }
}
