import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { validateConfig } from "@localharness/core";
import { LlamaCppClient } from "@localharness/provider-llamacpp";
import {
  TURN_GUARDS,
  handoffTriggerFor,
  maxOutputTokensFor,
  toolResultCapBytes,
} from "../src/autotune.js";
import { createGenerateFn } from "../src/generate.js";
import { profileOrchestratorOptions } from "../src/orchestration.js";
import { contextWindow, probeRuntime } from "../src/probe.js";
import { composeHostTools, readFileLimit } from "../src/tools.js";

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function completedChat(): Response {
  const chunk = {
    choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 12, completion_tokens: 2, total_tokens: 14 },
  };
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("host turn guards", () => {
  it("publishes the measured values and monotone window calculations", () => {
    expect(TURN_GUARDS).toMatchObject({
      stopAfterRepeatedFailure: 20,
      maxIdenticalCalls: 20,
      maxToolCallsPerGeneration: 64,
      degenerateOutputRetries: 3,
      providerRetries: 3,
      malformedToolCallRetries: 3,
      toolResultContextShare: 0.2,
      selfCorrection: { maxAttempts: 20, maxDiagnostics: 20, settleMs: 500 },
      maxReadFileChars: 262_144,
      keepRecentRatio: 0.15,
      restoreRatio: 0.1,
    });

    expect(maxOutputTokensFor()).toBe(8_192);
    expect(
      [196_608, 262_144, 131_072, 65_536, 32_768, 8_192].map(maxOutputTokensFor),
    ).toEqual([32_768, 32_768, 32_768, 16_384, 8_192, 2_048]);
    expect(
      [196_608, 262_144, 131_072, 65_536, 32_768, 8_192].map(handoffTriggerFor),
    ).toEqual([155_975, 218_890, 93_061, 46_530, 23_265, 5_816]);

    let previousOutput = -1;
    let previousTrigger = -1;
    let previousCap = -1;
    for (const contextSize of [1, 2, 3, 10, 100, 1_000, 4_175, 4_176, 32_768, 65_536, 196_608, 1_000_000]) {
      const output = maxOutputTokensFor(contextSize);
      const trigger = handoffTriggerFor(contextSize);
      const cap = toolResultCapBytes(contextSize, TURN_GUARDS.toolResultContextShare);
      expect(output).toBeGreaterThanOrEqual(previousOutput);
      expect(trigger).toBeGreaterThanOrEqual(previousTrigger);
      expect(trigger).toBeGreaterThanOrEqual(Math.ceil(contextSize / 2));
      expect(cap).not.toBeUndefined();
      expect(cap!).toBeGreaterThanOrEqual(previousCap);
      previousOutput = output;
      previousTrigger = trigger;
      previousCap = cap!;
    }
  });

  it("uses a profile with only apiBase and follows a fake server's changing window", async () => {
    let reportedWindow = 196_608;
    const requestBodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/models")) {
        return json({ data: [{ id: "fake-model.gguf" }] });
      }
      if (url.endsWith("/props")) {
        return json({ default_generation_settings: { n_ctx: reportedWindow } });
      }
      if (url.endsWith("/chat/completions")) {
        requestBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return completedChat();
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const config = validateConfig({
      model: { apiBase: "http://127.0.0.1:8080/v1" },
    });
    const client = new LlamaCppClient({ apiBase: config.model.apiBase });
    let contextSize = contextWindow(config.model.contextSize);
    const first = await probeRuntime(client);
    contextSize = contextWindow(config.model.contextSize, first.contextSize);

    const options = profileOrchestratorOptions(config, () => contextSize);
    const limit = readFileLimit(config, () => contextSize);
    expect(options.contextHandoff).toEqual({ style: "compact" });
    expect(options.contextHandoff?.triggerRatio).toBeUndefined();
    expect(typeof limit).toBe("function");
    if (typeof limit !== "function") throw new Error("expected a live limit");
    expect(contextSize).toBe(196_608);
    expect(limit()).toBe(123_862);

    const generate = createGenerateFn(client, config, { getContextSize: () => contextSize });
    await generate([], []);
    expect(requestBodies[0]?.max_tokens).toBe(32_768);

    const workspace = await mkdtemp(join(tmpdir(), "lh-autotune-"));
    try {
      await writeFile(join(workspace, "first.txt"), "x".repeat(200_000), "utf8");
      await writeFile(join(workspace, "second.txt"), "y".repeat(200_000), "utf8");
      const read = composeHostTools({ workspaceRoot: workspace, config, getContextSize: () => contextSize })
        .find((tool) => tool.spec.name === "read_file");
      if (!read) throw new Error("missing read_file");
      const before = await read.execute({ path: "first.txt" });
      const beforeOutput = before.observations.map((entry) => entry.message).join("\n");
      expect(beforeOutput).toContain("first 123862 of 200000 chars");

      reportedWindow = 32_768;
      const second = await probeRuntime(client);
      contextSize = contextWindow(config.model.contextSize, second.contextSize);
      expect(contextSize).toBe(32_768);
      expect(options.getContextSize?.()).toBe(32_768);
      expect(limit()).toBe(20_643);

      await generate([], []);
      expect(requestBodies[1]?.max_tokens).toBe(8_192);
      const after = await read.execute({ path: "second.txt" });
      const afterOutput = after.observations.map((entry) => entry.message).join("\n");
      expect(afterOutput).toContain("first 20643 of 200000 chars");
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });
});
