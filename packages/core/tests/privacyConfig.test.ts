/**
 * The `privacy:` section and the abstract consultant: what a profile may send
 * to an external consultant is decided at load time, before any session.
 */

import { describe, expect, it } from "vitest";
import { privacyForWorkspace, privacyOf, resolveProfile, validateConfig } from "../src/config.js";

/** A client profile must ask (or deny) before a web query. */
const clientTools = { webPolicy: "ask" };

const abstract = { mode: "abstract", apiKeyEnv: "ANTHROPIC_API_KEY" };

describe("privacy section", () => {
  it("is internal when absent, masking findings", () => {
    const config = validateConfig({});
    expect(config.privacy).toBeUndefined();
    expect(privacyOf(config)).toEqual({ dataClass: "internal", blockedTerms: [], allowedTerms: [], onFinding: "mask" });
  });

  it("blocks by default in the client class", () => {
    expect(privacyOf(validateConfig({ privacy: { dataClass: "client" }, tools: clientTools })).onFinding).toBe("block");
  });

  it("keeps the terms, trimmed and deduplicated", () => {
    const privacy = validateConfig({
      privacy: { dataClass: "client", blockedTerms: [" Acme ", "Acme", "Project Nebula"], allowedTerms: ["Temporal"], onFinding: "mask" },
      tools: clientTools,
    }).privacy;
    expect(privacy).toEqual({ dataClass: "client", blockedTerms: ["Acme", "Project Nebula"], allowedTerms: ["Temporal"], onFinding: "mask" });
  });

  it("refuses an unknown class, a typo and a term too short to match", () => {
    expect(() => validateConfig({ privacy: { dataClass: "secret" } })).toThrow(/dataClass/);
    expect(() => validateConfig({ privacy: { dataClas: "client" } })).toThrow(/unknown key/);
    expect(() => validateConfig({ privacy: { blockedTerms: ["x"] } })).toThrow(/too short/);
    expect(() => validateConfig({ privacy: { blockedTerms: "Acme" } })).toThrow(/list/);
  });
});

describe("consult under a privacy class", () => {
  it("refuses the dossier consultants outside public, whatever the class", () => {
    for (const body of [{ command: "claude" }, { profile: "remote" }, { editor: "claude-code" }]) {
      expect(() => validateConfig({ consult: body })).toThrow(/mode: abstract/);
      expect(() => validateConfig({ consult: body, privacy: { dataClass: "internal" } })).toThrow(/mode: abstract/);
      expect(() => validateConfig({ consult: body, privacy: { dataClass: "client" } })).toThrow(/mode: abstract/);
      expect(validateConfig({ consult: body, privacy: { dataClass: "public" } }).consult).toBeDefined();
    }
  });

  it("builds the abstract consultant: Claude, no diff, a named key", () => {
    expect(validateConfig({ consult: abstract }).consult).toEqual({
      mode: "abstract",
      model: "claude-opus-5-5",
      apiKeyEnv: "ANTHROPIC_API_KEY",
      maxCalls: 3,
      timeoutMs: 600_000,
      maxDiffChars: 0,
      maxTokens: 16_000,
    });
  });

  it("requires the key variable and refuses a key-looking value", () => {
    expect(() => validateConfig({ consult: { mode: "abstract" } })).toThrow(/apiKeyEnv/);
    expect(() => validateConfig({ consult: { mode: "abstract", apiKeyEnv: "sk-ant-abc" } })).toThrow(/environment variable/);
  });

  it("accepts only Claude models, an https base URL and no diff", () => {
    expect(() => validateConfig({ consult: { ...abstract, model: "glm-5.3" } })).toThrow(/Claude model/);
    expect(validateConfig({ consult: { ...abstract, model: "claude-fable-5-2" } }).consult?.model).toBe("claude-fable-5-2");
    expect(() => validateConfig({ consult: { ...abstract, baseUrl: "http://gateway.example" } })).toThrow(/https/);
    expect(() => validateConfig({ consult: { ...abstract, baseUrl: "https://u:p@gateway.example" } })).toThrow(/credentials/);
    expect(() => validateConfig({ consult: { ...abstract, maxDiffChars: 1000 } })).toThrow(/maxDiffChars/);
    expect(validateConfig({ consult: { ...abstract, maxDiffChars: 0 } }).consult?.maxDiffChars).toBe(0);
  });

  it("refuses a process, a profile, an editor or a session in the abstract mode", () => {
    for (const key of ["command", "profile", "editor", "session"]) {
      expect(() => validateConfig({ consult: { ...abstract, [key]: "x" } })).toThrow(new RegExp(`consult.${key}`));
    }
  });

  it("refuses the abstract-only keys without the abstract mode", () => {
    expect(() =>
      validateConfig({ consult: { command: "claude", apiKeyEnv: "K" }, privacy: { dataClass: "public" } }),
    ).toThrow(/needs "consult.mode: abstract"/);
  });

  it("needs a declared retention in the client class", () => {
    expect(() => validateConfig({ consult: abstract, privacy: { dataClass: "client" }, tools: clientTools })).toThrow(/retention/);
    const config = validateConfig({
      consult: { ...abstract, retention: "30 days, commercial API organization" },
      privacy: { dataClass: "client", blockedTerms: ["Acme"] },
      tools: clientTools,
    });
    expect(config.consult?.retention).toBe("30 days, commercial API organization");
  });

  it("fails the whole file when one profile breaks the rule", async () => {
    const { resolveProfile } = await import("../src/config.js");
    expect(() =>
      resolveProfile({
        profiles: {
          home: { consult: { command: "claude" }, privacy: { dataClass: "public" } },
          work: { consult: { command: "claude" }, privacy: { dataClass: "client" } },
        },
      }, "home"),
    ).toThrow(/work/);
  });
});

describe("the client class beyond the consultant (review follow-up, C1)", () => {
  it("refuses web tools admitted without asking, the default included", () => {
    expect(() => validateConfig({ privacy: { dataClass: "client" } })).toThrow(/webPolicy/);
    expect(() => validateConfig({ privacy: { dataClass: "client" }, tools: { webPolicy: "allow" } })).toThrow(/webPolicy/);
    expect(validateConfig({ privacy: { dataClass: "client" }, tools: { webPolicy: "ask" } }).tools.webPolicy).toBe("ask");
    expect(validateConfig({ privacy: { dataClass: "client" }, tools: { webPolicy: "deny" } }).tools.webPolicy).toBe("deny");
    // The other classes keep today's default.
    expect(validateConfig({ privacy: { dataClass: "internal" } }).tools.webPolicy).toBe("allow");
  });

  const local = { apiBase: "http://127.0.0.1:8080/v1" };
  const document = (worker: Record<string, unknown>) => ({
    profiles: {
      work: { model: local, privacy: { dataClass: "client" }, tools: clientTools, delegate: { profiles: ["helper"] } },
      helper: { model: worker },
    },
  });

  it("delegates client work only to workers on the same endpoint", () => {
    expect(resolveProfile(document({ apiBase: "http://127.0.0.1:8080/v1", model: "other" }), "work").name).toBe("work");
    expect(() => resolveProfile(document({ apiBase: "http://other.example:8080/v1" }), "work")).toThrow(/another endpoint/);
    expect(() => resolveProfile(document({ provider: "anthropic", apiBase: "https://api.anthropic.com", apiKeyEnv: "ANTHROPIC_API_KEY" }), "work")).toThrow(
      /Anthropic API/,
    );
    expect(() => resolveProfile(document({ apiBase: "https://cloud.example/v1" }), "helper")).toThrow(/profile "work"/);
  });

  it("validates privacy.clientRoots and applies the union to every profile", () => {
    expect(() => validateConfig({ privacy: { clientRoots: ["clients"] } })).toThrow(/absolute/);
    expect(() => validateConfig({ privacy: { clientRoots: [] } })).toThrow(/non-empty/);
    const resolved = resolveProfile(
      {
        profiles: {
          home: { privacy: { dataClass: "public" } },
          other: { privacy: { clientRoots: ["~/clients/", "/srv/work"] } },
        },
      },
      "home",
    );
    expect(resolved.config.clientRoots).toEqual(["~/clients", "/srv/work"]);
  });

  it("holds a workspace inside a client root to the client class, whatever the profile", () => {
    const config = { privacy: { ...privacyOf({}), dataClass: "public" as const }, clientRoots: ["~/clients", "/srv/work"] };
    expect(privacyForWorkspace(config, "/home/user/clients/acme/app", "/home/user")).toMatchObject({ dataClass: "client", onFinding: "block", forcedByRoot: true });
    expect(privacyForWorkspace(config, "/srv/work", "/home/user").dataClass).toBe("client");
    expect(privacyForWorkspace(config, "/srv/workshop", "/home/user").dataClass).toBe("public");
    expect(privacyForWorkspace(config, "/home/user/personal", "/home/user")).toMatchObject({ dataClass: "public", forcedByRoot: false });
    expect(privacyForWorkspace({ clientRoots: ["C:\\Clients"] }, "c:\\clients\\acme", "C:\\Users\\u").dataClass).toBe("client");
  });
});
