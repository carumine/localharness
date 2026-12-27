/**
 * Switching a chat between a local llama-server profile and a remote endpoint,
 * in both directions, against a stubbed HTTP layer.
 *
 * Everything asserted here is observed, not assumed: each test drives the real
 * `LlamaCppClient` through `fetch` and reads what actually went over the wire
 * or came back from it. The three things that break when a profile changes are
 * the capability probe (a remote endpoint has no `/props`), the sampling
 * vocabulary (llama.cpp extensions the previous profile set must not survive
 * the switch), and what the host does when the server refuses a field it does
 * not know.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG, type LocalHarnessConfig } from "@localharness/core";
import { LlamaCppClient, ProviderError } from "@localharness/provider-llamacpp";
import { createGenerateFn, samplingFrom } from "../src/generate.js";
import { contextWindow, imageSupport, probeRuntime } from "../src/probe.js";

function profile(model: Partial<LocalHarnessConfig["model"]>): LocalHarnessConfig {
  return {
    ...structuredClone(DEFAULT_CONFIG),
    model: { ...structuredClone(DEFAULT_CONFIG.model), ...model },
  };
}

/** A local llama-server: gguf model id, and a native /props beside /v1. */
const LOCAL = profile({
  apiBase: "http://127.0.0.1:8080/v1",
  model: "qwen",
  temperature: 0.2,
  reasoningEffort: "medium",
  chatTemplateKwargs: { clear_thinking: false },
});

/** A remote OpenAI-compatible endpoint: no /props and no template overrides. */
const REMOTE = profile({
  apiBase: "https://api.example.test/v1",
  model: "remote-model",
  temperature: 0.7,
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** One SSE stream shaped like llama-server's, ending with the usage chunk. */
function sse(chunks: unknown[]): Response {
  const body = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}`).join("\n\n")}\n\ndata: [DONE]\n\n`;
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

const TEXT_CHUNK = {
  choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
};

interface Routes {
  models?: unknown;
  props?: unknown;
  propsStatus?: number;
  chat?: Response | (() => Response);
}

/** Route by URL so one stub can serve /models, /props and /chat/completions. */
function stubFetch(routes: Routes): { bodies: Record<string, unknown>[] } {
  const bodies: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/models")) return json(routes.models ?? { data: [] });
    if (url.endsWith("/props")) {
      return routes.propsStatus !== undefined && routes.propsStatus !== 200
        ? new Response("not found", { status: routes.propsStatus })
        : json(routes.props ?? {});
    }
    if (url.endsWith("/chat/completions")) {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const chat = routes.chat ?? sse([TEXT_CHUNK]);
      return typeof chat === "function" ? chat() : chat;
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
  return { bodies };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("local -> remote", () => {
  it("loses the probed context window instead of carrying the old one over", async () => {
    stubFetch({
      models: { data: [{ id: "/models/qwen3-30b.gguf" }] },
      props: {
        default_generation_settings: { n_ctx: 65_536 },
        build_info: "b9787-1a2b3c4",
        chat_template: "{{ messages }}",
        chat_template_caps: {
          supports_tools: true,
          supports_tool_calls: true,
        },
      },
    });
    const local = await probeRuntime(new LlamaCppClient({ apiBase: LOCAL.model.apiBase }));
    expect(local.contextSize).toBe(65_536);
    expect(local.buildInfo).toBe("b9787-1a2b3c4");
    expect(local.chatTemplateFingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(local.supportsTools).toBe(true);
    expect(local.supportsToolCalls).toBe(true);
    expect(local.visionSource).toBe("unreported");
    expect(local.label).toBe("qwen3-30b");

    // The remote endpoint answers /models and nothing else.
    vi.unstubAllGlobals();
    stubFetch({ models: { data: [{ id: "remote-model" }] }, propsStatus: 404 });
    const remote = await probeRuntime(
      new LlamaCppClient({ apiBase: REMOTE.model.apiBase }),
    );

    expect(remote.contextSize).toBeUndefined();
    expect(remote.buildInfo).toBeUndefined();
    expect(remote.chatTemplateFingerprint).toBeUndefined();
    expect(remote.label).toBe("remote-model");
    expect(remote.visionSource).toBe("unreported");
    // No probe, no claim: the host must not invent a window it never observed.
    expect(remote.supportsImages).toBe(false);
  });

  describe("the profile's declaration, when the probe does not know", () => {
    it("decides: on a remote it is the only source there is", () => {
      // The remote lists the ids and nothing else: the probe can only
      // conclude "text-only", which is a statement about its API, not about
      // the model.
      expect(imageSupport(true, false)).toBe(true);
      expect(imageSupport(false, true)).toBe(false);
    });

    it("defers to the probe when the profile declares nothing", () => {
      expect(imageSupport(undefined, true)).toBe(true);
      expect(imageSupport(undefined, false)).toBe(false);
    });

    it("survives a probe that never came back", () => {
      // A connection error is evidence about the link, never about vision:
      // without this, pasting an image would stay forbidden after a single
      // failed /models.
      expect(imageSupport(true)).toBe(true);
      expect(imageSupport(undefined)).toBe(false);
    });
  });

  // A remote profile with the context handoff enabled used to run
  // prompts of 650,000 tokens and never hand one over: the endpoint reports
  // no window, and the host had no other way to learn one.
  describe("the profile's context window", () => {
    it("is the only source on an endpoint that reports none", () => {
      expect(contextWindow(262_144)).toBe(262_144);
      expect(contextWindow(262_144, undefined)).toBe(262_144);
      // llama-server answers 0 while no slot is loaded: not a window.
      expect(contextWindow(262_144, 0)).toBe(262_144);
    });

    it("defers to the probe when the profile declares nothing", () => {
      expect(contextWindow(undefined, 32_768)).toBe(32_768);
      expect(contextWindow(undefined)).toBeUndefined();
      expect(contextWindow(undefined, 0)).toBeUndefined();
    });

    it("takes the smaller when both are known", () => {
      // Above the server's own n_ctx the declaration is a mistake.
      expect(contextWindow(131_072, 32_768)).toBe(32_768);
      // Below it, a choice: work within part of a large window.
      expect(contextWindow(65_536, 262_144)).toBe(65_536);
    });
  });

  it("stamps no context size on a generation whose server never reported one", async () => {
    stubFetch({ models: { data: [{ id: "remote-model" }] }, propsStatus: 404 });
    const client = new LlamaCppClient({ apiBase: REMOTE.model.apiBase });
    const probe = await probeRuntime(client);
    const generate = createGenerateFn(client, REMOTE, {
      getContextSize: () => probe.contextSize,
    });

    const result = await generate([{ role: "user", content: "hi" }], []);

    // The orchestrator's context guard needs BOTH usage and n_ctx; without the
    // second it does nothing at all, which is the honest behaviour.
    expect(result.metrics?.contextSize).toBeUndefined();
    expect(result.metrics?.promptTokens).toBe(10);
  });

  it("does not carry sampling or template fields across the switch", async () => {
    const { bodies } = stubFetch({ models: { data: [] } });
    const client = new LlamaCppClient({
      apiBase: REMOTE.model.apiBase,
      model: REMOTE.model.model,
    });

    await createGenerateFn(client, REMOTE)([{ role: "user", content: "hi" }], []);

    const body = bodies[0]!;
    expect(body.temperature).toBe(0.7);
    // Unset in this profile means absent on the wire: nothing of the previous
    // profile survives the switch, and the server's own defaults keep
    // authority over what the profile does not name.
    for (const field of [
      "reasoning_effort",
      "chat_template_kwargs",
      "top_k",
      "top_p",
      "repeat_penalty",
      "repeat_last_n",
      "dry_multiplier",
      "preserve_thinking",
    ]) {
      expect(body[field], field).toBeUndefined();
    }
  });
});

describe("remote -> local", () => {
  it("sends only the local profile's remaining fields", async () => {
    const { bodies } = stubFetch({ models: { data: [] } });

    const client = new LlamaCppClient({
      apiBase: LOCAL.model.apiBase,
      model: LOCAL.model.model,
    });
    await createGenerateFn(client, LOCAL)([{ role: "user", content: "hi" }], []);

    const body = bodies[0]!;
    expect(body.temperature).toBe(0.2);
    expect(body.reasoning_effort).toBe("medium");
    expect(body.chat_template_kwargs).toEqual({
      reasoning_effort: "medium",
      clear_thinking: false,
    });
    // The removed llama.cpp vocabulary is absent in both directions.
    for (const field of ["top_k", "top_p", "repeat_penalty", "repeat_last_n", "dry_multiplier", "preserve_thinking"]) {
      expect(body[field]).toBeUndefined();
    }
  });

  it("keeps the remaining sampling surfaces disjoint where the profiles disagree", () => {
    const local = samplingFrom(LOCAL);
    const remote = samplingFrom(REMOTE);
    expect(local.temperature).toBe(0.2);
    expect(remote.temperature).toBe(0.7);
    expect(local.reasoningEffort).toBe("medium");
    expect(remote.reasoningEffort).toBeUndefined();
    for (const field of ["topK", "topP", "repeatPenalty", "repeatLastN", "dryMultiplier", "preserveThinking"]) {
      expect(local).not.toHaveProperty(field);
      expect(remote).not.toHaveProperty(field);
    }
  });
});

describe("a server that refuses a field", () => {
  it("reports the refusal with its status and body, and changes nothing quietly", async () => {
    stubFetch({
      models: { data: [] },
      chat: () =>
        new Response(
          JSON.stringify({ error: { message: "Unrecognized request argument: temperature" } }),
          { status: 400 },
        ),
    });

    const client = new LlamaCppClient({ apiBase: LOCAL.model.apiBase });
    const failure = await createGenerateFn(client, LOCAL)(
      [{ role: "user", content: "hi" }],
      [],
    ).catch((error: unknown) => error);

    // Honest degradation is a reported failure, not a silent retry with the
    // field removed: dropping it would generate under sampling settings the
    // profile never asked for, and nothing downstream would know.
    expect(failure).toBeInstanceOf(ProviderError);
    expect((failure as ProviderError).status).toBe(400);
    expect((failure as ProviderError).code).toBe("PROVIDER_ERROR");
    expect((failure as Error).message).toContain("temperature");
  });

  it("survives a /props that answers with something other than JSON", async () => {
    vi.stubGlobal("fetch", async (input: string) => {
      const url = String(input);
      if (url.endsWith("/models")) return json({ data: [{ id: "remote-model" }] });
      if (url.endsWith("/props")) {
        return new Response("<html>proxy error</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const probe = await probeRuntime(
      new LlamaCppClient({ apiBase: REMOTE.model.apiBase }),
    );

    expect(probe.contextSize).toBeUndefined();
    expect(probe.label).toBe("remote-model");
  });
});
