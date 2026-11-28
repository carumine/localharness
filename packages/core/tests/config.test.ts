/**
 * Config contract: defaults when absent, strict validation otherwise —
 * a typo must fail at startup, never fall back silently.
 */

import { describe, expect, it } from "vitest";
import {
  ConfigError,
  DEFAULT_CONFIG,
  DEFAULT_PROFILE_NAME,
  DEFAULT_SYSTEM_MESSAGE,
  policyFromConfig,
  resolveProfile,
  validateConfig,
} from "../src/config.js";

describe("validateConfig", () => {
  it("accepts only an environment variable name for model authentication", () => {
    expect(
      validateConfig({
        model: {
          apiBase: "https://example.test/v1",
          apiKeyEnv: "QWEN_API_KEY",
        },
      }).model.apiKeyEnv,
    ).toBe("QWEN_API_KEY");

    expect(() =>
      validateConfig({
        model: {
          apiBase: "https://example.test/v1",
          apiKeyEnv: "not a variable",
        },
      }),
    ).toThrow(/apiKeyEnv.*environment variable name/);

    expect(
      validateConfig({
        model: { apiBase: "https://example.test/v1", apiKey: "legacy" },
      }).model.apiKey,
    ).toBe("legacy");
  });

  it("accepts an explicit image capability override for remote providers", () => {
    expect(
      validateConfig({ model: { supportsImages: true } }).model.supportsImages,
    ).toBe(true);
    expect(() =>
      validateConfig({ model: { supportsImages: "yes" } }),
    ).toThrow(/supportsImages.*boolean/);
  });

  it("accepts a declared context window for an endpoint that reports none", () => {
    expect(validateConfig({ model: { contextSize: 262_144 } }).model.contextSize).toBe(262_144);
    expect(validateConfig({}).model.contextSize).toBeUndefined();
    // A value in bytes, or one a tool loop could not fit in, is a mistake.
    expect(() => validateConfig({ model: { contextSize: 512 } })).toThrow(/contextSize/);
    expect(() => validateConfig({ model: { contextSize: 2_000_000_000 } })).toThrow(/contextSize/);
    expect(() => validateConfig({ model: { contextSize: 8192.5 } })).toThrow(/contextSize/);
  });
  it("returns full defaults for a missing config", () => {
    expect(validateConfig(undefined)).toEqual(DEFAULT_CONFIG);
  });

  it("merges partial sections over defaults", () => {
    const config = validateConfig({
      model: { apiBase: "http://127.0.0.1:9090/v1", temperature: 0.2 },
      agent: { maxIdenticalCalls: 5 },
    });
    expect(config.model.apiBase).toBe("http://127.0.0.1:9090/v1");
    expect(config.model.temperature).toBe(0.2);
    expect(config.agent.maxIdenticalCalls).toBe(5);
    // Untouched fields keep their defaults.
    expect(config.agent.stopAfterRepeatedFailure).toBe(
      DEFAULT_CONFIG.agent.stopAfterRepeatedFailure,
    );
    // Off by default: the digest was born for Gemma's sliding window, and
    // Gemma left the benchmark.
    expect(config.agent.reanchorPolicy).toBe(false);
    expect(config.tools.fileWritesPolicy).toBe("ask");
    expect(config.agent.selfCorrection).toEqual(
      DEFAULT_CONFIG.agent.selfCorrection,
    );
  });

  it("accepts a per-generation tool-call ceiling and defaults it prudently", () => {
    expect(DEFAULT_CONFIG.agent.maxToolCallsPerGeneration).toBe(16);
    expect(validateConfig({}).agent.maxToolCallsPerGeneration).toBe(16);
    expect(
      validateConfig({ agent: { maxToolCallsPerGeneration: 4 } }).agent
        .maxToolCallsPerGeneration,
    ).toBe(4);
  });

  it("leaves the cost stop disarmed unless the config arms it", () => {
    // The default does not close a turn on spend; the warning stays on.
    expect(validateConfig({}).agent.turnCost).toEqual({
      warnTokens: 150_000,
      stopTokens: 0,
    });
    expect(
      validateConfig({ agent: { turnCost: { stopTokens: 500_000 } } }).agent
        .turnCost,
    ).toEqual({ warnTokens: 150_000, stopTokens: 500_000 });
    // Zero is a legal value, not an error: it is how "never" is written.
    expect(
      validateConfig({ agent: { turnCost: { stopTokens: 0 } } }).agent.turnCost
        .stopTokens,
    ).toBe(0);
    expect(() =>
      validateConfig({ agent: { turnCost: { stopTokens: -1 } } }),
    ).toThrow(/stopTokens.*>= 0/);
    expect(() =>
      validateConfig({ agent: { turnCost: { warnTokens: 0 } } }),
    ).toThrow(/warnTokens.*>= 1/);
  });

  it("tells a profile that still sets a depth ceiling to delete the line", () => {
    for (const key of ["maxToolDepth", "maxReadOnlyDepth"]) {
      expect(() => validateConfig({ agent: { [key]: 64 } })).toThrow(
        new RegExp(`"agent.${key}" was removed`),
      );
    }
    expect(validateConfig({}).agent).not.toHaveProperty("maxToolDepth");
    expect(() => validateConfig({ agent: { maxToolDepht: 5 } })).toThrow(/unknown key/);
  });

  it("accepts the increased repeated-call budget", () => {
    expect(validateConfig({}).agent.maxIdenticalCalls).toBe(20);
    expect(validateConfig({ agent: { maxIdenticalCalls: 8 } }).agent.maxIdenticalCalls).toBe(8);
  });

  it("rejects a per-generation ceiling that is not a positive integer", () => {
    // Zero would silently discard every call the model makes, and a fraction
    // would truncate at a position the config never states.
    expect(() =>
      validateConfig({ agent: { maxToolCallsPerGeneration: 0 } }),
    ).toThrow(/maxToolCallsPerGeneration.*>= 1/);
    expect(() =>
      validateConfig({ agent: { maxToolCallsPerGeneration: -3 } }),
    ).toThrow(/maxToolCallsPerGeneration.*>= 1/);
    expect(() =>
      validateConfig({ agent: { maxToolCallsPerGeneration: 2.5 } }),
    ).toThrow(/maxToolCallsPerGeneration.*integer/);
    expect(() =>
      validateConfig({ agent: { maxToolCallsPerGeneration: "16" } }),
    ).toThrow(/maxToolCallsPerGeneration.*number/);
    expect(() =>
      validateConfig({ agent: { maxToolCallsPerGenerations: 16 } }),
    ).toThrow(/unknown key "agent\.maxToolCallsPerGenerations"/);
  });

  it("validates and merges LSP self-correction settings", () => {
    const config = validateConfig({
      agent: {
        selfCorrection: {
          enabled: false,
          settleMs: 1250,
          maxAttempts: 4,
          maxDiagnostics: 35,
        },
      },
    });
    expect(config.agent.selfCorrection).toEqual({
      enabled: false,
      settleMs: 1250,
      maxAttempts: 4,
      maxDiagnostics: 35,
    });
  });

  it("rejects malformed or unknown self-correction settings", () => {
    expect(() =>
      validateConfig({ agent: { selfCorrection: true } }),
    ).toThrow(/selfCorrection.*object/);
    expect(() =>
      validateConfig({ agent: { selfCorrection: { enable: true } } }),
    ).toThrow(/unknown key "agent\.selfCorrection\.enable"/);
    expect(() =>
      validateConfig({ agent: { selfCorrection: { enabled: "yes" } } }),
    ).toThrow(/enabled.*boolean/);
  });

  it("bounds self-correction timing, attempts and diagnostic payload", () => {
    expect(() =>
      validateConfig({ agent: { selfCorrection: { settleMs: -1 } } }),
    ).toThrow(/settleMs.*>= 0/);
    expect(() =>
      validateConfig({ agent: { selfCorrection: { maxAttempts: 0 } } }),
    ).toThrow(/maxAttempts.*>= 1/);
    expect(() =>
      validateConfig({ agent: { selfCorrection: { maxDiagnostics: 101 } } }),
    ).toThrow(/maxDiagnostics.*<= 100/);
  });

  it("rejects unknown keys (typo protection)", () => {
    expect(() => validateConfig({ agent: { maxToolDept: 5 } })).toThrow(
      ConfigError,
    );
    expect(() => validateConfig({ modle: {} })).toThrow(ConfigError);
    expect(() =>
      validateConfig({ embeddings: { apiBase: "http://127.0.0.1:8081/v1" } }),
    ).toThrow(ConfigError);
    expect(() => validateConfig({ retrieval: {} })).toThrow(ConfigError);
  });

  it("applies a finite transcript retention cap by default", () => {
    expect(validateConfig(undefined).transcripts).toEqual({
      maxTotalBytes: 268_435_456,
    });
    expect(validateConfig({ model: {} }).transcripts).toEqual({
      maxTotalBytes: 268_435_456,
    });
  });

  it("keeps MCP disabled unless the section is explicitly present", () => {
    expect(validateConfig(undefined).mcp).toBeUndefined();
    expect(validateConfig({ model: {} }).mcp).toBeUndefined();
    expect(validateConfig(undefined).tools.mcpPolicy).toBe("ask");
  });

  it("validates an explicit mcp section", () => {
    const config = validateConfig({
      mcp: {
        servers: {
          files: {
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
            env: { LOG_LEVEL: "warn" },
            shell: true,
            timeoutMs: 20_000,
          },
          plain: { command: "node" },
        },
      },
      tools: { mcpPolicy: "deny" },
    });
    expect(config.mcp?.servers.files).toEqual({
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
      env: { LOG_LEVEL: "warn" },
      shell: true,
      timeoutMs: 20_000,
    });
    // args defaults to an empty array so hosts never branch on undefined.
    expect(config.mcp?.servers.plain).toEqual({ command: "node", args: [] });
    expect(config.tools.mcpPolicy).toBe("deny");
  });

  it("fails the mcp section closed on structural mistakes", () => {
    // Section present but empty: an intent the host cannot honor.
    expect(() => validateConfig({ mcp: {} })).toThrow(ConfigError);
    expect(() => validateConfig({ mcp: { servers: {} } })).toThrow(ConfigError);
    // command is required and non-empty.
    expect(() =>
      validateConfig({ mcp: { servers: { a: {} } } }),
    ).toThrow(ConfigError);
    expect(() =>
      validateConfig({ mcp: { servers: { a: { command: " " } } } }),
    ).toThrow(ConfigError);
    // Server names become tool-name prefixes: identifier discipline.
    expect(() =>
      validateConfig({ mcp: { servers: { "bad name!": { command: "x" } } } }),
    ).toThrow(ConfigError);
    // args must be all strings; env values must be strings.
    expect(() =>
      validateConfig({ mcp: { servers: { a: { command: "x", args: [1] } } } }),
    ).toThrow(ConfigError);
    expect(() =>
      validateConfig({
        mcp: { servers: { a: { command: "x", env: { K: 1 } } } },
      }),
    ).toThrow(ConfigError);
    // Unknown per-server keys are typos, not extensions.
    expect(() =>
      validateConfig({
        mcp: { servers: { a: { command: "x", timeout: 5 } } },
      }),
    ).toThrow(ConfigError);
    // Timeout bounds: below 1s is an accident, above 5 min is a hang.
    expect(() =>
      validateConfig({
        mcp: { servers: { a: { command: "x", timeoutMs: 100 } } },
      }),
    ).toThrow(ConfigError);
  });

  it("validates an explicit lsp section", () => {
    const config = validateConfig({
      lsp: {
        servers: {
          ts: {
            command: "typescript-language-server",
            args: ["--stdio"],
            extensions: [".TS", ".tsx"],
            shell: true,
            timeoutMs: 8_000,
          },
        },
      },
    });
    // Extensions are normalized to lowercase for routing.
    expect(config.lsp?.servers.ts).toEqual({
      command: "typescript-language-server",
      args: ["--stdio"],
      extensions: [".ts", ".tsx"],
      shell: true,
      timeoutMs: 8_000,
    });
    expect(validateConfig(undefined).lsp).toBeUndefined();
  });

  it("fails the lsp section closed on structural mistakes", () => {
    expect(() => validateConfig({ lsp: {} })).toThrow(ConfigError);
    // extensions is the routing key and is mandatory and well-formed.
    expect(() =>
      validateConfig({ lsp: { servers: { ts: { command: "x" } } } }),
    ).toThrow(ConfigError);
    expect(() =>
      validateConfig({
        lsp: { servers: { ts: { command: "x", extensions: [] } } },
      }),
    ).toThrow(ConfigError);
    expect(() =>
      validateConfig({
        lsp: { servers: { ts: { command: "x", extensions: ["ts"] } } },
      }),
    ).toThrow(ConfigError);
    // Two servers claiming one extension is ambiguous routing: fatal.
    expect(() =>
      validateConfig({
        lsp: {
          servers: {
            a: { command: "x", extensions: [".ts"] },
            b: { command: "y", extensions: [".ts"] },
          },
        },
      }),
    ).toThrow(ConfigError);
  });

  it("rejects unknown tools.mcpPolicy values", () => {
    expect(() =>
      validateConfig({ tools: { mcpPolicy: "always" } }),
    ).toThrow(ConfigError);
  });

  it("validates an explicit transcripts section", () => {
    expect(
      validateConfig({ transcripts: { maxTotalBytes: 268_435_456 } }).transcripts,
    ).toEqual({ maxTotalBytes: 268_435_456 });
    // An empty section expresses intent the host cannot honor: fail closed.
    expect(() => validateConfig({ transcripts: {} })).toThrow(ConfigError);
    // A cap below 1 MiB is a config accident, not a retention policy.
    expect(() =>
      validateConfig({ transcripts: { maxTotalBytes: 1024 } }),
    ).toThrow(ConfigError);
    expect(() =>
      validateConfig({ transcripts: { maxTotalByte: 268_435_456 } }),
    ).toThrow(ConfigError);
  });

  it("rejects wrong types and out-of-range values", () => {
    expect(() => validateConfig({ model: { apiBase: 42 } })).toThrow(ConfigError);
    expect(() => validateConfig({ agent: { maxIdenticalCalls: 0 } })).toThrow(
      ConfigError,
    );
    expect(() => validateConfig({ agent: { maxIdenticalCalls: 2.5 } })).toThrow(
      ConfigError,
    );
    expect(() =>
      validateConfig({ agent: { reanchorPolicy: "yes" } }),
    ).toThrow(ConfigError);
    expect(() =>
      validateConfig({ tools: { fileWritesPolicy: "yolo" } }),
    ).toThrow(ConfigError);
    expect(() =>
      validateConfig({ tools: { terminalPolicy: "maybe" } }),
    ).toThrow(ConfigError);
    expect(() => validateConfig({ tools: { shell: "zsh" } })).toThrow(
      ConfigError,
    );
  });

  it("keeps the default system message when none is given", () => {
    expect(validateConfig({}).systemMessage).toBe(DEFAULT_CONFIG.systemMessage);
  });

  it("accepts a custom system message from the document", () => {
    const config = validateConfig({ systemMessage: "You are a haiku bot." });
    expect(config.systemMessage).toBe("You are a haiku bot.");
  });

  it("rejects a non-string or empty system message", () => {
    expect(() => validateConfig({ systemMessage: 42 })).toThrow(ConfigError);
    expect(() => validateConfig({ systemMessage: "" })).toThrow(ConfigError);
    expect(() => validateConfig({ systemMessage: "   " })).toThrow(ConfigError);
  });

  it("allows the transient policy re-anchor to be disabled for A/B tests", () => {
    expect(
      validateConfig({ agent: { reanchorPolicy: false } }).agent.reanchorPolicy,
    ).toBe(false);
  });

  it("caps output tokens by default so a runaway generation stays bounded", () => {
    expect(validateConfig({}).model.maxOutputTokens).toBe(
      DEFAULT_CONFIG.model.maxOutputTokens,
    );
    expect(DEFAULT_CONFIG.model.maxOutputTokens).toBeGreaterThan(0);
    expect(
      validateConfig({ model: { maxOutputTokens: 512 } }).model.maxOutputTokens,
    ).toBe(512);
  });

  it("validates current editing limits and rejects removed editor settings", () => {
    const editing = validateConfig({
      editing: {
        maxReadFileChars: 6_144,
        malformedToolCallRetries: 2,
      },
    }).editing;
    expect(editing).toEqual({
      maxReadFileChars: 6_144,
      malformedToolCallRetries: 2,
    });
    for (const key of [
      "enabled",
      "maxOutputTokens",
      "maxBlockChars",
      "maxWholeFileBytes",
      "format",
    ]) {
      expect(() =>
        validateConfig({ editing: { [key]: true } }),
      ).toThrow(`unknown key "editing.${key}"`);
    }
  });

  it("validates sampling passthrough fields and keeps them absent by default", () => {
    const defaults = validateConfig({}).model;
    expect(defaults.topK).toBeUndefined();
    expect(defaults.repeatPenalty).toBeUndefined();
    expect(defaults.dryMultiplier).toBeUndefined();

    const model = validateConfig({
      model: {
        topK: 64,
        topP: 0.95,
        repeatPenalty: 1.1,
        repeatLastN: -1,
        dryMultiplier: 0.8,
      },
    }).model;
    expect(model).toMatchObject({
      topK: 64,
      topP: 0.95,
      repeatPenalty: 1.1,
      repeatLastN: -1,
      dryMultiplier: 0.8,
    });

    expect(() => validateConfig({ model: { topK: 1.5 } })).toThrow(ConfigError);
    expect(() => validateConfig({ model: { topP: 1.5 } })).toThrow(ConfigError);
    expect(() => validateConfig({ model: { repeatLastN: -2 } })).toThrow(
      ConfigError,
    );
  });

  it("accepts provider reasoning effort values and rejects malformed values", () => {
    expect(validateConfig({}).model.reasoningEffort).toBeUndefined();
    expect(validateConfig({ model: { reasoningEffort: "none" } }).model).toMatchObject({
      reasoningEffort: "none",
    });

    for (const value of ["extreme", "None", ""]) {
      expect(() =>
        validateConfig({ model: { reasoningEffort: value } }),
      ).toThrow(ConfigError);
    }
    expect(validateConfig({ model: { reasoningEffort: "low" } }).model.reasoningEffort).toBe("low");
    expect(validateConfig({ model: { reasoningEffort: "medium" } }).model.reasoningEffort).toBe("medium");
    expect(validateConfig({ model: { reasoningEffort: "xhigh" } }).model.reasoningEffort).toBe("xhigh");
    // GLM-5.x templates know low/high only and read any other value as "max".
    expect(validateConfig({ model: { reasoningEffort: "high" } }).model.reasoningEffort).toBe("high");
    expect(() => validateConfig({ model: { reasoningEffort: false } })).toThrow(
      ConfigError,
    );
  });

  it("accepts flat template variables in model.chatTemplateKwargs and refuses anything else", () => {
    expect(validateConfig({}).model.chatTemplateKwargs).toBeUndefined();
    expect(validateConfig({ model: { chatTemplateKwargs: {} } }).model.chatTemplateKwargs).toBeUndefined();
    expect(
      validateConfig({
        model: { chatTemplateKwargs: { reasoning_effort: "high", clear_thinking: false, budget: 2048 } },
      }).model.chatTemplateKwargs,
    ).toEqual({ reasoning_effort: "high", clear_thinking: false, budget: 2048 });
    for (const value of [["high"], "high", { "reasoning effort": "high" }, { nested: { a: 1 } }, { n: null }]) {
      expect(() => validateConfig({ model: { chatTemplateKwargs: value } })).toThrow(ConfigError);
    }
  });

  it("defaults agent.toolResultContextShare to a fifth of the window and bounds it", () => {
    expect(validateConfig({}).agent.toolResultContextShare).toBe(0.2);
    expect(validateConfig({ agent: { toolResultContextShare: 0 } }).agent.toolResultContextShare).toBe(0);
    expect(validateConfig({ agent: { toolResultContextShare: 0.25 } }).agent.toolResultContextShare).toBe(0.25);
    for (const value of [-0.1, 0.6, "0.2", true]) {
      expect(() => validateConfig({ agent: { toolResultContextShare: value } })).toThrow(ConfigError);
    }
  });

  it("rejects removed feature configuration instead of silently ignoring it", () => {
    expect(() => validateConfig({ autocomplete: {} })).toThrow(ConfigError);
    expect(() => validateConfig({ model: { slotCache: true } })).toThrow(ConfigError);
    expect(() => validateConfig({ agent: { postEditReview: true } })).toThrow(
      ConfigError,
    );
    expect(() => validateConfig({ tools: { debugger: true } })).toThrow(
      ConfigError,
    );
  });

  it("keeps advanced process and LSP tools opt-in", () => {
    expect(validateConfig({}).tools).toMatchObject({
      backgroundProcesses: false,
      extendedCodeIntelligence: false,
    });
    expect(
      validateConfig({
        tools: {
          backgroundProcesses: true,
          extendedCodeIntelligence: true,
        },
      }).tools,
    ).toMatchObject({
      backgroundProcesses: true,
      extendedCodeIntelligence: true,
    });
    expect(() =>
      validateConfig({ tools: { extendedCodeIntelligence: "yes" } }),
    ).toThrow(ConfigError);
  });

  // A recorded run: an Angular build that needs three to four minutes was killed
  // at the 120 s the model asked for. The profile is where its owner says so.
  describe("tools.commandTimeouts", () => {
    const timeouts = (raw: unknown) =>
      validateConfig({ tools: { commandTimeouts: raw } }).tools.commandTimeouts;

    it("keeps the built-in bounds when the profile says nothing", () => {
      expect(validateConfig({}).tools.commandTimeouts).toEqual({
        defaultMs: 60_000,
        maxMs: 600_000,
        commands: {},
      });
    });

    it("reads a default, a ceiling and per-command floors", () => {
      expect(
        timeouts({
          defaultMs: 120_000,
          maxMs: 900_000,
          commands: { "ng build": 600_000, "npm run e2e": 1_800_000 },
        }),
      ).toEqual({
        defaultMs: 120_000,
        maxMs: 900_000,
        commands: { "ng build": 600_000, "npm run e2e": 1_800_000 },
      });
    });

    it("moves the value left unstated out of the way of the stated one", () => {
      expect(timeouts({ defaultMs: 600_000 })).toMatchObject({ defaultMs: 600_000, maxMs: 600_000 });
      expect(timeouts({ maxMs: 30_000 })).toMatchObject({ defaultMs: 30_000, maxMs: 30_000 });
    });

    it("rejects what cannot be meant", () => {
      expect(() => timeouts({ defaultMs: 400_000, maxMs: 300_000 })).toThrow(
        '"tools.commandTimeouts.defaultMs" must be <=',
      );
      expect(() => timeouts({ maxMs: 500 })).toThrow("must be >= 1000");
      expect(() => timeouts({ maxMs: 7_200_000 })).toThrow("must be <= 3600000");
      expect(() => timeouts({ commands: { "ng build": "600000" } })).toThrow(
        '"tools.commandTimeouts.commands.ng build" must be a number',
      );
      expect(() => timeouts({ commands: ["ng build"] })).toThrow("must be an object mapping");
      expect(() => timeouts({ commands: { " ": 60_000 } })).toThrow("non-empty command text");
      expect(() => timeouts({ timeoutMs: 60_000 })).toThrow(
        'unknown key "tools.commandTimeouts.timeoutMs"',
      );
    });
  });

  it("enables the text loop guard by default with an explicit opt-out", () => {
    expect(validateConfig({}).agent.textLoopGuard).toBe(true);
    expect(
      validateConfig({ agent: { textLoopGuard: false } }).agent.textLoopGuard,
    ).toBe(false);
    expect(() =>
      validateConfig({ agent: { textLoopGuard: "off" } }),
    ).toThrow(ConfigError);
  });

  it("grants one retry after a degenerate generation unless the profile says otherwise", () => {
    expect(validateConfig({}).agent.degenerateOutputRetries).toBe(1);
    expect(
      validateConfig({ agent: { degenerateOutputRetries: 0 } }).agent
        .degenerateOutputRetries,
    ).toBe(0);
    expect(
      validateConfig({ agent: { degenerateOutputRetries: 3 } }).agent
        .degenerateOutputRetries,
    ).toBe(3);
    for (const bad of [-1, 4, 1.5, "1"]) {
      expect(() =>
        validateConfig({ agent: { degenerateOutputRetries: bad } }),
      ).toThrow(ConfigError);
    }
  });

  it("grants one provider retry unless the profile says otherwise", () => {
    expect(validateConfig({}).agent.providerRetries).toBe(1);
    expect(
      validateConfig({ agent: { providerRetries: 0 } }).agent.providerRetries,
    ).toBe(0);
    expect(
      validateConfig({ agent: { providerRetries: 3 } }).agent.providerRetries,
    ).toBe(3);
    for (const bad of [-1, 4, 1.5, "1"]) {
      expect(() => validateConfig({ agent: { providerRetries: bad } })).toThrow(
        ConfigError,
      );
    }
  });

  it("keeps context epochs disabled by default and validates explicit policies", () => {
    expect(validateConfig({}).agent.contextEpoch).toBeUndefined();
    expect(
      validateConfig({
        agent: {
          contextEpoch: {
            triggerRatio: 0.9,
            minimumReclaimBytes: 4096,
            minimumGeneration: 3,
            minimumGenerationGap: 6,
          },
        },
      }).agent.contextEpoch,
    ).toEqual({
      triggerRatio: 0.9,
      minimumReclaimBytes: 4096,
      minimumGeneration: 3,
      minimumGenerationGap: 6,
    });
    for (const contextEpoch of [
      {},
      { triggerRatio: 0 },
      { triggerRatio: 0.8 },
      { triggerRatio: 0.89, minimumReclaimBytes: 4096 },
      { triggerRatio: 0.95, minimumReclaimBytes: 4096 },
      { triggerRatio: 0.9, minimumReclaimBytes: 0 },
      { triggerRatio: 0.9, minimumReclaimBytes: 4096, minimumGeneration: 0 },
      { triggerRatio: 0.9, minimumReclaimBytes: 4096, minimumGenerationGap: 1.5 },
      { triggerRatio: 0.9, minimumReclaimBytes: 4096, typo: 2 },
      { triggerRatio: 0.9, minimumReclaimBytes: 4096, clearReasoning: false },
      { triggerRatio: 0.9, minimumReclaimBytes: 4096, verifiedPatchReceipts: {} },
    ]) {
      expect(() => validateConfig({ agent: { contextEpoch } })).toThrow(
        ConfigError,
      );
    }
  });

  it("keeps tool routing disabled by default and resolves an explicit allowlist", () => {
    // Absent section: nothing resolved, the full catalog stays visible.
    expect(validateConfig({}).agent.toolRouting).toBeUndefined();
    // enabled:false is identical to the default (full catalog).
    expect(
      validateConfig({ agent: { toolRouting: { enabled: false } } }).agent
        .toolRouting,
    ).toBeUndefined();
    // enabled:false ignores any include list and still resolves to the full
    // catalog — there is no partial state.
    expect(
      validateConfig({
        agent: { toolRouting: { enabled: false, include: ["read_file"] } },
      }).agent.toolRouting,
    ).toBeUndefined();
    // enabled:true resolves to exactly the configured allowlist.
    expect(
      validateConfig({
        agent: {
          toolRouting: { enabled: true, include: ["read_file", "search_text"] },
        },
      }).agent.toolRouting,
    ).toEqual({ include: ["read_file", "search_text"] });
  });

  it("keeps SSH blocked by default and requires an explicit tools opt-in", () => {
    expect(validateConfig({}).tools.sshPolicy).toBe("blocked");
    expect(
      validateConfig({ tools: { sshPolicy: "allow" } }).tools.sshPolicy,
    ).toBe("allow");
    expect(() => validateConfig({ tools: { sshPolicy: "ask" } })).toThrow(
      ConfigError,
    );
    expect(() => validateConfig({ tools: { allowSsh: true } })).toThrow(
      ConfigError,
    );
  });

  it("rejects malformed tool routing configurations explicitly", () => {
    for (const toolRouting of [
      {}, // enabled missing
      { enabled: "yes" }, // enabled not a boolean
      { enabled: true }, // include missing
      { enabled: true, include: [] }, // include empty
      { enabled: true, include: "read_file" }, // include not an array
      { enabled: true, include: ["read_file", ""] }, // empty entry
      { enabled: true, include: ["read_file", 42] }, // non-string entry
      { enabled: true, include: ["read_file", "read_file"] }, // duplicate name
      { enabled: true, include: ["read_file"], typo: 1 }, // unknown key
      { enabled: true, include: ["read_file"], includes: ["x"] }, // unknown key
    ]) {
      expect(() => validateConfig({ agent: { toolRouting } })).toThrow(
        ConfigError,
      );
    }
  });

  it("resolves conditional routing groups and keeps their order", () => {
    expect(
      validateConfig({
        agent: {
          toolRouting: {
            enabled: true,
            include: ["read_file"],
            groups: [
              { name: "git", include: ["git_status"], when: ["git", "commit"] },
            ],
          },
        },
      }).agent.toolRouting,
    ).toEqual({
      include: ["read_file"],
      groups: [
        { name: "git", include: ["git_status"], when: ["git", "commit"] },
      ],
    });
  });

  it("rejects malformed routing groups explicitly", () => {
    const base = { enabled: true, include: ["read_file"] };
    for (const groups of [
      [], // present but empty: a section that can never do anything
      "git", // not an array
      [{ include: ["git_status"], when: ["git"] }], // name missing
      [{ name: "", include: ["git_status"], when: ["git"] }], // empty name
      [{ name: "git", when: ["git"] }], // include missing
      [{ name: "git", include: [], when: ["git"] }], // include empty
      [{ name: "git", include: ["git_status"] }], // when missing
      [{ name: "git", include: ["git_status"], when: [] }], // never activates
      [{ name: "git", include: ["git_status"], when: [""] }], // empty trigger
      [{ name: "git", include: ["a", "a"], when: ["git"] }], // duplicate tool
      [{ name: "git", include: ["a"], when: ["git", "git"] }], // duplicate word
      [{ name: "git", include: ["a"], when: ["git"], typo: 1 }], // unknown key
      [
        { name: "git", include: ["a"], when: ["git"] },
        { name: "git", include: ["b"], when: ["commit"] },
      ], // duplicate group name
    ]) {
      expect(() =>
        validateConfig({ agent: { toolRouting: { ...base, groups } } }),
      ).toThrow(ConfigError);
    }
  });

  it("keeps the observation projection disabled by default", () => {
    expect(validateConfig({}).agent.observationProjection).toBeUndefined();
    expect(
      validateConfig({ agent: { observationProjection: { enabled: false } } })
        .agent.observationProjection,
    ).toBeUndefined();
    expect(
      validateConfig({
        agent: {
          observationProjection: {
            enabled: true,
            tools: { read_file: 8192, run_command: 4096 },
          },
        },
      }).agent.observationProjection,
    ).toEqual({ budgetsByTool: { read_file: 8192, run_command: 4096 } });
  });

  it("rejects malformed observation projection configurations", () => {
    for (const observationProjection of [
      {}, // enabled missing
      { enabled: true }, // tools missing
      { enabled: true, tools: {} }, // no budget at all
      { enabled: true, tools: [] }, // array instead of a map
      { enabled: true, tools: { read_file: "8192" } }, // not a number
      { enabled: true, tools: { read_file: 8192.5 } }, // not an integer
      { enabled: true, tools: { read_file: 0 } }, // below the floor
      { enabled: true, tools: { read_file: 511 } }, // below the floor
      { enabled: true, tools: { read_file: 8192 }, typo: 1 }, // unknown key
    ]) {
      expect(() =>
        validateConfig({ agent: { observationProjection } }),
      ).toThrow(ConfigError);
    }
  });

  it("keeps the progress checkpoint disarmed unless the profile arms it", () => {
    expect(validateConfig({}).agent.progressNudge).toBeUndefined();
    expect(
      validateConfig({ agent: { progressNudge: { afterReadOnlyCalls: 40 } } })
        .agent.progressNudge,
    ).toEqual({ afterReadOnlyCalls: 40, maxNudges: 1 });
    expect(
      validateConfig({
        agent: { progressNudge: { afterReadOnlyCalls: 40, maxNudges: 2 } },
      }).agent.progressNudge,
    ).toEqual({ afterReadOnlyCalls: 40, maxNudges: 2 });
  });

  it("rejects a progress checkpoint that could never fire or is malformed", () => {
    for (const progressNudge of [
      {}, // armed with no threshold
      { maxNudges: 2 }, // likewise
      { afterReadOnlyCalls: 0 },
      { afterReadOnlyCalls: 1.5 },
      { afterReadOnlyCalls: "40" },
      { afterReadOnlyCalls: 40, maxNudges: 0 },
      { afterReadOnlyCalls: 40, maxNudges: 4 },
      { afterReadOnlyCalls: 40, typo: 1 }, // unknown key
    ]) {
      expect(() => validateConfig({ agent: { progressNudge } })).toThrow(
        ConfigError,
      );
    }
  });

  it("keeps the stagnation ceilings disabled by default", () => {
    expect(validateConfig({}).agent.stagnation).toBeUndefined();
    expect(
      validateConfig({ agent: { stagnation: { maxFailedCalls: 20 } } }).agent
        .stagnation,
    ).toEqual({ maxFailedCalls: 20 });
    expect(
      validateConfig({
        agent: { stagnation: { maxFailedCalls: 20, maxSterileGenerations: 4 } },
      }).agent.stagnation,
    ).toEqual({ maxFailedCalls: 20, maxSterileGenerations: 4 });
  });

  it("keeps the failure debt ceiling opt-in and independent", () => {
    // Absent by default, like every other ceiling in this section: it is a
    // candidate under measurement, not a shipped behavior.
    expect(validateConfig({}).agent.stagnation).toBeUndefined();
    expect(
      validateConfig({
        agent: { stagnation: { maxFailedCallsSinceMutation: 5 } },
      }).agent.stagnation,
    ).toEqual({ maxFailedCallsSinceMutation: 5 });
    // Both ceilings may be armed at once; neither is derived from the other.
    expect(
      validateConfig({
        agent: {
          stagnation: { maxFailedCalls: 20, maxFailedCallsSinceMutation: 5 },
        },
      }).agent.stagnation,
    ).toEqual({ maxFailedCalls: 20, maxFailedCallsSinceMutation: 5 });
    expect(
      validateConfig({
        agent: {
          stagnation: {
            maxFailedCalls: 20,
            maxFailedCallsSinceMutation: 5,
            maxSterileGenerations: 4,
          },
        },
      }).agent.stagnation,
    ).toEqual({
      maxFailedCalls: 20,
      maxFailedCallsSinceMutation: 5,
      maxSterileGenerations: 4,
    });
  });

  it("rejects a failure debt ceiling that is not a positive integer", () => {
    for (const value of [0, -1, 1.5, "5", true, null, Number.NaN]) {
      expect(() =>
        validateConfig({
          agent: { stagnation: { maxFailedCallsSinceMutation: value } },
        }),
      ).toThrow(ConfigError);
    }
  });

  it("rejects a stagnation section that arms nothing or arms zero", () => {
    for (const stagnation of [
      {}, // present but empty: reads as protection that is not there
      { maxFailedCalls: 0 }, // omit to disable; zero can only be a mistake
      { maxSterileGenerations: 0 },
      { maxFailedCalls: 1.5 },
      { maxFailedCalls: "20" },
      { maxFailedCalls: 20, typo: 1 }, // unknown key
      { maxFailedCallsSinceMutation: 0 },
      { maxFailedCallsSinceMutation: 2.5 },
      { maxFailedCallsSinceMutation: "5" },
      { maxFailedCallsSinceMutation: 5, maxFailedCallsSinceMutations: 5 },
    ]) {
      expect(() => validateConfig({ agent: { stagnation } })).toThrow(
        ConfigError,
      );
    }
  });

  it("accepts terminal settings and keeps their defaults otherwise", () => {
    const config = validateConfig({
      tools: { terminalPolicy: "deny", shell: "powershell" },
    });
    expect(config.tools.terminalPolicy).toBe("deny");
    expect(config.tools.shell).toBe("powershell");
    expect(config.tools.fileWritesPolicy).toBe("ask");
    expect(validateConfig(undefined).tools.terminalPolicy).toBe("ask");
  });
});

describe("resolveProfile", () => {
  const twoProfiles = {
    defaultProfile: "default",
    profiles: {
      default: { model: { apiBase: "http://127.0.0.1:8080/v1" } },
      short8k: { model: { apiBase: "http://127.0.0.1:9090/v1" } },
    },
  };

  it("returns built-in defaults under 'default' when no document exists", () => {
    const resolved = resolveProfile(undefined);
    expect(resolved.name).toBe(DEFAULT_PROFILE_NAME);
    expect(resolved.config).toEqual(DEFAULT_CONFIG);
  });

  it("rejects a named profile when no document defines profiles", () => {
    expect(() => resolveProfile(undefined, "short8k")).toThrow(ConfigError);
    // Asking for the default name is honored even without a file.
    expect(resolveProfile(undefined, DEFAULT_PROFILE_NAME).name).toBe(
      DEFAULT_PROFILE_NAME,
    );
  });

  it("selects the document's defaultProfile", () => {
    const resolved = resolveProfile(twoProfiles);
    expect(resolved.name).toBe("default");
    expect(resolved.config.model.apiBase).toBe("http://127.0.0.1:8080/v1");
  });

  it("lets an explicit profile name override defaultProfile", () => {
    const resolved = resolveProfile(twoProfiles, "short8k");
    expect(resolved.name).toBe("short8k");
    expect(resolved.config.model.apiBase).toBe("http://127.0.0.1:9090/v1");
  });

  it("falls back to 'default' when defaultProfile is omitted", () => {
    expect(resolveProfile({ profiles: twoProfiles.profiles }).name).toBe(
      "default",
    );
  });

  // Configs written while the built-in default was still called "long64k"
  // must keep selecting the profile they selected before the rename.
  it("honors the legacy built-in name when the document names no default", () => {
    const resolved = resolveProfile({
      profiles: {
        long64k: { model: { apiBase: "http://127.0.0.1:8080/v1" } },
        short8k: { model: { apiBase: "http://127.0.0.1:9090/v1" } },
      },
    });
    expect(resolved.name).toBe("long64k");
    expect(resolved.config.model.apiBase).toBe("http://127.0.0.1:8080/v1");
    expect(resolved.fallbackFrom).toBeUndefined();
  });

  it("prefers 'default' over a legacy 'long64k' profile when both exist", () => {
    const resolved = resolveProfile({
      profiles: {
        long64k: { model: { apiBase: "http://127.0.0.1:8080/v1" } },
        default: { model: { apiBase: "http://127.0.0.1:9090/v1" } },
      },
    });
    expect(resolved.name).toBe("default");
  });

  it("accepts the legacy built-in name with no document at all", () => {
    expect(resolveProfile(undefined, "long64k").config).toEqual(DEFAULT_CONFIG);
  });

  it("fails loudly when the selected profile does not exist", () => {
    expect(() => resolveProfile(twoProfiles, "nope")).toThrow(
      /profile "nope" not found \(available: default, short8k\)/,
    );
  });

  // Renaming profiles and forgetting defaultProfile used to make every host
  // refuse to start over a name that only picks which profile is first.
  it("falls back to the first profile when defaultProfile is stale", () => {
    const resolved = resolveProfile({
      defaultProfile: "renamed-away",
      profiles: twoProfiles.profiles,
    });
    expect(resolved.name).toBe("default");
    expect(resolved.fallbackFrom).toBe("renamed-away");
  });

  it("falls back to the first profile when no profile is called 'default'", () => {
    const resolved = resolveProfile({
      profiles: {
        "qwen3.6-35B-A3B": { model: { apiBase: "http://127.0.0.1:8080/v1" } },
        "qwen3.8-MAX": { model: { apiBase: "https://example.invalid/v1" } },
      },
    });
    expect(resolved.name).toBe("qwen3.6-35B-A3B");
    expect(resolved.fallbackFrom).toBe(DEFAULT_PROFILE_NAME);
  });

  // The substitution is for names the document implied, never for one the
  // caller stated: an explicit request that cannot be honored stays an error.
  it("does not substitute for an explicitly requested profile", () => {
    expect(() =>
      resolveProfile({ profiles: twoProfiles.profiles }, "renamed-away"),
    ).toThrow(/profile "renamed-away" not found/);
  });

  it("validates every profile, not just the selected one", () => {
    expect(() =>
      resolveProfile({
        defaultProfile: "default",
        profiles: {
          default: {},
          broken: { tools: { fileWritesPolicy: "yolo" } },
        },
      }),
    ).toThrow(/profile "broken"/);
  });

  it("validates defaultProfile even when an explicit override wins", () => {
    expect(() =>
      resolveProfile(
        { defaultProfile: 7, profiles: twoProfiles.profiles },
        "short8k",
      ),
    ).toThrow(ConfigError);
  });

  it("rejects flat legacy documents and unknown root keys", () => {
    expect(() =>
      resolveProfile({ model: { apiBase: "http://x/v1" } }),
    ).toThrow(/unknown key "config.model"/);
    expect(() => resolveProfile({ profiles: [] })).toThrow(ConfigError);
    expect(() => resolveProfile({ profiles: {} })).toThrow(
      /at least one profile/,
    );
  });

  it("treats an empty profile body as all defaults", () => {
    const resolved = resolveProfile({ profiles: { default: null } });
    expect(resolved.config).toEqual(DEFAULT_CONFIG);
  });
});

describe("policyFromConfig", () => {
  const request = { callId: "c1", name: "t", arguments: {} };
  const mutatingSpec = {
    name: "t",
    description: "",
    parameters: {},
    readonly: false,
  };
  const readonlySpec = { ...mutatingSpec, readonly: true };

  it("always allows readonly tools", async () => {
    const policy = policyFromConfig({
      fileWritesPolicy: "deny",
      terminalPolicy: "deny",
      mcpPolicy: "deny",
      shell: "auto",
    });
    expect((await policy(request, readonlySpec)).ruling).toBe("allowed");
  });

  const base = { terminalPolicy: "ask", mcpPolicy: "ask", shell: "auto" } as const;

  it("maps ask/allow/deny for mutating tools", async () => {
    expect(
      (
        await policyFromConfig({ ...base, fileWritesPolicy: "ask" })(
          request,
          mutatingSpec,
        )
      ).ruling,
    ).toBe("needs_confirmation");
    expect(
      (
        await policyFromConfig({ ...base, fileWritesPolicy: "allow" })(
          request,
          mutatingSpec,
        )
      ).ruling,
    ).toBe("allowed");
    expect(
      (
        await policyFromConfig({ ...base, fileWritesPolicy: "deny" })(
          request,
          mutatingSpec,
        )
      ).ruling,
    ).toBe("denied");
  });

  it("routes terminal tools through terminalPolicy, not fileWritesPolicy", async () => {
    const terminalSpec = { ...mutatingSpec, category: "terminal" as const };
    const policy = policyFromConfig({
      fileWritesPolicy: "allow",
      terminalPolicy: "deny",
      mcpPolicy: "allow",
      shell: "auto",
    });
    const decision = await policy(request, terminalSpec);
    expect(decision.ruling).toBe("denied");
    expect(decision.reason).toContain("terminalPolicy");
    // File tools still follow fileWritesPolicy.
    expect((await policy(request, mutatingSpec)).ruling).toBe("allowed");
  });

  it("routes mcp tools through mcpPolicy for all three verdicts", async () => {
    const mcpSpec = { ...mutatingSpec, category: "mcp" as const };
    for (const [mcpPolicy, ruling] of [
      ["ask", "needs_confirmation"],
      ["allow", "allowed"],
      ["deny", "denied"],
    ] as const) {
      const decision = await policyFromConfig({
        fileWritesPolicy: "allow",
        terminalPolicy: "allow",
        mcpPolicy,
        shell: "auto",
      })(request, mcpSpec);
      expect(decision.ruling).toBe(ruling);
      if (ruling !== "allowed") expect(decision.reason).toContain("mcpPolicy");
    }
  });

  it("never lets a readonly claim bypass mcpPolicy admission", async () => {
    // An MCP adapter is never readonly by construction, but a bug or a
    // hostile spec must still fail closed: category wins over readonly.
    const readonlyMcpSpec = {
      ...mutatingSpec,
      readonly: true,
      category: "mcp" as const,
    };
    const policy = policyFromConfig({
      fileWritesPolicy: "allow",
      terminalPolicy: "allow",
      mcpPolicy: "ask",
      shell: "auto",
    });
    expect((await policy(request, readonlyMcpSpec)).ruling).toBe(
      "needs_confirmation",
    );
  });
});

describe("DEFAULT_SYSTEM_MESSAGE", () => {
  it("names the file tools and keeps patch grammar out of the prompt", () => {
    expect(DEFAULT_SYSTEM_MESSAGE).toContain("independently valid edits");
    expect(DEFAULT_SYSTEM_MESSAGE).toContain("Use run_command only for inspection");
    expect(DEFAULT_SYSTEM_MESSAGE).toContain("Never use shell commands, inline Node, or PowerShell");
    expect(DEFAULT_SYSTEM_MESSAGE).toContain("retry with a smaller valid change");
    // Three file tools, and the choice among them is the model's.
    for (const tool of ["write_file", "edit_file", "delete_file"]) {
      expect(DEFAULT_SYSTEM_MESSAGE).toContain(tool);
    }
    // No longer offered, so not named: a prompt that mentions a
    // tool the catalog lacks invites the call.
    expect(DEFAULT_SYSTEM_MESSAGE).not.toContain("apply_patch");
    expect(DEFAULT_SYSTEM_MESSAGE).toContain("MUST go through a file tool");
    expect(DEFAULT_SYSTEM_MESSAGE).not.toContain("*** Begin Patch");
    expect(DEFAULT_SYSTEM_MESSAGE).not.toContain("*** End Patch");
  });
});
