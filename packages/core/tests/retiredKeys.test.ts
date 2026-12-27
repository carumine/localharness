import { describe, expect, it } from "vitest";
import {
  ConfigError,
  RETIRED_KEYS,
  resolveProfile,
  stripRetiredKeys,
  validateConfig,
} from "../src/config.js";

const PROFILE_RETIRED_KEYS = RETIRED_KEYS.filter(
  (key) => key !== "mirror" && key !== "webHost.mirror",
);

function profileWithRetiredKeys() {
  return {
    consult: { old: "value" },
    delegate: { profiles: ["old"], maxCalls: "old" },
    privacy: {
      dataClass: "public",
      clientRoots: ["~/clients"],
      blockedTerms: { old: "value" },
      allowedTerms: "old",
      onFinding: { old: "value" },
    },
    memory: {
      enabled: true,
      codeIndex: false,
      embeddings: { apiBase: "not a URL", timeoutMs: "old" },
    },
    agent: {
      contextEpoch: "old",
      toolRouting: ["old"],
      observationProjection: { nested: true },
      stagnation: null,
      progressNudge: 42,
      reanchorPolicy: "old",
      maxToolDepth: { nested: true },
      maxReadOnlyDepth: [1, 2],
      maxIdenticalCalls: 7,
      turnCost: { old: "value" },
    },
    editing: {
      maxReadFileChars: "old",
      malformedToolCallRetries: "old",
    },
    model: {
      topK: "old",
      topP: "old",
      repeatPenalty: "old",
      repeatLastN: "old",
      dryMultiplier: "old",
      preserveThinking: "old",
      maxOutputTokens: "old",
    },
    transcripts: { maxTotalBytes: "old" },
    web: { fetch: { old: "value" } },
    browser: {
      enabled: true,
      executable: "/opt/chrome/chrome",
      headless: false,
      allowedOrigins: ["loopback", "https://app.test.example"],
      secretsFile: "~/browser-secrets.env",
      allowLiteralPasswords: true,
      ignoreHttpsErrors: true,
      outputDir: "artifacts/browser",
      snapshotMaxChars: 12_000,
      settleMs: 500,
      settleMaxMs: 5_000,
      idleCloseMs: 60_000,
      extraInteractive: [".legacy-action"],
    },
    tools: {
      // Retired values are deliberately not valid current values: loading must
      // not validate or interpret them.
      browserPolicy: { old: "value" },
      backgroundProcesses: { old: "value" },
      extendedCodeIntelligence: { old: "value" },
      delegationPolicy: { old: "value" },
    },
  };
}

describe("retired configuration keys", () => {
  it("loads every retired key, including complete browser and memory sections, without validating values", () => {
    const config = validateConfig(profileWithRetiredKeys());

    expect(config.retiredKeys).toEqual(PROFILE_RETIRED_KEYS);
    expect(config.retiredKeys).toContain("memory.codeIndex");
    expect(config.retiredKeys).toContain("memory.embeddings");
    expect(config).not.toHaveProperty("browser");
    expect(config.tools).not.toHaveProperty("browserPolicy");
    expect(config).toEqual({
      ...validateConfig({
        privacy: { dataClass: "public", clientRoots: ["~/clients"] },
        memory: { enabled: true },
      }),
      retiredKeys: [...PROFILE_RETIRED_KEYS],
    });
  });

  it("loads the same retired keys inside a named profile", () => {
    const resolved = resolveProfile({ profiles: { default: profileWithRetiredKeys() } });

    expect(resolved.name).toBe("default");
    expect(resolved.config.retiredKeys).toEqual(PROFILE_RETIRED_KEYS);
    expect(resolved.config).not.toHaveProperty("consult");
    expect(resolved.config.privacy).toEqual({
      dataClass: "public",
      clientRoots: ["~/clients"],
    });
  });

  it("retires mirror at the document root but not inside a profile", () => {
    const resolved = resolveProfile({
      mirror: { invalid: "not validated" },
      profiles: { default: {} },
    });
    expect(resolved.config.retiredKeys).toContain("mirror");
    expect(() =>
      resolveProfile({ profiles: { default: { mirror: { invalid: true } } } }),
    ).toThrow(/unknown key/);
  });

  it("retires webHost.mirror at the document root but not inside a profile", () => {
    const resolved = resolveProfile({
      webHost: { mirror: { invalid: "not validated" } },
      profiles: { default: {} },
    });
    expect(resolved.config.retiredKeys).toContain("webHost.mirror");
    expect(resolved.hostSettings).toEqual({ webHost: {} });
    expect(() =>
      resolveProfile({ profiles: { default: { webHost: { mirror: { invalid: true } } } } }),
    ).toThrow(/unknown key/);
  });

  it("still rejects unknown keys beside retired keys", () => {
    const profile = profileWithRetiredKeys();

    expect(() =>
      validateConfig({
        ...profile,
        model: { ...profile.model, nonEsiste: 1 },
      }),
    ).toThrow(ConfigError);
  });

  it("does not mutate the input and preserves untouched references", () => {
    const retained = { value: 1 };
    const raw = {
      agent: {
        contextEpoch: "old",
        maxIdenticalCalls: 4,
      },
      model: { retained },
    };
    const before = structuredClone(raw);

    const result = stripRetiredKeys(raw);

    expect(raw).toEqual(before);
    expect(result.retiredKeys).toEqual(["agent"]);
    expect(result.config).not.toBe(raw);
    const cleaned = result.config as typeof raw;
    expect(cleaned.agent).toBeUndefined();
    expect(cleaned.model.retained).toBe(retained);
  });

  it("strips nested leaves at any depth without inspecting their values", () => {
    const retained = { value: 1 };
    const raw = {
      tools: {
        nested: { x: { not: "validated" } },
        keep: retained,
      },
      memory: { deep: { y: ["not", "validated"] } },
      web: { fetch: "not a fetch section", allowPrivateNetwork: true },
    };
    const before = structuredClone(raw);

    const result = stripRetiredKeys(raw, [
      "tools.nested.x",
      "memory.deep.y",
      "web.fetch",
      "tools.nested.x",
    ]);

    expect(raw).toEqual(before);
    expect(result.retiredKeys).toEqual([
      "tools.nested.x",
      "memory.deep.y",
      "web.fetch",
    ]);
    expect(result.config).toEqual({
      tools: { nested: {}, keep: retained },
      memory: { deep: {} },
      web: { allowPrivateNetwork: true },
    });
    const cleaned = result.config as typeof raw;
    expect(cleaned.tools.keep).toBe(retained);
  });

  it("strips a whole section from a profile without validating it", () => {
    const retained = { value: 1 };
    const raw = {
      browser: { invalid: "not a browser configuration" },
      agent: { retained },
    };
    const before = structuredClone(raw);

    const result = stripRetiredKeys(raw, ["browser", "browser"]);

    expect(raw).toEqual(before);
    expect(result.retiredKeys).toEqual(["browser"]);
    expect(result.config).toEqual({ agent: { retained } });
    const cleaned = result.config as typeof raw;
    expect(cleaned.agent.retained).toBe(retained);
  });

  it("strips a root section beside profiles without validating it", () => {
    const raw = {
      profiles: {
        default: { agent: { maxIdenticalCalls: 4 } },
      },
      mirror: { invalid: "not a mirror configuration" },
    };
    const before = structuredClone(raw);

    const result = stripRetiredKeys(raw, ["mirror", "mirror"]);

    expect(raw).toEqual(before);
    expect(result.retiredKeys).toEqual(["mirror"]);
    expect(result.config).toEqual({
      profiles: { default: { agent: { maxIdenticalCalls: 4 } } },
    });
  });

  it("does not add retiredKeys to the default config", () => {
    expect(validateConfig(undefined)).not.toHaveProperty("retiredKeys");
  });
});
