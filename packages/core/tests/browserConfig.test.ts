/**
 * `browser:` and `tools.browserPolicy`: off unless a profile enables it, origins
 * read strictly, and a policy that asks only where the session widens (a new
 * URL, files handed to the page) — before the readonly fast-path, like MCP.
 */

import { describe, expect, it } from "vitest";
import type { ToolSpec } from "@localharness/protocol";
import { ConfigError, policyFromConfig, validateConfig } from "../src/config.js";

const browser = (body: Record<string, unknown>) => validateConfig({ browser: body }).browser;

const DEFAULTS = {
  headless: true,
  allowedOrigins: ["loopback"],
  allowLiteralPasswords: false,
  ignoreHttpsErrors: false,
  outputDir: "artifacts/browser",
  snapshotMaxChars: 6_000,
  settleMs: 300,
  settleMaxMs: 3_000,
  idleCloseMs: 600_000,
  extraInteractive: [],
};

describe("browser config", () => {
  it("is absent by default and when disabled; enabled is required", () => {
    expect(validateConfig({}).browser).toBeUndefined();
    expect(browser({ enabled: false })).toBeUndefined();
    expect(() => browser({})).toThrow(ConfigError);
  });

  it("resolves every default", () => {
    expect(browser({ enabled: true })).toEqual(DEFAULTS);
  });

  it("keeps every key it accepts", () => {
    expect(
      browser({
        enabled: true,
        executable: "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
        headless: false,
        allowedOrigins: ["loopback", "https://sso.test.example/", "http://app.test.example:8080"],
        secretsFile: "~/.localharness/browser-secrets.env",
        allowLiteralPasswords: true,
        ignoreHttpsErrors: true,
        outputDir: "out/e2e/",
        snapshotMaxChars: 12_000,
        settleMs: 500,
        settleMaxMs: 5_000,
        idleCloseMs: 60_000,
        extraInteractive: [".p-datepicker-trigger", "  [data-action]  "],
      }),
    ).toEqual({
      executable: "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      headless: false,
      allowedOrigins: ["loopback", "https://sso.test.example", "http://app.test.example:8080"],
      secretsFile: "~/.localharness/browser-secrets.env",
      allowLiteralPasswords: true,
      ignoreHttpsErrors: true,
      outputDir: "out/e2e",
      snapshotMaxChars: 12_000,
      settleMs: 500,
      settleMaxMs: 5_000,
      idleCloseMs: 60_000,
      extraInteractive: [".p-datepicker-trigger", "[data-action]"],
    });
  });

  it("normalizes loopback and removes duplicates", () => {
    expect(browser({ enabled: true, allowedOrigins: ["LOOPBACK", "loopback", "https://a.test", "https://a.test/"] })
      ?.allowedOrigins).toEqual(["loopback", "https://a.test"]);
  });

  it("refuses origins that would read as something else", () => {
    for (const origin of [
      "",
      "app.test",
      "ftp://app.test",
      "file:///etc",
      "https://user:pw@app.test",
      "https://app.test/admin",
      "https://app.test/?q=1",
      "https://app.test/#x",
      42,
    ]) {
      expect(() => browser({ enabled: true, allowedOrigins: [origin] }), String(origin)).toThrow(ConfigError);
    }
    expect(() => browser({ enabled: true, allowedOrigins: [] })).toThrow(ConfigError);
    expect(() => browser({ enabled: true, allowedOrigins: "loopback" })).toThrow(ConfigError);
    expect(() =>
      browser({ enabled: true, allowedOrigins: Array.from({ length: 33 }, (_, i) => `https://h${i}.test`) }),
    ).toThrow(ConfigError);
  });

  it("refuses relative executables and secret files, escaping output folders", () => {
    expect(() => browser({ enabled: true, executable: "chrome" })).toThrow(ConfigError);
    expect(() => browser({ enabled: true, secretsFile: "secrets.env" })).toThrow(ConfigError);
    for (const dir of ["/tmp/out", "~/out", "../out", "a/../../b", "C:\\out"]) {
      expect(() => browser({ enabled: true, outputDir: dir }), dir).toThrow(ConfigError);
    }
  });

  it("refuses out-of-range numbers, bad selectors and unknown keys", () => {
    expect(() => browser({ enabled: true, snapshotMaxChars: 999 })).toThrow(ConfigError);
    expect(() => browser({ enabled: true, snapshotMaxChars: 20_001 })).toThrow(ConfigError);
    expect(() => browser({ enabled: true, settleMs: -1 })).toThrow(ConfigError);
    expect(() => browser({ enabled: true, settleMs: 500, settleMaxMs: 400 })).toThrow(ConfigError);
    expect(() => browser({ enabled: true, idleCloseMs: 1_000 })).toThrow(ConfigError);
    expect(() => browser({ enabled: true, headless: "no" })).toThrow(ConfigError);
    expect(() => browser({ enabled: true, extraInteractive: [""] })).toThrow(ConfigError);
    expect(() => browser({ enabled: true, extraInteractive: ["x".repeat(201)] })).toThrow(ConfigError);
    expect(() => browser({ enabled: true, open: true })).toThrow(/unknown key "browser\.open"/);
  });
});

const spec = (name: string, readonly: boolean): ToolSpec => ({
  name,
  description: name,
  parameters: { type: "object", properties: {} },
  readonly,
  category: "browser",
});

const rule = (tools: Record<string, unknown>, name: string, readonly = false, args: Record<string, unknown> = {}) =>
  policyFromConfig(validateConfig({ tools }).tools)({ callId: "c1", name, arguments: args }, spec(name, readonly));

describe("tools.browserPolicy", () => {
  it("defaults to ask", () => {
    expect(validateConfig({}).tools.browserPolicy).toBe("ask");
  });

  it("asks only for open and upload under ask; the rest runs in the approved session", () => {
    for (const name of ["browser_open", "browser_upload"]) {
      expect(rule({}, name)).toEqual({ ruling: "needs_confirmation", reason: "tools.browserPolicy=ask" });
    }
    for (const [name, readonly] of [
      ["browser_click", false],
      ["browser_type", false],
      ["browser_snapshot", true],
      ["browser_wait", true],
      ["browser_report", false],
    ] as const) {
      expect(rule({}, name, readonly).ruling, name).toBe("allowed");
    }
  });

  it("denies every browser tool under deny, readonly ones included", () => {
    for (const [name, readonly] of [
      ["browser_open", false],
      ["browser_click", false],
      ["browser_snapshot", true],
      ["browser_logs", true],
    ] as const) {
      expect(rule({ browserPolicy: "deny" }, name, readonly), name).toEqual({
        ruling: "denied",
        reason: "tools.browserPolicy=deny",
      });
    }
  });

  it("allows everything under allow, whatever the other policies say", () => {
    const tools = { browserPolicy: "allow", fileWritesPolicy: "deny", terminalPolicy: "deny", mcpPolicy: "deny" };
    for (const name of ["browser_open", "browser_upload", "browser_click"]) {
      expect(rule(tools, name).ruling, name).toBe("allowed");
    }
  });

  it("is not lifted by the other policies set to allow", () => {
    const tools = { fileWritesPolicy: "allow", terminalPolicy: "allow", mcpPolicy: "allow", webPolicy: "allow" };
    expect(rule(tools, "browser_open").ruling).toBe("needs_confirmation");
  });

  it("puts sensitiveFiles before everything: an upload of .env is refused even with allow", () => {
    expect(rule({ browserPolicy: "allow", sensitiveFiles: "deny" }, "browser_upload", false, { paths: ["docs/a.pdf", ".env"] }))
      .toMatchObject({ ruling: "denied" });
    expect(rule({ browserPolicy: "allow", sensitiveFiles: "ask" }, "browser_upload", false, { paths: ["id_rsa"] }).ruling)
      .toBe("needs_confirmation");
    expect(rule({ browserPolicy: "allow", sensitiveFiles: "deny" }, "browser_upload", false, { paths: ["docs/a.pdf"] }).ruling)
      .toBe("allowed");
  });

  it("rejects an unknown value", () => {
    expect(() => validateConfig({ tools: { browserPolicy: "maybe" } })).toThrow(ConfigError);
  });
});
