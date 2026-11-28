/**
 * What a profile for confidential code needs (found by a security review) in
 * the shared host wiring: no web tools under `webPolicy: deny`, a search that
 * does not print credential files, workers that never get more than their
 * parent, and an endpoint that must list the profile's model before anything
 * is sent to it.
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { policyFromConfig, validateConfig } from "@localharness/core";
import type { ToolSpec } from "@localharness/protocol";
import { ProviderError, type ChatRequest, type LlamaCppClient, type StreamEvent } from "@localharness/provider-llamacpp";
import { createGenerateFn } from "../src/generate.js";
import { modelReadiness, unreachableMessage } from "../src/probe.js";
import { composeHostTools } from "../src/tools.js";
import { denySensitivePaths, stricterPolicy } from "../src/worker.js";

const names = (raw: unknown) =>
  composeHostTools({ workspaceRoot: tmpdir(), config: validateConfig(raw) }).map((tool) => tool.spec.name);

describe("tools.webPolicy in the composition", () => {
  it("offers the web tools by default and under ask", () => {
    expect(names({})).toEqual(expect.arrayContaining(["web_search", "web_fetch"]));
    expect(names({ tools: { webPolicy: "ask" } })).toEqual(expect.arrayContaining(["web_search", "web_fetch"]));
  });

  it("does not offer them at all under deny", () => {
    const offered = names({ tools: { webPolicy: "deny" } });
    expect(offered).not.toContain("web_search");
    expect(offered).not.toContain("web_fetch");
    // The rest of the catalogue is untouched.
    expect(offered).toEqual(expect.arrayContaining(["read_file", "search_text", "run_command"]));
  });
});

describe("search_text and tools.sensitiveFiles", () => {
  let workspace: string;
  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), "localharness-sensitive-"));
    await writeFile(join(workspace, ".env"), "DB_PASSWORD=sentinel-value-42\n", "utf8");
    await writeFile(join(workspace, "settings.xml"), "<password>sentinel-value-42</password>\n", "utf8");
    await writeFile(join(workspace, ".env.example"), "DB_PASSWORD=sentinel-value-42-template\n", "utf8");
    await writeFile(join(workspace, "App.java"), "// reads sentinel-value-42 from the environment\n", "utf8");
    await mkdir(join(workspace, "ops", ".kube"), { recursive: true });
    await writeFile(join(workspace, "ops", ".kube", "config"), "token: sentinel-value-42\n", "utf8");
  });
  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  const search = async (tools: Record<string, unknown>) => {
    const tool = composeHostTools({ workspaceRoot: workspace, config: validateConfig({ tools }) }).find(
      (candidate) => candidate.spec.name === "search_text",
    )!;
    const raw = await tool.execute({ query: "sentinel-value-42" });
    return raw.observations.map((entry) => entry.message).join("\n");
  };

  it("searches every file by default, as before", async () => {
    const output = await search({});
    expect(output).toContain('"file":".env"');
    expect(output).toContain('"file":"settings.xml"');
    expect(output).toContain(".kube/config");
    expect(output).not.toContain("filesWithheld");
  });

  it("skips credential files, and says so, when the profile guards them", async () => {
    for (const mode of ["deny", "ask"]) {
      const output = await search({ sensitiveFiles: mode });
      expect(output, mode).not.toContain('"file":".env"');
      expect(output, mode).not.toContain('"file":"settings.xml"');
      expect(output, mode).toContain('"file":".env.example"');
      expect(output, mode).toContain('"file":"App.java"');
      expect(output, mode).not.toContain(".kube/config");
      expect(output, mode).toContain('"filesWithheld":3');
    }
  });

  it("judges a file by its path from the workspace root, not from the searched folder", async () => {
    const tool = composeHostTools({
      workspaceRoot: workspace,
      config: validateConfig({ tools: { sensitiveFiles: "deny" } }),
    }).find((candidate) => candidate.spec.name === "search_text")!;
    const raw = await tool.execute({ query: "sentinel-value-42", path: "ops/.kube" });
    const output = raw.observations.map((entry) => entry.message).join("\n");
    expect(output).not.toContain("token: sentinel");
    expect(output).toContain('"filesWithheld":1');
  });
});

const spec = (name: string, category: ToolSpec["category"], readonly = true): ToolSpec => ({
  name,
  description: name,
  parameters: { type: "object", properties: {} },
  readonly,
  category,
});
const call = (name: string, args: Record<string, unknown> = {}) => ({ id: "c1", name, arguments: args });

describe("workers and the new policies", () => {
  it("never get the web when the parent denies it", async () => {
    const own = policyFromConfig(validateConfig({}).tools);
    const parent = policyFromConfig(validateConfig({ tools: { webPolicy: "deny" } }).tools);
    expect((await stricterPolicy(own, parent)(call("web_search"), spec("web_search", "network"))).ruling).toBe("denied");
    const asking = policyFromConfig(validateConfig({ tools: { webPolicy: "ask" } }).tools);
    expect((await stricterPolicy(own, asking)(call("web_fetch"), spec("web_fetch", "network"))).ruling).toBe(
      "needs_confirmation",
    );
  });

  it("inherit the parent's credential-file guard", async () => {
    const own = policyFromConfig(validateConfig({ tools: { terminalPolicy: "allow" } }).tools);
    const parent = policyFromConfig(validateConfig({ tools: { sensitiveFiles: "deny" } }).tools);
    expect((await stricterPolicy(own, parent)(call("read_file", { path: ".env" }), spec("read_file", "filesystem"))).ruling).toBe(
      "denied",
    );
  });

  it("refuse credential files read through the terminal, settings.xml included, but not templates", async () => {
    const guarded = denySensitivePaths(() => ({ ruling: "allowed", reason: "test" }));
    const terminal = spec("run_command", "terminal", false);
    expect((await guarded(call("run_command", { command: "cat .env" }), terminal)).ruling).toBe("denied");
    expect((await guarded(call("read_file", { path: "settings.xml" }), spec("read_file", "filesystem"))).ruling).toBe("denied");
    expect((await guarded(call("read_file", { path: ".env.example" }), spec("read_file", "filesystem"))).ruling).toBe("allowed");
  });
});

describe("modelReadiness", () => {
  const model = { apiBase: "http://100.64.0.10:8081/v1", model: "coder-model" };

  it("tells ready, different, unlisted and unreachable apart", () => {
    expect(modelReadiness(model, { ids: ["coder-model"] })).toMatchObject({ state: "ready", stop: false });
    expect(modelReadiness(model, { ids: ["glm-5.3-flash"] })).toMatchObject({
      state: "different",
      stop: false,
      message: 'the server at http://100.64.0.10:8081/v1 serves "glm-5.3-flash", not "coder-model"',
    });
    expect(modelReadiness(model, { ids: [] })).toMatchObject({ state: "unlisted", stop: false });
    expect(modelReadiness(model, { error: new TypeError("fetch failed") })).toMatchObject({ state: "unreachable", stop: false });
  });

  it("stops only when the profile requires the listed model", () => {
    const strict = { ...model, requireListedModel: true };
    expect(modelReadiness(strict, { ids: ["coder-model"] }).stop).toBe(false);
    expect(modelReadiness(strict, { ids: ["glm-5.3-flash"] }).stop).toBe(true);
    expect(modelReadiness(strict, { ids: [] }).stop).toBe(true);
  });

  it("adds the profile's hint to the unreachable message", () => {
    const error = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    expect(unreachableMessage(model, error)).toBe(
      "the model server at http://100.64.0.10:8081/v1 did not answer (fetch failed: ECONNREFUSED)",
    );
    expect(unreachableMessage({ ...model, unreachableHint: "Start the model server first." }, error)).toBe(
      "the model server at http://100.64.0.10:8081/v1 did not answer (fetch failed: ECONNREFUSED). Start the model server first.",
    );
  });
});

const DONE: StreamEvent = {
  type: "done",
  turn: { message: { role: "assistant", content: "ok" }, finishReason: "stop", metrics: {} },
};

/** A client whose /models answers with `ids`, or fails with `error`. */
function client(models: { ids: string[] } | { error: unknown }): {
  client: LlamaCppClient;
  requests: ChatRequest[];
  probes: number;
} {
  const state = { requests: [] as ChatRequest[], probes: 0 };
  const fake = {
    async probeModel() {
      state.probes += 1;
      if ("error" in models) throw models.error;
      return { ids: models.ids, supportsImages: false, capabilitiesReported: false };
    },
    async *streamChat(request: ChatRequest): AsyncGenerator<StreamEvent> {
      state.requests.push(request);
      yield DONE;
    },
  } as unknown as LlamaCppClient;
  return {
    client: fake,
    get requests() {
      return state.requests;
    },
    get probes() {
      return state.probes;
    },
  };
}

describe("model.requireListedModel before a generation", () => {
  const strict = (extra: Record<string, unknown> = {}) =>
    validateConfig({ model: { model: "coder-model", requireListedModel: true, ...extra } });

  it("does not probe without the key", async () => {
    const fake = client({ ids: ["something-else"] });
    const generate = createGenerateFn(fake.client, validateConfig({ model: { model: "coder-model" } }));
    await generate([{ role: "user", content: "hi" }], []);
    expect(fake.probes).toBe(0);
    expect(fake.requests).toHaveLength(1);
  });

  it("sends nothing when the endpoint lists another model", async () => {
    const fake = client({ ids: ["glm-5.3-flash"] });
    const generate = createGenerateFn(fake.client, strict());
    const failure = await generate([{ role: "user", content: "secret code" }], []).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ProviderError);
    expect((failure as ProviderError).code).toBe("PROVIDER_MODEL_NOT_LISTED");
    expect((failure as Error).message).toContain('serves "glm-5.3-flash", not "coder-model"');
    expect((failure as Error).message).toContain("nothing was sent");
    expect(fake.requests).toHaveLength(0);
  });

  it("sends nothing when the endpoint lists no model", async () => {
    const fake = client({ ids: [] });
    const generate = createGenerateFn(fake.client, strict());
    await expect(generate([{ role: "user", content: "hi" }], [])).rejects.toThrow(/lists no model/);
    expect(fake.requests).toHaveLength(0);
  });

  it("says where to start the server when it does not answer", async () => {
    const fake = client({ error: Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }) });
    const generate = createGenerateFn(fake.client, strict({ unreachableHint: "Start the model server first." }));
    const failure = await generate([{ role: "user", content: "hi" }], []).catch((error: unknown) => error);
    expect((failure as ProviderError).code).toBe("PROVIDER_NETWORK");
    expect((failure as Error).message).toContain("did not answer");
    expect((failure as Error).message).toContain("Start the model server first.");
    expect(fake.requests).toHaveLength(0);
  });

  it("checks once, then generates", async () => {
    const fake = client({ ids: ["coder-model", "other"] });
    const generate = createGenerateFn(fake.client, strict());
    await generate([{ role: "user", content: "one" }], []);
    await generate([{ role: "user", content: "two" }], []);
    expect(fake.probes).toBe(1);
    expect(fake.requests).toHaveLength(2);
  });

  it("adds the hint to a connection failure in the middle of a session", async () => {
    const failing = {
      async *streamChat(): AsyncGenerator<StreamEvent> {
        const refused = new ProviderError("connection to the provider failed: fetch failed", undefined, "PROVIDER_NETWORK");
        if (refused) throw refused;
        yield DONE;
      },
    } as unknown as LlamaCppClient;
    const generate = createGenerateFn(failing, validateConfig({ model: { unreachableHint: "Start the model server first." } }));
    await expect(generate([{ role: "user", content: "hi" }], [])).rejects.toThrow(
      "connection to the provider failed: fetch failed. Start the model server first.",
    );
  });
});
