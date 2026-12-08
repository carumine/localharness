/**
 * The `storage:` section: absent, the validated config is exactly what it was
 * before the section existed; present, it is checked strictly.
 */

import { describe, expect, it } from "vitest";
import { validateConfig } from "../src/config/validate.js";

describe("storage config", () => {
  it("leaves a config without the section unchanged", () => {
    const config = validateConfig({ model: { apiBase: "http://127.0.0.1:8080" } });
    expect("storage" in config).toBe(false);
  });

  it("fills the missing fields with today's behaviour", () => {
    expect(validateConfig({ storage: { recording: "off" } }).storage).toEqual({
      recording: "off",
      encryption: "off",
    });
    expect(
      validateConfig({ storage: { encryption: "required", keyEnv: "LOCALHARNESS_STORAGE_KEY" } }).storage,
    ).toEqual({ recording: "on", encryption: "required", keyEnv: "LOCALHARNESS_STORAGE_KEY" });
  });

  it("rejects typos, unknown values, an empty section and a keyEnv without encryption", () => {
    expect(() => validateConfig({ storage: { recordng: "off" } })).toThrow();
    expect(() => validateConfig({ storage: { recording: "maybe" } })).toThrow(/off, on, ask/);
    expect(() => validateConfig({ storage: { encryption: "on" } })).toThrow(/off, required/);
    expect(() => validateConfig({ storage: {} })).toThrow(/at least one/);
    expect(() => validateConfig({ storage: { keyEnv: "X_KEY" } })).toThrow(/only meaningful/);
    expect(() => validateConfig({ storage: { encryption: "required", keyEnv: "not a name" } })).toThrow(
      /environment variable name/,
    );
  });
});

describe("storage.consolidate config", () => {
  const minimal = { enabled: true, endpoint: "http://127.0.0.1:8082", tokenFile: "~/.config/memory/token" };

  it("fills the defaults and appends the route to a base URL", () => {
    expect(validateConfig({ storage: { consolidate: minimal } }).storage).toEqual({
      recording: "on",
      encryption: "off",
      consolidate: {
        endpoint: "http://127.0.0.1:8082/ingest/transcript",
        tokenFile: "~/.config/memory/token",
        when: "session-end",
        redact: true,
        deleteAfterAck: false,
        keepDays: 14,
        timeoutMs: 30_000,
      },
    });
  });

  it("keeps a route that is already written, and every explicit value", () => {
    const consolidate = validateConfig({
      storage: {
        encryption: "required",
        consolidate: {
          ...minimal,
          endpoint: "https://memory.example/api/ingest/transcript/",
          when: "session-end",
          redact: false,
          deleteAfterAck: true,
          keepDays: 30,
          timeoutMs: 5_000,
        },
      },
    }).storage?.consolidate;
    expect(consolidate).toEqual({
      endpoint: "https://memory.example/api/ingest/transcript",
      tokenFile: "~/.config/memory/token",
      when: "session-end",
      redact: false,
      deleteAfterAck: true,
      keepDays: 30,
      timeoutMs: 5_000,
    });
  });

  it("is absent when disabled, but still checked for typos", () => {
    const config = validateConfig({ storage: { recording: "on", consolidate: { enabled: false } } });
    expect(config.storage).toEqual({ recording: "on", encryption: "off" });
    expect(() => validateConfig({ storage: { consolidate: { enabled: false, endpont: "x" } } })).toThrow(
      /unknown key "storage.consolidate.endpont"/u,
    );
  });

  it("refuses an incomplete or unsafe section", () => {
    expect(() => validateConfig({ storage: { consolidate: { endpoint: "http://127.0.0.1:8082" } } })).toThrow(
      /enabled" is required/u,
    );
    expect(() => validateConfig({ storage: { consolidate: { enabled: true, tokenFile: "/t" } } })).toThrow(
      /endpoint" is required/u,
    );
    expect(() =>
      validateConfig({ storage: { consolidate: { enabled: true, endpoint: "http://127.0.0.1:8082" } } }),
    ).toThrow(/tokenFile" is required/u);
    expect(() => validateConfig({ storage: { consolidate: { ...minimal, tokenFile: "token.txt" } } })).toThrow(
      /absolute path/u,
    );
    expect(() =>
      validateConfig({ storage: { consolidate: { ...minimal, endpoint: "http://user:pass@127.0.0.1:8082" } } }),
    ).toThrow(/credentials/u);
    expect(() => validateConfig({ storage: { consolidate: { ...minimal, endpoint: "ftp://host" } } })).toThrow(
      /http/u,
    );
    expect(() => validateConfig({ storage: { consolidate: { ...minimal, when: "compaction" } } })).toThrow(
      /session-end/u,
    );
    expect(() => validateConfig({ storage: { consolidate: { ...minimal, keepDays: 0 } } })).toThrow(/>= 1/u);
    expect(() => validateConfig({ storage: { consolidate: { ...minimal, deleteAfterAck: "yes" } } })).toThrow(
      /boolean/u,
    );
    expect(() => validateConfig({ storage: { consolidate: { ...minimal, timeoutMs: 10 } } })).toThrow(/>= 1000/u);
  });
});
