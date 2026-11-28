/**
 * The root-level machine settings: `mirror:`, `remote:` and `webHost:` next to
 * `profiles:`, validated as strictly as a profile section and carried on every
 * resolved profile.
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
      mirror: { url: "http://hub.example:8080/", tokenFile: "~/.localharness/mirror.token" },
    };
    const expected = { mirror: { url: "http://hub.example:8080", tokenFile: "~/.localharness/mirror.token" } };
    expect(resolveProfile(raw, "a").hostSettings).toEqual(expected);
    expect(resolveProfile(raw, "b").hostSettings).toEqual(expected);
    // The fallback path carries them too.
    expect(resolveProfile({ ...raw, defaultProfile: "gone" }).hostSettings).toEqual(expected);
  });

  it("refuse unknown root keys and unknown keys inside each section", () => {
    expect(() => resolveProfile(doc({ mirorr: {} }))).toThrow(/unknown key "config.mirorr"/u);
    expect(() => settings({ mirror: { urll: "x" } })).toThrow(/unknown key "mirror.urll"/u);
    expect(() => settings({ remote: { url: "http://a:1", token: "x" } })).toThrow(ConfigError);
    expect(() => settings({ webHost: { noAuth: true } })).toThrow(/unknown key "webHost.noAuth"/u);
    expect(() => settings({ webHost: { mirror: { token: "x" } } })).toThrow(/webHost.mirror.token/u);
    // A typo in the machine settings fails whichever profile is requested.
    expect(() => resolveProfile(doc({ remote: { url: "ftp://x" } }), "local")).toThrow(ConfigError);
  });

  describe("mirror", () => {
    it("takes the four keys of the VS Code settings", () => {
      expect(
        settings({
          mirror: { url: "https://hub.example/prefix/", tokenFile: "/etc/lh/mirror.token", host: " laptop ", redact: true },
        }),
      ).toEqual({
        mirror: { url: "https://hub.example/prefix", tokenFile: "/etc/lh/mirror.token", host: "laptop", redact: true },
      });
      expect(settings({ mirror: { host: "laptop" } })).toEqual({ mirror: { host: "laptop" } });
    });

    it("keeps url and tokenFile together", () => {
      expect(() => settings({ mirror: { url: "http://hub.example" } })).toThrow(/mirror.tokenFile" is required/u);
      expect(() => settings({ mirror: { tokenFile: "~/t" } })).toThrow(/mirror.url" is required/u);
    });

    it("refuses a token in the URL, a relative token path and wrong types", () => {
      expect(() => settings({ mirror: { url: "http://u:p@hub.example", tokenFile: "~/t" } })).toThrow(/credentials/u);
      expect(() => settings({ mirror: { url: "ftp://hub.example", tokenFile: "~/t" } })).toThrow(ConfigError);
      expect(() => settings({ mirror: { url: "http://hub.example", tokenFile: "mirror.token" } })).toThrow(
        /absolute path or start with ~/u,
      );
      expect(() => settings({ mirror: { redact: "on" } })).toThrow(/must be a boolean/u);
      expect(() => settings({ mirror: { host: "x".repeat(61) } })).toThrow(/at most 60/u);
    });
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
            resumeLast: true,
            notifications: {
              vapidKeyFile: "~/.localharness/web-push/vapid.json",
              vapidSubject: "mailto:me@example.org",
              webhook: "https://ntfy.example.org/lh",
            },
            mirror: { tokenFile: "~/.localharness/mirror.token", retentionDays: 14, maxMb: 4096 },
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
          resumeLast: true,
          notifications: {
            vapidKeyFile: "~/.localharness/web-push/vapid.json",
            vapidSubject: "mailto:me@example.org",
            webhook: "https://ntfy.example.org/lh",
          },
          mirror: { tokenFile: "~/.localharness/mirror.token", retentionDays: 14, maxMb: 4096 },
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
      expect(() => settings({ webHost: { notifications: { vapidSubject: "me@example.org" } } })).toThrow(
        /mailto:/u,
      );
      expect(() => settings({ webHost: { notifications: { webhook: "https://u:p@ntfy.example" } } })).toThrow(
        /credentials/u,
      );
    });

    it("needs the token of each hub it turns on", () => {
      expect(() => settings({ webHost: { mirror: { retentionDays: 3 } } })).toThrow(/webHost.mirror.tokenFile/u);
      expect(() => settings({ webHost: { mirror: { tokenFile: "~/t", maxMb: 8 } } })).toThrow(/>= 16/u);
      expect(() => settings({ webHost: { published: { baseUrl: "https://x.example/a" } } })).toThrow(
        /webHost.published.tokenFile/u,
      );
      expect(() => settings({ webHost: { published: { tokenFile: "~/t" } } })).toThrow(
        /webHost.published.baseUrl" is required/u,
      );
    });
  });
});
