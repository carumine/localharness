import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, DegenerateOutputError, validateConfig, type LocalHarnessConfig } from "@localharness/core";
import type {
  ChatRequest,
  LlamaCppClient,
  StreamEvent,
} from "@localharness/provider-llamacpp";
import { createGenerateFn, samplingFrom } from "../src/generate.js";

function configWith(overrides: Partial<LocalHarnessConfig["model"]> = {}): LocalHarnessConfig {
  return {
    ...structuredClone(DEFAULT_CONFIG),
    model: { ...structuredClone(DEFAULT_CONFIG.model), ...overrides },
  };
}

/**
 * Minimal stand-in that records the request and replays scripted events. It
 * honors the abort signal like a real transport, so the loop guard's own
 * kill switch reaches the generator under test.
 */
function fakeClient(events: StreamEvent[]): {
  client: LlamaCppClient;
  requests: ChatRequest[];
} {
  const requests: ChatRequest[] = [];
  const client = {
    async *streamChat(request: ChatRequest): AsyncGenerator<StreamEvent> {
      requests.push(request);
      for (const event of events) {
        if (request.signal?.aborted) throw new Error("aborted by signal");
        yield event;
      }
    },
  } as unknown as LlamaCppClient;
  return { client, requests };
}

const DONE: StreamEvent = {
  type: "done",
  turn: {
    message: { role: "assistant", content: "ok" },
    finishReason: "stop",
    metrics: { promptTokens: 12 },
  },
};

describe("samplingFrom", () => {
  it("forwards only temperature, reasoning effort and template kwargs", () => {
    const sampling = samplingFrom(
      configWith({
        temperature: 0.2,
        reasoningEffort: "high",
        chatTemplateKwargs: { clear_thinking: false },
      }),
    );

    expect(sampling).toEqual({
      temperature: 0.2,
      maxTokens: 8192,
      reasoningEffort: "high",
      chatTemplateKwargs: { clear_thinking: false },
    });
  });

  it("uses a minimal body and omits temperature when it is not configured", () => {
    expect(samplingFrom(configWith())).toEqual({ maxTokens: 8192 });
    expect(samplingFrom(configWith({ temperature: 0.4 }))).toEqual({
      temperature: 0.4,
      maxTokens: 8192,
    });
  });
});

describe("createGenerateFn", () => {
  it("sends only the remaining configured sampling parameters", async () => {
    const { client, requests } = fakeClient([DONE]);
    const config = configWith({
      temperature: 0.3,
      reasoningEffort: "none",
      chatTemplateKwargs: { clear_thinking: false },
    });

    await createGenerateFn(client, config)([], []);

    expect(requests[0]).toMatchObject({
      temperature: 0.3,
      maxTokens: 8192,
      reasoningEffort: "none",
      chatTemplateKwargs: { clear_thinking: false },
    });
    for (const field of ["topK", "topP", "repeatPenalty", "repeatLastN", "dryMultiplier", "preserveThinking"]) {
      expect(requests[0]).not.toHaveProperty(field);
    }
  });

  it("derives the output allowance from the window and retires the old leaf", () => {
    const config = validateConfig({
      model: { contextSize: 65_536, maxOutputTokens: 123 },
    });
    expect(config.retiredKeys).toEqual(["model.maxOutputTokens"]);
    expect(samplingFrom(config, config.model.contextSize).maxTokens).toBe(16_384);
    expect(samplingFrom(config).maxTokens).toBe(8_192);
    expect(samplingFrom(config, 196_608).maxTokens).toBe(32_768);
    expect(samplingFrom(config, 32_768).maxTokens).toBe(8_192);
    expect(
      samplingFrom(validateConfig({ model: { maxOutputTokens: 123 } })).maxTokens,
    ).toBe(8_192);
  });

  it("reads the current window on every request", async () => {
    const { client, requests } = fakeClient([DONE]);
    let contextSize: number | undefined = 65_536;
    const config = validateConfig({
      model: { contextSize: 196_608, maxOutputTokens: 123 },
    });
    const generate = createGenerateFn(client, config, { getContextSize: () => contextSize });

    await generate([], []);
    contextSize = 32_768;
    await generate([], []);
    contextSize = 196_608;
    await generate([], []);
    contextSize = undefined;
    await generate([], []);

    expect(requests.map((request) => request.maxTokens)).toEqual([16_384, 8_192, 32_768, 8_192]);
  });

  it("stamps the probed context size onto the returned metrics", async () => {
    const { client } = fakeClient([DONE]);

    const result = await createGenerateFn(client, configWith(), {
      getContextSize: () => 65_536,
    })([], []);

    expect(result.metrics).toEqual({ promptTokens: 12, contextSize: 65_536 });
    expect(result.finishReason).toBe("stop");
  });

  it("omits the seed unless a host asks for a reproducible generation", async () => {
    const { client: plain, requests: plainRequests } = fakeClient([DONE]);
    await createGenerateFn(plain, configWith())([], []);
    expect(plainRequests[0]).not.toHaveProperty("seed");

    const { client: seeded, requests: seededRequests } = fakeClient([DONE]);
    await createGenerateFn(seeded, configWith(), { seed: 4711 })([], []);
    expect(seededRequests[0]?.seed).toBe(4711);
  });

  it("delivers live events to the host but never the terminal done", async () => {
    const { client } = fakeClient([
      { type: "text_delta", text: "hello" },
      { type: "reasoning_delta", text: "thinking" },
      DONE,
    ]);
    const seen: string[] = [];

    await createGenerateFn(client, configWith(), {
      onStreamEvent: (event) => seen.push(event.type),
    })([], []);

    expect(seen).toEqual(["text_delta", "reasoning_delta"]);
  });

  it("fails loudly when a stream ends without a done event", async () => {
    const { client } = fakeClient([{ type: "text_delta", text: "truncated" }]);

    await expect(createGenerateFn(client, configWith())([], [])).rejects.toThrow(
      "stream ended without a done event",
    );
  });

  it("unmasks a degenerate loop abort into the error core stops a turn on", async () => {
    // The guard aborts its own stream once the text repeats verbatim; the
    // orchestrator must see a DegenerateOutputError, not a bare AbortError.
    const repeated = "the same sentence over and over. ".repeat(2);
    const { client } = fakeClient(
      Array.from({ length: 40 }, () => ({
        type: "text_delta" as const,
        text: repeated,
      })),
    );

    await expect(
      createGenerateFn(client, configWith())([], []),
    ).rejects.toBeInstanceOf(DegenerateOutputError);
  });
});
