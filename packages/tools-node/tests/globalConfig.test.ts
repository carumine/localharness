/**
 * Global YAML config loader: one ~/.localharness/config.yaml for every
 * workspace. Missing file → defaults; malformed YAML, unknown keys or a
 * missing profile must fail at startup, never degrade silently.
 */

import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, DEFAULT_CONFIG } from "@localharness/core";
import {
  endpointLocation,
  loadGlobalConfig,
  loadGlobalConfigCatalog,
  loadHostSettings,
  modelApiKey,
  parseGlobalConfigCatalogText,
  parseGlobalConfigText,
  profileCards,
} from "../src/config/globalConfig.js";

describe("endpointLocation", () => {
  it("calls loopback local and everything else remote", () => {
    expect(endpointLocation("http://127.0.0.1:8080/v1")).toBe("local");
    expect(endpointLocation("http://localhost:8080/v1")).toBe("local");
    expect(endpointLocation("http://[::1]:8080/v1")).toBe("local");
    expect(endpointLocation("https://dashscope.aliyuncs.com/compatible-mode/v1")).toBe(
      "remote",
    );
    // A LAN address is remote: the code leaves this machine.
    expect(endpointLocation("http://192.168.50.20:8080/v1")).toBe("remote");
    // 0.0.0.0 as an apiBase still means "this machine", and hostname
    // comparison is case-insensitive: URL hostnames arrive lowercase.
    expect(endpointLocation("http://0.0.0.0:8080/v1")).toBe("local");
    expect(endpointLocation("http://LOCALHOST:8080/v1")).toBe("local");
    // Empty means unparseable, and unparseable stays remote.
    expect(endpointLocation("")).toBe("remote");
    // Unparseable means unproven, and unproven must not read as local.
    expect(endpointLocation("not a url")).toBe("remote");
  });
});

describe("profileCards", () => {
  it("projects name, model and location, and never a key", () => {
    const cards = profileCards([
      {
        name: "local",
        config: {
          ...DEFAULT_CONFIG,
          model: {
            ...DEFAULT_CONFIG.model,
            apiBase: "http://127.0.0.1:8080/v1",
            model: "gemma",
          },
        },
        path: "/config.yaml",
        source: "defaults",
      },
      {
        name: "cloud",
        config: {
          ...DEFAULT_CONFIG,
          model: {
            ...DEFAULT_CONFIG.model,
            apiBase: "https://dashscope.aliyuncs.com/compatible-mode/v1",
          },
        },
        path: "/config.yaml",
        source: "defaults",
      },
    ]);
    expect(cards).toEqual([
      { name: "local", model: "gemma", location: "local" },
      { name: "cloud", location: "remote" },
    ]);
  });
});

describe("modelApiKey", () => {
  it("reads only the named environment variable and fails when it is absent", () => {
    expect(
      modelApiKey(
        { apiBase: "https://example.test/v1", apiKeyEnv: "QWEN_API_KEY" },
        { QWEN_API_KEY: "secret" },
      ),
    ).toBe("secret");
    expect(() =>
      modelApiKey(
        { apiBase: "https://example.test/v1", apiKeyEnv: "QWEN_API_KEY" },
        {},
      ),
    ).toThrow(/QWEN_API_KEY.*not set/);
  });
});

const YAML_TWO_PROFILES = [
  "defaultProfile: default",
  "profiles:",
  "  default:",
  "    model:",
  "      apiBase: http://127.0.0.1:8080/v1",
  "      temperature: 0.2",
  "  short8k:",
  "    model:",
  "      apiBase: http://127.0.0.1:9090/v1",
  "",
].join("\n");

describe("parseGlobalConfigText", () => {
  it("parses YAML and resolves the default profile", () => {
    const resolved = parseGlobalConfigText(YAML_TWO_PROFILES, "config.yaml");
    expect(resolved.name).toBe("default");
    expect(resolved.config.model.apiBase).toBe("http://127.0.0.1:8080/v1");
    expect(resolved.config.model.temperature).toBe(0.2);
    // Untouched sections keep their defaults.
    expect(resolved.config.tools).toEqual(DEFAULT_CONFIG.tools);
  });

  it("honors an explicit profile override", () => {
    const resolved = parseGlobalConfigText(
      YAML_TWO_PROFILES,
      "config.yaml",
      "short8k",
    );
    expect(resolved.name).toBe("short8k");
    expect(resolved.config.model.apiBase).toBe("http://127.0.0.1:9090/v1");
  });

  it("wraps YAML syntax errors with the source name", () => {
    expect(() => parseGlobalConfigText("profiles: [", "config.yaml")).toThrow(
      /config\.yaml: invalid YAML:/,
    );
  });

  it("wraps validation errors with the source name", () => {
    expect(() =>
      parseGlobalConfigText("profils: {}", "config.yaml"),
    ).toThrow(/config\.yaml: unknown key "config.profils"/);
  });
});

describe("parseGlobalConfigCatalogText", () => {
  it("returns every validated profile and marks the explicit selection", () => {
    const catalog = parseGlobalConfigCatalogText(
      YAML_TWO_PROFILES,
      "config.yaml",
      "short8k",
    );
    expect(catalog.active.name).toBe("short8k");
    expect(catalog.profiles.map((profile) => profile.name)).toEqual([
      "default",
      "short8k",
    ]);
    expect(catalog.profiles[0]?.config.model.apiBase).toBe(
      "http://127.0.0.1:8080/v1",
    );
  });

  it("keeps the built-in profile for an empty YAML document", () => {
    const catalog = parseGlobalConfigCatalogText("", "config.yaml");
    expect(catalog.active.name).toBe("default");
    expect(catalog.profiles).toHaveLength(1);
    expect(catalog.profiles[0]?.config).toEqual(DEFAULT_CONFIG);
  });
});

describe("loadGlobalConfig", () => {
  it("reads the file named by LOCALHARNESS_CONFIG and reports its origin", async () => {
    const dir = await mkdtemp(join(tmpdir(), "localharness-config-"));
    const path = join(dir, "config.yaml");
    await writeFile(path, YAML_TWO_PROFILES, "utf8");

    const loaded = await loadGlobalConfig({ LOCALHARNESS_CONFIG: path });
    expect(loaded.source).toBe("file");
    expect(loaded.path).toBe(path);
    expect(loaded.name).toBe("default");

    const overridden = await loadGlobalConfig({
      LOCALHARNESS_CONFIG: path,
      LOCALHARNESS_PROFILE: "short8k",
    });
    expect(overridden.name).toBe("short8k");
  });

  it("falls back to built-in defaults when the file is absent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "localharness-config-"));
    const loaded = await loadGlobalConfig({
      LOCALHARNESS_CONFIG: join(dir, "missing.yaml"),
    });
    expect(loaded.source).toBe("defaults");
    expect(loaded.name).toBe("default");
    expect(loaded.config).toEqual(DEFAULT_CONFIG);
  });

  it("rejects a requested profile when the file is absent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "localharness-config-"));
    await expect(
      loadGlobalConfig({
        LOCALHARNESS_CONFIG: join(dir, "missing.yaml"),
        LOCALHARNESS_PROFILE: "short8k",
      }),
    ).rejects.toThrow(ConfigError);
  });

  it("loads all profiles for a host-side selector", async () => {
    const dir = await mkdtemp(join(tmpdir(), "localharness-config-"));
    const path = join(dir, "config.yaml");
    await writeFile(path, YAML_TWO_PROFILES, "utf8");

    const catalog = await loadGlobalConfigCatalog({
      LOCALHARNESS_CONFIG: path,
      LOCALHARNESS_PROFILE: "short8k",
    });
    expect(catalog.active.name).toBe("short8k");
    expect(catalog.profiles.map((profile) => profile.name)).toEqual([
      "default",
      "short8k",
    ]);
    expect(catalog.profiles.every((profile) => profile.source === "file")).toBe(
      true,
    );
  });
});

describe("loadHostSettings", () => {
  const write = async (text: string): Promise<string> => {
    const dir = await mkdtemp(join(tmpdir(), "localharness-host-"));
    const path = join(dir, "config.yaml");
    await writeFile(path, text, "utf8");
    return path;
  };

  it("answers no settings for a missing file or a document without them", async () => {
    const missing = join(tmpdir(), "localharness-host-missing", "config.yaml");
    expect(await loadHostSettings({ LOCALHARNESS_CONFIG: missing })).toEqual({ path: missing });
    const path = await write("profiles:\n  local: {}\n");
    expect(await loadHostSettings({ LOCALHARNESS_CONFIG: path })).toEqual({ path });
  });

  it("reads the machine settings even when a profile is broken", async () => {
    const path = await write(
      [
        "remote:",
        "  url: http://100.64.0.7:4317",
        "profiles:",
        "  local:",
        "    tools: { terminalPolciy: allow }",
        "",
      ].join("\n"),
    );
    expect((await loadHostSettings({ LOCALHARNESS_CONFIG: path })).settings).toEqual({
      remote: { url: "http://100.64.0.7:4317" },
    });
    // The whole catalog still refuses the profile's typo.
    await expect(loadGlobalConfigCatalog({ LOCALHARNESS_CONFIG: path })).rejects.toThrow(ConfigError);
  });

  it("loads a retired root section without validating it and reports its name", async () => {
    const path = await write("mirror:\n  url: [not, a, url]\n");
    expect(await loadHostSettings({ LOCALHARNESS_CONFIG: path })).toEqual({
      path,
      retiredKeys: ["mirror"],
    });
  });

  it("loads and reports the retired receiver section without validating it", async () => {
    const path = await write("webHost:\n  mirror:\n    tokenFile: [not, a, path]\n");
    expect(await loadHostSettings({ LOCALHARNESS_CONFIG: path })).toEqual({
      path,
      settings: { webHost: {} },
      retiredKeys: ["webHost.mirror"],
    });
  });

  it("names the file in a mistake inside the machine settings", async () => {
    const path = await write("remote:\n  url: http://host:4317/path\nprofiles:\n  local: {}\n");
    await expect(loadHostSettings({ LOCALHARNESS_CONFIG: path })).rejects.toThrow(path);
  });

  it("is carried on every profile of the catalog", async () => {
    const path = await write("remote:\n  url: http://100.64.0.7:4317\nprofiles:\n  a: {}\n  b: {}\n");
    const catalog = await loadGlobalConfigCatalog({ LOCALHARNESS_CONFIG: path });
    const expected = { remote: { url: "http://100.64.0.7:4317" } };
    expect(catalog.active.hostSettings).toEqual(expected);
    expect(catalog.profiles.map((profile) => profile.hostSettings)).toEqual([expected, expected]);
  });
});
