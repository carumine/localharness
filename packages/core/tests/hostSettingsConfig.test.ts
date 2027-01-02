/**
 * The root-level machine settings: `remote:` and `webHost:` next to `profiles:`,
 * validated as strictly as a profile section and carried on every resolved
 * profile. The retired sender section is ignored without being validated.
 */

import { describe, expect, it } from "vitest";
import { ConfigError, resolveProfile, validateHostSettings } from "../src/config.js";

const doc = (extra: Record<string, unknown>) => ({ profiles: { local: {} }, ...extra });
const settings = (extra: Record<string, unknown>) => validateHostSettings(doc(extra));

describe("host settings", () => {
  it("are absent from a document that writes none", () => {
    expect(validateHostSettings(undefined)).toBeUndefined();
    expect(validateHostSettings(doc({}))).toBeUndefined();
    expect(resolveProfile(doc({})).hostSettings).toBeUndefined();
  });

  it("ride on every resolved profile, the same whichever is asked for", () => {
    const raw = {
      profiles: { a: {}, b: {} },
      remote: { url: "http://100.64.0.7:4317/" },
    };
    const expected = { remote: { url: "http://100.64.0.7:4317" } };
    expect(resolveProfile(raw, "a").hostSettings).toEqual(expected);
    expect(resolveProfile(raw, "b").hostSettings).toEqual(expected);
    // The fallback path carries them too.
    expect(resolveProfile({ ...raw, defaultProfile: "gone" }).hostSettings).toEqual(expected);
  });

  it("ignores the retired sender root and reports it once", () => {
    const resolved = resolveProfile(doc({ mirror: { invalid: "not a sender configuration" } }), "local");
    expect(resolved.hostSettings).toBeUndefined();
    expect(resolved.config.retiredKeys).toEqual(["mirror"]);
  });

  it("ignores the retired receiver section without validating it and reports it", () => {
    const resolved = resolveProfile(
      doc({ webHost: { mirror: { tokenFile: 42, retentionDays: "old" } } }),
      "local",
    );
    expect(resolved.hostSettings).toEqual({ webHost: {} });
    expect(resolved.config.retiredKeys).toContain("webHost.mirror");
  });

  it("refuse unknown root keys and unknown keys inside each section", () => {
    expect(() => resolveProfile(doc({ mirorr: {} }))).toThrow(/unknown key "config.mirorr"/u);
    expect(settings({ mirror: { urll: "x" } })).toBeUndefined();
    expect(() => settings({ remote: { url: "http://a:1", token: "x" } })).toThrow(ConfigError);
    expect(() => settings({ webHost: { noAuth: true } })).toThrow(/unknown key "webHost.noAuth"/u);
    expect(settings({ webHost: { mirror: { token: "x" } } })).toEqual({ webHost: {} });
    // A typo in the machine settings fails whichever profile is requested.
    expect(() => resolveProfile(doc({ remote: { url: "ftp://x" } }), "local")).toThrow(ConfigError);
  });

  describe("remote", () => {
    it("takes one origin", () => {
      expect(settings({ remote: { url: "https://ws.example-tailnet.ts.net/" } })).toEqual({
        remote: { url: "https://ws.example-tailnet.ts.net" },
      });
      expect(settings({ remote: { url: "http://100.64.0.7:4317" } })).toEqual({
        remote: { url: "http://100.64.0.7:4317" },
      });
    });

    it("takes a private token file path with the webHost path rules", () => {
      expect(
        settings({ remote: { url: "https://ws.example-tailnet.ts.net", authTokenFile: "~/.localharness/remote-token" } }),
      ).toEqual({
        remote: {
          url: "https://ws.example-tailnet.ts.net",
          authTokenFile: "~/.localharness/remote-token",
        },
      });
      expect(() => settings({ remote: { url: "http://host:4317", authTokenFile: "web-token" } })).toThrow(
        /remote.authTokenFile.*absolute path/u,
      );
    });

    it("refuses a path, credentials and an empty section", () => {
      expect(() => settings({ remote: { url: "http://host:4317/chat" } })).toThrow(/without a path/u);
      expect(() => settings({ remote: { url: "http://a:b@host:4317" } })).toThrow(/credentials/u);
      expect(() => settings({ remote: {} })).toThrow(/remote.url" is required/u);
    });
  });

  describe("webHost", () => {
    it("takes one key per flag, nested by topic", () => {
      expect(
        settings({
          webHost: {
            host: "127.0.0.1",
            port: 8080,
            allowedHosts: ["WS.example-tailnet.ts.net", "ws.example-tailnet.ts.net", "100.64.0.7:8080"],
            authTokenFile: "~/.localharness/web-token",
            workspace: "~/src/project",
            resumeLast: true,
            notifications: {
              vapidKeyFile: "~/.localharness/web-push/vapid.json",
              vapidSubject: "mailto:me@example.org",
              webhook: "https://ntfy.example.org/lh",
            },
            published: {
              tokenFile: "~/.localharness/published.token",
              baseUrl: "https://chat.example.org/a/",
              directory: "~/.localharness/published",
              retentionDays: 30,
              maxMb: 512,
            },
          },
        }),
      ).toEqual({
        webHost: {
          host: "127.0.0.1",
          port: 8080,
          allowedHosts: ["ws.example-tailnet.ts.net", "100.64.0.7:8080"],
          authTokenFile: "~/.localharness/web-token",
          workspace: "~/src/project",
          resumeLast: true,
          notifications: {
            vapidKeyFile: "~/.localharness/web-push/vapid.json",
            vapidSubject: "mailto:me@example.org",
            webhook: "https://ntfy.example.org/lh",
          },
          published: {
            tokenFile: "~/.localharness/published.token",
            baseUrl: "https://chat.example.org/a",
            directory: "~/.localharness/published",
            retentionDays: 30,
            maxMb: 512,
          },
        },
      });
    });

    it("refuses what the flags refuse", () => {
      expect(() => settings({ webHost: { port: 70_000 } })).toThrow(ConfigError);
      expect(() => settings({ webHost: { port: "8080" } })).toThrow(/must be a number/u);
      expect(() => settings({ webHost: { host: "http://x/" } })).toThrow(ConfigError);
      expect(() => settings({ webHost: { allowedHosts: "a" } })).toThrow(/must be a list/u);
      expect(() => settings({ webHost: { allowedHosts: ["*.example.org"] } })).toThrow(ConfigError);
      expect(() => settings({ webHost: { authTokenFile: "web-token" } })).toThrow(/absolute path/u);
      expect(() => settings({ webHost: { workspace: "src/project" } })).toThrow(/absolute path/u);
      expect(() => settings({ webHost: { notifications: { vapidSubject: "me@example.org" } } })).toThrow(
        /mailto:/u,
      );
      expect(() => settings({ webHost: { notifications: { webhook: "https://u:p@ntfy.example" } } })).toThrow(
        /credentials/u,
      );
    });

    it("needs the token of each hub it turns on", () => {
      expect(() => settings({ webHost: { published: { baseUrl: "https://x.example/a" } } })).toThrow(
        /webHost.published.tokenFile/u,
      );
      expect(() => settings({ webHost: { published: { tokenFile: "~/t" } } })).toThrow(
        /webHost.published.baseUrl" is required/u,
      );
    });
  });
});
