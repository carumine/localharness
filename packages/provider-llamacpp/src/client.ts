/**
 * Streaming client for the OpenAI-compatible API of a local llama-server.
 *
 * Transport only: it reports exactly what the server sent and never
 * interprets results as workspace state (that is the orchestrator's job).
 *
 * This file is the client surface; each endpoint lives in its own module and
 * takes the shared Transport: ./probe (capabilities) and ./chat (streaming
 * generation). Conversation
 * state deliberately stays in the orchestrator, which keeps this transport
 * reusable and prevents a reconnect from silently rewriting model history.
 */

import { streamChat } from "./chat.js";
import { probeModel, probeServer } from "./probe.js";
import { transportFor, type Transport } from "./transport.js";
import type {
  AssistantTurn,
  ChatRequest,
  LlamaCppClientOptions,
  ModelProbe,
  ServerProbe,
  StreamEvent,
} from "./types.js";
import { ProviderError } from "./transport.js";

export { ProviderError } from "./transport.js";
export * from "./types.js";

export class LlamaCppClient {
  private readonly transport: Transport;

  /** Endpoint identity is immutable for the life of the client. */
  constructor(options: LlamaCppClientOptions) {
    this.transport = transportFor(options);
  }

  /**
   * Ask the OpenAI-compatible endpoint which model ids it exposes. This is a
   * cheap liveness probe, not proof that a generation will fit in memory or
   * context; those failures remain explicit when the real request is made.
   */
  async probeModels(signal?: AbortSignal): Promise<string[]> {
    return (await this.probeModel(signal)).ids;
  }

  /** Model identity and multimodal support from one /models response. */
  probeModel(signal?: AbortSignal): Promise<ModelProbe> {
    return probeModel(this.transport, signal);
  }

  /**
   * Read llama-server's effective n_ctx from its native /props endpoint. The
   * value is advisory telemetry for the UI, so unsupported servers and network
   * failures return undefined instead of preventing an otherwise compatible
   * OpenAI chat connection.
   */
  async probeContextSize(signal?: AbortSignal): Promise<number | undefined> {
    return (await this.probeServer(signal)).contextSize;
  }

  /** Exact runtime properties from llama-server /props. */
  probeServer(signal?: AbortSignal): Promise<ServerProbe> {
    return probeServer(this.transport, signal);
  }

  /** Stream one generation, yielding deltas, telemetry and the final turn. */
  streamChat(request: ChatRequest): AsyncGenerator<StreamEvent> {
    return streamChat(this.transport, request);
  }

  /**
   * Collect one streamed turn without exposing intermediate deltas. Compound
   * host tools use this for focused editor generations that must finish before
   * any workspace mutation can be considered.
   */
  async completeChat(request: ChatRequest): Promise<AssistantTurn> {
    for await (const event of this.streamChat(request)) {
      if (event.type === "done") return event.turn;
    }
    throw new ProviderError(
      "POST /chat/completions stream ended without a done event",
      undefined,
      "PROVIDER_INVALID_RESPONSE",
    );
  }
}
