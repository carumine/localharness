/**
 * The `privacy:` section decides which web tools are offered and how client
 * workspaces are recognized before any session.
 */

import { describe, expect, it } from "vitest";
import { privacyForWorkspace, privacyOf, resolveProfile, validateConfig } from "../src/config.js";

/** A client profile must ask (or deny) before a web query. */
const clientTools = { webPolicy: "ask" };

describe("privacy section", () => {
  it("is internal when absent", () => {
    const config = validateConfig({});
    expect(config.privacy).toBeUndefined();
    expect(privacyOf(config)).toEqual({ dataClass: "internal" });
  });

  it("keeps the client class", () => {
    expect(privacyOf(validateConfig({ privacy: { dataClass: "client" }, tools: clientTools })).dataClass).toBe("client");
  });

  it("refuses an unknown class and a typo", () => {
    expect(() => validateConfig({ privacy: { dataClass: "secret" } })).toThrow(/dataClass/);
    expect(() => validateConfig({ privacy: { dataClas: "client" } })).toThrow(/unknown key/);
  });
});

describe("the client class", () => {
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
    expect(privacyForWorkspace(config, "/home/user/clients/acme/app", "/home/user")).toMatchObject({ dataClass: "client", forcedByRoot: true });
    expect(privacyForWorkspace(config, "/srv/work", "/home/user").dataClass).toBe("client");
    expect(privacyForWorkspace(config, "/srv/workshop", "/home/user").dataClass).toBe("public");
    expect(privacyForWorkspace(config, "/home/user/personal", "/home/user")).toMatchObject({ dataClass: "public", forcedByRoot: false });
    expect(privacyForWorkspace({ clientRoots: ["C:\\Clients"] }, "c:\\clients\\acme", "C:\\Users\\u").dataClass).toBe("client");
  });
});
