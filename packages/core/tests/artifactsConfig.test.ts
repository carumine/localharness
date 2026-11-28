/**
 * `artifacts:`: off unless a profile enables it, one bind address and never a
 * wildcard, a folder that does not depend on the working directory.
 */

import { describe, expect, it } from "vitest";
import { ConfigError, policyFromConfig, validateConfig } from "../src/config.js";

const artifacts = (body: Record<string, unknown>) => validateConfig({ artifacts: body }).artifacts;

describe("artifacts config", () => {
  it("is absent by default and when disabled", () => {
    expect(validateConfig({}).artifacts).toBeUndefined();
    expect(artifacts({ enabled: false })).toBeUndefined();
    expect(() => artifacts({})).toThrow(ConfigError);
  });

  it("defaults the port and keeps a named host and folder", () => {
    expect(artifacts({ enabled: true })).toEqual({ serverPort: 8087 });
    expect(
      artifacts({ enabled: true, directory: "~/pagine", serverHost: "100.64.0.7", serverPort: 9001 }),
    ).toEqual({ directory: "~/pagine", serverHost: "100.64.0.7", serverPort: 9001 });
  });

  it("refuses wildcard binds, relative folders, bad ports and unknown keys", () => {
    for (const host of ["0.0.0.0", "::", "*", ""]) {
      expect(() => artifacts({ enabled: true, serverHost: host })).toThrow(ConfigError);
    }
    expect(() => artifacts({ enabled: true, directory: "pagine" })).toThrow(ConfigError);
    expect(() => artifacts({ enabled: true, serverPort: 0 })).toThrow(ConfigError);
    expect(() => artifacts({ enabled: true, open: true })).toThrow(ConfigError);
  });

  describe("hub", () => {
    const hub = (body: Record<string, unknown>) =>
      artifacts({ enabled: true, hub: body });

    it("is absent without the section", () => {
      expect(artifacts({ enabled: true }).hub).toBeUndefined();
    });

    it("takes the hub's route, token file and public base", () => {
      expect(
        hub({
          url: "https://chat.example.org/api/published",
          tokenFile: "~/.localharness/hub.token",
          publicBaseUrl: "https://art.example.org/pages/",
        }),
      ).toEqual({
        serverPort: 8087,
        hub: {
          url: "https://chat.example.org/api/published",
          tokenFile: "~/.localharness/hub.token",
          publicBaseUrl: "https://art.example.org/pages",
        },
      });
    });

    it("defaults the public base to the hub's origin plus /a", () => {
      expect(
        hub({ url: "http://192.0.2.20:4317/api/published", tokenFile: "/run/secrets/hub" }).hub,
      ).toEqual({
        url: "http://192.0.2.20:4317/api/published",
        tokenFile: "/run/secrets/hub",
        publicBaseUrl: "http://192.0.2.20:4317/a",
      });
    });

    it("requires a token file: an unauthenticated write would let anyone replace the page a user opens", () => {
      expect(() => hub({ url: "https://chat.example.org/api/published" })).toThrow(ConfigError);
      expect(() =>
        hub({ url: "https://chat.example.org/api/published", tokenFile: "  " }),
      ).toThrow(ConfigError);
      expect(() =>
        hub({ url: "https://chat.example.org/api/published", tokenFile: "hub.token" }),
      ).toThrow(ConfigError);
    });

    it("refuses relative URLs, other schemes, credentials in the URL, queries and empty hosts", () => {
      const tokenFile = "/run/secrets/hub";
      for (const url of [
        "/api/published",
        "ftp://hub.example.org/api",
        "https://user:secret@hub.example.org/api",
        "https://hub.example.org/api?token=abc",
        "https://hub.example.org/api#x",
        "https://",
        "https://0.0.0.0/api",
        "not a url",
      ]) {
        expect(() => hub({ url, tokenFile })).toThrow(ConfigError);
      }
      expect(() =>
        hub({
          url: "https://hub.example.org/api",
          tokenFile,
          publicBaseUrl: "pages",
        }),
      ).toThrow(ConfigError);
    });

    it("refuses unknown hub keys", () => {
      expect(() =>
        hub({
          url: "https://hub.example.org/api",
          tokenFile: "/run/secrets/hub",
          serverHost: "0.0.0.0",
        }),
      ).toThrow(ConfigError);
    });
  });

  it("admits artifact tools without asking, like memory tools", async () => {
    const config = validateConfig({ tools: { fileWritesPolicy: "ask" } });
    const ruling = await policyFromConfig(config.tools)(
      { id: "1", name: "artifact_publish", arguments: {} },
      { name: "artifact_publish", description: "", parameters: {}, readonly: false, category: "artifacts" },
    );
    expect(ruling.ruling).toBe("allowed");
  });

  it("denies publishing when the profile denies file writes", async () => {
    const config = validateConfig({ tools: { fileWritesPolicy: "deny" } });
    const ruling = await policyFromConfig(config.tools)(
      { id: "1", name: "artifact_publish", arguments: {} },
      { name: "artifact_publish", description: "", parameters: {}, readonly: false, category: "artifacts" },
    );
    expect(ruling.ruling).toBe("denied");
  });
});
