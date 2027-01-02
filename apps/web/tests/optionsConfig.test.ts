/**
 * The webHost: section of config.yaml under the command line: a key fills what
 * no flag gave, the checks run on the merged options, and the keys that were
 * used are reported.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { WebHostConfig } from "@localharness/core";
import { DEFAULT_WEB_HOST, DEFAULT_WEB_PORT, parseWebOptions, WebUsageError } from "../src/options.js";

const TAILNET: WebHostConfig = {
  host: "100.64.0.10",
  port: 8080,
  allowedHosts: ["ws.example-tailnet.ts.net", "100.64.0.10:8080"],
  authTokenFile: "~/.localharness/web-token",
  resumeLast: true,
  notifications: { vapidSubject: "mailto:me@example.org", webhook: "https://ntfy.example.org/lh" },
  published: { tokenFile: "/srv/lh/published.token", baseUrl: "https://chat.example.org/a" },
};

describe("web options from config.yaml", () => {
  it("are the plain defaults without a section or with an empty one", () => {
    const defaults = { port: DEFAULT_WEB_PORT, host: DEFAULT_WEB_HOST, allowedHosts: [], help: false };
    expect(parseWebOptions([], undefined)).toEqual(defaults);
    expect(parseWebOptions([], {})).toEqual(defaults);
  });

  it("take every key of the section, with ~ expanded, and name them", () => {
    const options = parseWebOptions([], TAILNET);
    expect(options).toMatchObject({
      host: "100.64.0.10",
      port: 8080,
      allowedHosts: ["ws.example-tailnet.ts.net", "100.64.0.10:8080"],
      authTokenFile: join(homedir(), ".localharness/web-token"),
      resumeLast: true,
      vapidSubject: "mailto:me@example.org",
      notifyWebhook: "https://ntfy.example.org/lh",
      publishedTokenFile: "/srv/lh/published.token",
      publishedBaseUrl: "https://chat.example.org/a",
    });
    expect(options.fromConfig).toEqual([
      "host",
      "port",
      "allowedHosts",
      "authTokenFile",
      "resumeLast",
      "notifications.vapidSubject",
      "notifications.webhook",
      "published.tokenFile",
      "published.baseUrl",
    ]);
  });

  it("reads webHost.workspace and lets --workspace win", () => {
    const fromFile = parseWebOptions([], { workspace: "~/src/from-file" });
    expect(fromFile.workspace).toBe(join(homedir(), "src/from-file"));
    expect(fromFile.fromConfig).toEqual(["workspace"]);
    const fromFlag = parseWebOptions(["--workspace", "/srv/from-flag"], { workspace: "/srv/from-file" });
    expect(fromFlag.workspace).toBe("/srv/from-flag");
    expect(fromFlag.fromConfig).toBeUndefined();
  });

  it("let each flag win over its key, and a list of flags replace the file's list", () => {
    const options = parseWebOptions(
      ["--host", "127.0.0.1", "--port", "4317", "--allowed-host", "lan.example"],
      TAILNET,
    );
    expect(options).toMatchObject({
      host: "127.0.0.1",
      port: 4317,
      allowedHosts: ["lan.example"],
      // Not given as flags: still from the file.
      authTokenFile: join(homedir(), ".localharness/web-token"),
    });
    expect(options.fromConfig).not.toContain("host");
    expect(options.fromConfig).not.toContain("allowedHosts");
  });

  it("ignores retired mirror options without validating their values", () => {
    const options = parseWebOptions(
      [
        "--mirror-token-file", "/tmp/m",
        "--mirror-retention-days", "not-a-number",
        "--mirror-max-mb=8",
        "--port", "0",
      ],
      TAILNET,
    );
    expect(options).toMatchObject({
      port: 0,
      retiredOptions: ["--mirror-token-file", "--mirror-retention-days", "--mirror-max-mb"],
    });
    expect(options).not.toHaveProperty("mirrorTokenFile");
    expect(options).not.toHaveProperty("mirrorRetentionDays");
    expect(options).not.toHaveProperty("mirrorMaxMb");
  });

  it("does not consume the next flag when a retired option has no value", () => {
    const options = parseWebOptions(["--mirror-token-file", "--port", "0"], TAILNET);
    expect(options).toMatchObject({ port: 0, retiredOptions: ["--mirror-token-file"] });
  });

  it("ignores a retired value that begins with a single dash", () => {
    const options = parseWebOptions(
      ["--mirror-retention-days", "-1", "--port", "0"],
      TAILNET,
    );
    expect(options).toMatchObject({
      port: 0,
      retiredOptions: ["--mirror-retention-days"],
    });
  });

  it("keep the file's token out under --no-auth, and its resumeLast out under --resume", () => {
    const loopbackOnly: WebHostConfig = { authTokenFile: "/srv/token", resumeLast: true };
    const options = parseWebOptions(["--no-auth", "--resume", "2026-01-01T09-00-00-000Z-web-chat.jsonl"], loopbackOnly);
    expect(options.authTokenFile).toBeUndefined();
    expect(options.noAuth).toBe(true);
    expect(options.resumeLast).toBeUndefined();
    expect(options.fromConfig).toBeUndefined();
  });

  it("check the merged options, and say when a half came from the file", () => {
    // The file's hub needs a token for the page; --no-auth takes it away.
    expect(() => parseWebOptions(["--no-auth"], TAILNET)).toThrow(WebUsageError);
    expect(() => parseWebOptions(["--no-auth"], TAILNET)).toThrow(/read from webHost: in config\.yaml: host, port/);
    // A non-loopback host from the file still needs allowedHosts and a token.
    expect(() => parseWebOptions([], { host: "100.64.0.10" })).toThrow(/requires at least one --allowed-host/);
    expect(() => parseWebOptions([], { host: "100.64.0.10", allowedHosts: ["a.example"] })).toThrow(
      /requires --auth-token-file/,
    );
    // The flag supplies the half the file leaves out.
    expect(
      parseWebOptions(["--auth-token-file", "/srv/token"], { host: "100.64.0.10", allowedHosts: ["a.example"] }),
    ).toMatchObject({ host: "100.64.0.10", authTokenFile: "/srv/token" });
  });

  it("are not consulted for --help and --version to pass", () => {
    expect(parseWebOptions(["--help"], { host: "100.64.0.10" }).help).toBe(true);
  });
});
