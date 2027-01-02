import { describe, expect, it } from "vitest";
import {
  DEFAULT_WEB_HOST,
  DEFAULT_WEB_PORT,
  isLoopbackAddress,
  parseWebOptions,
  WebUsageError,
} from "../src/options.js";

describe("web options", () => {
  it("uses the loopback defaults", () => {
    expect(parseWebOptions([])).toEqual({
      port: DEFAULT_WEB_PORT,
      host: DEFAULT_WEB_HOST,
      allowedHosts: [],
      help: false,
    });
  });

  it("requires and normalizes an allowlist for a non-loopback bind", () => {
    expect(() => parseWebOptions(["--host", "0.0.0.0"])).toThrow(
      /requires at least one --allowed-host/,
    );
    expect(
      parseWebOptions([
        "--host", "0.0.0.0",
        "--allowed-host", "Chat.Example.org",
        "--allowed-host", "chat.example.org",
        "--auth-token-file", "/home/user/.localharness/web-token",
      ]),
    ).toMatchObject({
      host: "0.0.0.0",
      allowedHosts: ["chat.example.org"],
    });
    expect(isLoopbackAddress("[::1]")).toBe(true);
  });

  it("refuses a non-loopback bind without a token unless --no-auth says so", () => {
    const network = ["--host", "100.64.0.10", "--allowed-host", "100.64.0.10:4317"];
    expect(() => parseWebOptions(network)).toThrow(WebUsageError);
    expect(() => parseWebOptions(network)).toThrow(/requires --auth-token-file.*--no-auth/);
    expect(parseWebOptions([...network, "--auth-token-file", "/home/user/token"])).toMatchObject({
      authTokenFile: "/home/user/token",
    });
    const open = parseWebOptions([...network, "--no-auth"]);
    expect(open).toMatchObject({ host: "100.64.0.10", noAuth: true });
    expect(open.authTokenFile).toBeUndefined();
    expect(() => parseWebOptions([...network, "--no-auth", "--auth-token-file", "/home/user/token"])).toThrow(
      /cannot be used together/,
    );
    // Loopback needs neither; --help is never refused for it.
    expect(parseWebOptions(["--allowed-host", "workstation.example-tailnet.ts.net"]).noAuth).toBeUndefined();
    expect(parseWebOptions(["--host", "0.0.0.0", "--allowed-host", "a.example", "--help"]).help).toBe(true);
    expect(parseWebOptions(["--host", "0.0.0.0", "--version"]).version).toBe(true);
  });

  it("accepts an explicit profile and ephemeral port", () => {
    expect(
      parseWebOptions(["--profile", "local", "--port", "0"]),
    ).toMatchObject({
      profile: "local",
      port: 0,
    });
  });

  it("accepts a project workspace and requires its value", () => {
    expect(parseWebOptions(["--workspace", "project"])).toMatchObject({ workspace: "project" });
    expect(() => parseWebOptions(["--workspace"])).toThrow(/requires a value/);
    expect(() => parseWebOptions(["--workspace", ""])).toThrow(/requires a directory/);
  });

  it("rejects unknown flags and invalid ports", () => {
    expect(() => parseWebOptions(["--listen", "0.0.0.0"])).toThrow(WebUsageError);
    expect(() => parseWebOptions(["--port", "65536"])).toThrow(/between 0 and 65535/);
    expect(() => parseWebOptions(["--port", "1.5"])).toThrow(/integer/);
    expect(() => parseWebOptions(["--allowed-host", "*.example.org"])).toThrow(
      /optional port/,
    );
  });

  it("reads the startup chat: one id, or the last one, never both", () => {
    const id = "2026-01-01T09-00-00-000Z-web-chat.jsonl";
    expect(parseWebOptions(["--resume", id])).toMatchObject({ resume: id });
    expect(parseWebOptions(["--resume-last"])).toMatchObject({ resumeLast: true });
    expect(parseWebOptions([])).not.toHaveProperty("resumeLast");
    expect(() => parseWebOptions(["--resume", id, "--resume-last"])).toThrow(/cannot be used together/);
    expect(() => parseWebOptions(["--resume", "../elsewhere.jsonl"])).toThrow(/chat id/);
    expect(() => parseWebOptions(["--resume"])).toThrow(/requires a value/);
  });

  it("reads the notification options and refuses malformed ones", () => {
    expect(
      parseWebOptions([
        "--vapid-key-file", "/home/user/.localharness/push.json",
        "--vapid-subject", "mailto:me@example.com",
        "--notify-webhook", "https://ntfy.example/localharness",
      ]),
    ).toMatchObject({
      vapidKeyFile: "/home/user/.localharness/push.json",
      vapidSubject: "mailto:me@example.com",
      notifyWebhook: "https://ntfy.example/localharness",
    });
    expect(parseWebOptions(["--vapid-subject", "https://example.com/contact"]).vapidSubject).toBe("https://example.com/contact");
    expect(() => parseWebOptions(["--vapid-subject", "me@example.com"])).toThrow(/mailto/);
    expect(() => parseWebOptions(["--notify-webhook", "ftp://ntfy.example/x"])).toThrow(/http or https/);
    expect(() => parseWebOptions(["--notify-webhook", "https://user:pw@ntfy.example/x"])).toThrow(/credentials/);
    expect(() => parseWebOptions(["--notify-webhook", "not a url"])).toThrow(/http or https/);
  });

  it("enables the artifact hub only as a whole decision", () => {
    const auth = ["--auth-token-file", "/home/user/.localharness/web-token"];
    const hub = [
      ...auth,
      "--published-token-file", "/home/user/.localharness/published-token",
      "--published-base-url", "https://chat.example.org/a",
    ];
    expect(parseWebOptions(hub)).toMatchObject({
      publishedTokenFile: "/home/user/.localharness/published-token",
      publishedBaseUrl: "https://chat.example.org/a",
    });
    // The trailing slash is the same address: the page path is joined with one.
    expect(
      parseWebOptions([...auth, "--published-token-file", "/p", "--published-base-url", "https://chat.example.org/a/"])
        .publishedBaseUrl,
    ).toBe("https://chat.example.org/a");

    // A hub whose readers have no credential would publish to the whole LAN.
    expect(() =>
      parseWebOptions([
        "--published-token-file", "/home/user/.localharness/published-token",
        "--published-base-url", "https://chat.example.org/a",
      ]),
    ).toThrow(/needs --auth-token-file/);
    expect(() => parseWebOptions([...hub, "--no-auth"])).toThrow(/cannot be used together/);
    // The address written into a chat is named, never guessed.
    expect(() => parseWebOptions([...auth, "--published-token-file", "/p"])).toThrow(
      /--published-base-url/,
    );
    expect(() => parseWebOptions([...auth, "--published-dir", "/var/hub"])).toThrow(
      /need --published-token-file/,
    );
  });

  it("refuses a malformed hub address and a malformed hub limit", () => {
    const enabled = [
      "--auth-token-file", "/t",
      "--published-token-file", "/p",
    ];
    expect(() => parseWebOptions([...enabled, "--published-base-url", "not a url"])).toThrow(
      /absolute http\(s\) URL/,
    );
    expect(() => parseWebOptions([...enabled, "--published-base-url", "ftp://chat.example.org/a"])).toThrow(
      /must be http\(s\)/,
    );
    expect(() =>
      parseWebOptions([...enabled, "--published-base-url", "https://u:p@chat.example.org/a"]),
    ).toThrow(/credentials/);
    expect(() =>
      parseWebOptions([...enabled, "--published-base-url", "https://chat.example.org/a?x=1"]),
    ).toThrow(/query or a fragment/);
    expect(() =>
      parseWebOptions([...enabled, "--published-retention-days", "0"]),
    ).toThrow(/at least 1/);
    expect(() => parseWebOptions([...enabled, "--published-max-mb", "1e3"])).toThrow(/at least 1/);
    expect(
      parseWebOptions([
        ...enabled,
        "--published-base-url", "https://chat.example.org/a",
        "--published-retention-days", "30",
        "--published-max-mb", "512",
      ]),
    ).toMatchObject({ publishedRetentionDays: 30, publishedMaxMb: 512 });
  });
});
