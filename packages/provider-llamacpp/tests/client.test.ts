/**
 * Live llama-server telemetry contract: request exact per-token timings and
 * surface prompt/decode progress without weakening the final done event.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { LlamaCppClient, type ProviderError } from "../src/client.js";

function sseResponse(events: unknown[]): Response {
  const encoder = new TextEncoder();
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") +
    "data: [DONE]\n\n";
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(body));
        controller.close();
      },
    }),
    { status: 200 },
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("LlamaCppClient model probe", () => {
  // A server started with --api-key answers /models and /props with 401 to a
  // probe without the key (found in a review): the probes carry it.
  it("sends the API key to both probes", async () => {
    const seen: Array<{ url: string; authorization: string | null }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      seen.push({ url: String(url), authorization: new Headers(init?.headers).get("authorization") });
      return new Response(JSON.stringify({ data: [{ id: "coder-model" }], n_ctx: 8192 }));
    }));
    const client = new LlamaCppClient({ apiBase: "http://127.0.0.1:8081/v1", apiKey: "test-key" });
    await client.probeModel();
    await client.probeServer();
    expect(seen).toEqual([
      { url: "http://127.0.0.1:8081/v1/models", authorization: "Bearer test-key" },
      { url: "http://127.0.0.1:8081/props", authorization: "Bearer test-key" },
    ]);
  });

  it("reads the ik props context fallback without guessing unreported capabilities", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      default_generation_settings: {}, n_ctx: 32768,
      chat_template_caps: { supports_tools: true },
    }))));
    const client = new LlamaCppClient({ apiBase: "http://127.0.0.1:8099/v1" });
    await expect(client.probeServer()).resolves.toEqual({
      contextSize: 32768, supportsTools: true,
    });
  });

  it("prefers the per-slot context to the top-level context", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      default_generation_settings: { n_ctx: 8192 }, n_ctx: 32768,
    }))));
    const client = new LlamaCppClient({ apiBase: "http://127.0.0.1:8099/v1" });
    await expect(client.probeServer()).resolves.toEqual({ contextSize: 8192 });
  });

  it("does not treat a shared context as the per-slot budget", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      n_ctx: 32768, total_slots: 4,
    }))));
    const client = new LlamaCppClient({ apiBase: "http://127.0.0.1:8099/v1" });
    expect((await client.probeServer()).contextSize).toBeUndefined();
  });

  it("does not publish invalid context sizes", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      default_generation_settings: { n_ctx: -1 }, n_ctx: "32768",
    }))));
    const client = new LlamaCppClient({ apiBase: "http://127.0.0.1:8099/v1" });
    expect((await client.probeServer()).contextSize).toBeUndefined();
  });
  it("detects image support from a loaded llama-server mmproj", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            models: [{ capabilities: ["completion", "multimodal"] }],
            data: [{ id: "gemma-vision" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );
    const client = new LlamaCppClient({ apiBase: "http://127.0.0.1:8080/v1" });

    await expect(client.probeModel()).resolves.toEqual({
      ids: ["gemma-vision"],
      supportsImages: true,
      capabilitiesReported: true,
    });
  });

  it("treats a 64k server without mmproj as text-only", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            models: [{ capabilities: ["completion"] }],
            data: [{ id: "gemma-64k", meta: { n_ctx: 65_536 } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );
    const client = new LlamaCppClient({ apiBase: "http://127.0.0.1:8080/v1" });

    await expect(client.probeModel()).resolves.toEqual({
      ids: ["gemma-64k"],
      supportsImages: false,
      capabilitiesReported: true,
    });
  });

  it("also understands multi-model architecture modalities", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            data: [
              {
                id: "vision-worker",
                architecture: { input_modalities: ["text", "image"] },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );
    const client = new LlamaCppClient({ apiBase: "http://127.0.0.1:8080/v1" });

    await expect(client.probeModel()).resolves.toMatchObject({
      supportsImages: true,
    });
  });

  it("uses /props to distinguish vision from an audio-only mmproj", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            default_generation_settings: { n_ctx: 8192 },
            modalities: { vision: false, audio: true },
            chat_template_caps: {
              supports_tools: true,
              supports_tool_calls: false,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );
    const client = new LlamaCppClient({ apiBase: "http://127.0.0.1:8080/v1" });

    await expect(client.probeServer()).resolves.toEqual({
      contextSize: 8192,
      supportsImages: false,
      supportsTools: true,
      supportsToolCalls: false,
    });
  });
});
describe("LlamaCppClient live metrics", () => {
  it("includes waiting for HTTP headers in first-token and elapsed time", async () => {
    let now = 100;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    vi.stubGlobal("fetch", vi.fn(async () => {
      now = 1300;
      return sseResponse([{ choices: [{ delta: { content: "OK" }, finish_reason: "stop" }] }]);
    }));
    const client = new LlamaCppClient({ apiBase: "http://127.0.0.1:8099/v1" });
    const turn = await client.completeChat({ messages: [] });
    expect(turn.metrics).toMatchObject({ firstTokenMs: 1200, elapsedMs: 1200 });
    expect(turn.message.content).toBe("OK");
  });

  it("keeps ik usage cache counts when usage arrives after the last timed delta", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => sseResponse([
      { choices: [{ delta: { content: "OK" }, finish_reason: "stop" }],
        timings: { prompt_n: 20, predicted_n: 1, predicted_per_second: 11.8 } },
      { choices: [], usage: { prompt_tokens: 500, completion_tokens: 1,
        total_tokens: 501, prompt_tokens_details: { cached_tokens: 480 } } },
    ])));
    const client = new LlamaCppClient({ apiBase: "http://127.0.0.1:8099/v1" });
    const turn = await client.completeChat({ messages: [] });
    expect(turn.metrics).toMatchObject({
      cachedPromptTokens: 480, processedPromptTokens: 20, promptTokens: 500,
      completionTokens: 1, tokensPerSecond: 11.8,
    });
    expect(turn.usage?.prompt_tokens_details?.cached_tokens).toBe(480);
  });

  it.each(["low", "medium", "high", "xhigh", "none"] as const)(
    "forwards %s to both native reasoning and the compatible template settings",
    async (effort) => {
      let body: Record<string, unknown> | undefined;
      vi.stubGlobal("fetch", vi.fn(async (_url, init?: RequestInit) => {
        body = JSON.parse(String(init?.body));
        return sseResponse([{ choices: [{ delta: { content: "OK" }, finish_reason: "stop" }] }]);
      }));
      const client = new LlamaCppClient({ apiBase: "http://127.0.0.1:8099/v1" });
      await client.completeChat({ messages: [], reasoningEffort: effort });
      expect(body).toMatchObject({ reasoning_effort: effort,
        chat_template_kwargs: {
          ...(effort === "none" ? { enable_thinking: false } : { reasoning_effort: effort }) } });
      expect(body).not.toHaveProperty("preserve_thinking");
      if (effort === "none") {
        expect(body?.chat_template_kwargs).not.toHaveProperty("reasoning_effort");
      }
    },
  );

  // GLM-5.x reads `reasoning_effort` as low, high, or — for anything else,
  // "medium" and "xhigh" included — max, and clears old reasoning under a
  // variable of its own. A profile names what its template reads.
  it("sends the profile's template variables only as chat_template_kwargs, over the derived ones", async () => {
    let body: Record<string, unknown> | undefined;
    vi.stubGlobal("fetch", vi.fn(async (_url, init?: RequestInit) => {
      body = JSON.parse(String(init?.body));
      return sseResponse([{ choices: [{ delta: { content: "OK" }, finish_reason: "stop" }] }]);
    }));
    const client = new LlamaCppClient({ apiBase: "http://127.0.0.1:8099/v1" });
    await client.completeChat({
      messages: [],
      reasoningEffort: "medium",
      chatTemplateKwargs: { reasoning_effort: "high", clear_thinking: false, budget: 2048 },
    });
    expect(body?.chat_template_kwargs).toEqual({
      reasoning_effort: "high",
      clear_thinking: false,
      budget: 2048,
    });
    // The OpenAI-style field keeps the value OpenAI-compatible servers know.
    expect(body?.reasoning_effort).toBe("medium");
    expect(body).not.toHaveProperty("clear_thinking");

    await client.completeChat({ messages: [], chatTemplateKwargs: { reasoning_effort: "low" } });
    expect(body?.chat_template_kwargs).toEqual({ reasoning_effort: "low" });
    expect(body).not.toHaveProperty("reasoning_effort");
  });

  it("omits template overrides when no reasoning options were requested", async () => {
    let body: Record<string, unknown> | undefined;
    vi.stubGlobal("fetch", vi.fn(async (_url, init?: RequestInit) => {
      body = JSON.parse(String(init?.body));
      return sseResponse([{ choices: [{ delta: { content: "OK" }, finish_reason: "stop" }] }]);
    }));
    await new LlamaCppClient({ apiBase: "http://127.0.0.1:8099/v1" }).completeChat({ messages: [] });
    expect(body).not.toHaveProperty("chat_template_kwargs");
    expect(body).not.toHaveProperty("reasoning_effort");
  });
  it("requests and emits prompt progress plus exact intermediate timings", async () => {
    let requestBody: Record<string, unknown> | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        requestBody = JSON.parse(String(init?.body));
        return sseResponse([
          { prompt_progress: { total: 100, cache: 60, processed: 80, time_ms: 25 } },
          {
            choices: [{ delta: { content: "Hi" }, finish_reason: null }],
            timings: {
              cache_n: 60,
              prompt_n: 40,
              prompt_per_second: 800,
              predicted_n: 1,
              predicted_per_second: 20,
            },
          },
          {
            choices: [{ delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 100, completion_tokens: 2, total_tokens: 102 },
            timings: {
              cache_n: 60,
              prompt_n: 40,
              prompt_per_second: 800,
              predicted_n: 2,
              predicted_per_second: 25,
            },
          },
        ]);
      }),
    );

    const client = new LlamaCppClient({ apiBase: "http://127.0.0.1:8080/v1" });
    const events = [];
    for await (const event of client.streamChat({ messages: [], seed: 7 })) events.push(event);

    expect(requestBody).toMatchObject({
      stream: true,
      timings_per_token: true,
      return_progress: true,
      seed: 7,
    });
    expect(events.map((event) => event.type)).toEqual([
      "prompt_progress",
      "generation_progress",
      "text_delta",
      "generation_progress",
      "done",
    ]);
    expect(events[0]).toMatchObject({
      type: "prompt_progress",
      progress: { total: 100, cached: 60, processed: 80, elapsedMs: 25 },
    });
    expect(events[1]).toMatchObject({
      type: "generation_progress",
      metrics: { promptTokens: 100, completionTokens: 1, totalTokens: 101, tokensPerSecond: 20 },
    });
    expect(events.at(-1)).toMatchObject({
      type: "done",
      turn: { metrics: { totalTokens: 102, tokensPerSecond: 25 } },
    });
  });

  it("forwards reasoning_effort only when the caller sets it", async () => {
    let requestBody: Record<string, unknown> | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        requestBody = JSON.parse(String(init?.body));
        return sseResponse([{ choices: [{ delta: { content: "Hi" }, finish_reason: "stop" }] }]);
      }),
    );
    const client = new LlamaCppClient({ apiBase: "http://127.0.0.1:8080/v1" });

    for await (const _ of client.streamChat({ messages: [], reasoningEffort: "none" }));
    expect(requestBody).toMatchObject({ reasoning_effort: "none" });

    // Omitted, not null: an absent field leaves the server's launch-time
    // reasoning setting authoritative.
    for await (const _ of client.streamChat({ messages: [] }));
    expect(requestBody).not.toHaveProperty("reasoning_effort");
  });

  it("forwards prior reasoning in chat history", async () => {
    let requestBody: Record<string, unknown> | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        requestBody = JSON.parse(String(init?.body));
        return sseResponse([{ choices: [{ delta: { content: "Hi" }, finish_reason: "stop" }] }]);
      }),
    );
    const client = new LlamaCppClient({ apiBase: "http://127.0.0.1:8080/v1" });
    const messages = [
      { role: "assistant" as const, content: "done", reasoning_content: "past reasoning" },
    ];

    for await (const _ of client.streamChat({ messages }));
    expect(requestBody?.messages).toEqual(messages);
  });

  it("forwards reasoning effort and explicit template kwargs", async () => {
    let requestBody: Record<string, unknown> | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        requestBody = JSON.parse(String(init?.body));
        return sseResponse([
          { choices: [{ delta: { reasoning_content: "think" } }] },
          { choices: [{ delta: { content: "done" }, finish_reason: "stop" }] },
        ]);
      }),
    );
    const client = new LlamaCppClient({ apiBase: "https://qwen.example/v1" });
    let finalMessage: unknown;
    for await (const event of client.streamChat({
      messages: [],
      reasoningEffort: "medium",
      chatTemplateKwargs: { clear_thinking: false },
    })) {
      if (event.type === "done") finalMessage = event.turn.message;
    }
    expect(requestBody).toMatchObject({
      reasoning_effort: "medium",
      chat_template_kwargs: {
        reasoning_effort: "medium",
        clear_thinking: false,
      },
    });
    expect(requestBody).not.toHaveProperty("preserve_thinking");
    expect(finalMessage).toMatchObject({
      role: "assistant",
      content: "done",
      reasoning_content: "think",
    });
  });

  it("classifies malformed tool-call responses for host recovery", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            error: {
              message:
                "Failed to parse tool call arguments as JSON: invalid string: missing closing quote",
            },
          }),
          { status: 500 },
        ),
      ),
    );
    const client = new LlamaCppClient({ apiBase: "http://127.0.0.1:8080/v1" });

    await expect(client.completeChat({ messages: [] })).rejects.toMatchObject({
      name: "ProviderError",
      code: "PROVIDER_MALFORMED_TOOL_CALL",
      status: 500,
    } satisfies Partial<ProviderError>);
  });

  it("keeps the classification prefix of an oversized provider error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            error: {
              message:
                `Failed to parse tool call arguments as JSON: ${"x".repeat(32_000)}`,
            },
          }),
          { status: 500 },
        ),
      ),
    );
    const client = new LlamaCppClient({ apiBase: "http://127.0.0.1:8080/v1" });

    await expect(client.completeChat({ messages: [] })).rejects.toMatchObject({
      name: "ProviderError",
      code: "PROVIDER_MALFORMED_TOOL_CALL",
      status: 500,
      message: expect.stringContaining("[error body truncated]"),
    } satisfies Partial<ProviderError>);
  });

  it("classifies a provider context-window rejection separately", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            error: {
              code: 400,
              type: "exceed_context_size_error",
              message:
                "request (140605 tokens) exceeds the available context size (131072 tokens)",
              n_prompt_tokens: 140605,
              n_ctx: 131072,
            },
          }),
          { status: 400 },
        ),
      ),
    );
    const client = new LlamaCppClient({ apiBase: "http://127.0.0.1:8080/v1" });

    await expect(client.completeChat({ messages: [] })).rejects.toMatchObject({
      name: "ProviderError",
      code: "PROVIDER_CONTEXT_EXCEEDED",
      status: 400,
      // The provider's own count of the request and of its window.
      contextOverflow: { promptTokens: 140605, contextSize: 131072 },
    } satisfies Partial<ProviderError>);
  });

  it("reports no numbers for a context rejection that states none", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({ error: { message: "context window exceeded: the input is too long" } }),
          { status: 400 },
        ),
      ),
    );
    const client = new LlamaCppClient({ apiBase: "http://127.0.0.1:8080/v1" });

    const error = await client.completeChat({ messages: [] }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "PROVIDER_CONTEXT_EXCEEDED" });
    expect((error as ProviderError).contextOverflow).toBeUndefined();
  });
});

/** A stream that delivers one event and then fails the way undici does. */
function failingStream(error: unknown): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode('data: {"choices":[{"delta":{"content":"par"}}]}\n\n'),
        );
        controller.error(error);
      },
    }),
    { status: 200 },
  );
}

describe("LlamaCppClient connection failures", () => {
  it("names a refused connection PROVIDER_NETWORK", async () => {
    const cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:8080"), {
      code: "ECONNREFUSED",
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed", { cause });
      }),
    );
    const client = new LlamaCppClient({ apiBase: "http://127.0.0.1:8080/v1" });

    const failure = await client.completeChat({ messages: [] }).catch((error) => error);
    expect(failure).toMatchObject({
      name: "ProviderError",
      code: "PROVIDER_NETWORK",
    } satisfies Partial<ProviderError>);
    expect(String(failure.message)).toContain("ECONNREFUSED");
  });

  it("names a socket that died mid-stream PROVIDER_NETWORK", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        failingStream(new TypeError("terminated", { cause: { code: "UND_ERR_SOCKET" } })),
      ),
    );
    const client = new LlamaCppClient({ apiBase: "http://127.0.0.1:8080/v1" });

    await expect(client.completeChat({ messages: [] })).rejects.toMatchObject({
      name: "ProviderError",
      code: "PROVIDER_NETWORK",
    } satisfies Partial<ProviderError>);
  });

  it("names a stream undici gave up on for silence PROVIDER_STALLED", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        failingStream(
          new TypeError("terminated", { cause: { code: "UND_ERR_BODY_TIMEOUT" } }),
        ),
      ),
    );
    const client = new LlamaCppClient({ apiBase: "http://127.0.0.1:8080/v1" });

    await expect(client.completeChat({ messages: [] })).rejects.toMatchObject({
      name: "ProviderError",
      code: "PROVIDER_STALLED",
    } satisfies Partial<ProviderError>);
  });

  it("leaves the caller's own abort untouched", async () => {
    const controller = new AbortController();
    const stop = new Error("user stop");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        controller.abort(stop);
        throw stop;
      }),
    );
    const client = new LlamaCppClient({ apiBase: "http://127.0.0.1:8080/v1" });

    await expect(
      client.completeChat({ messages: [], signal: controller.signal }),
    ).rejects.toBe(stop);
  });
});
