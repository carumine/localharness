import { describe, expect, it } from "vitest";
import { chooseRemoteUrl, parseRemoteUrl } from "../src/remote/remoteUrl.js";

describe("localharness.remote.url", () => {
  it("is local mode when empty or absent", () => {
    expect(parseRemoteUrl(undefined)).toBeUndefined();
    expect(parseRemoteUrl("")).toBeUndefined();
    expect(parseRemoteUrl("   ")).toBeUndefined();
    expect(parseRemoteUrl(42)).toBeUndefined();
  });

  it("accepts an http or https origin and keeps only the origin", () => {
    expect(parseRemoteUrl("http://100.64.0.10:4317")).toEqual({
      ok: true,
      target: { origin: "http://100.64.0.10:4317", host: "100.64.0.10:4317", label: "100.64.0.10:4317" },
    });
    expect(parseRemoteUrl(" http://100.64.0.10:4317/ ")).toMatchObject({ ok: true, target: { origin: "http://100.64.0.10:4317" } });
    expect(parseRemoteUrl("https://chat.example.org")).toMatchObject({
      ok: true,
      target: { origin: "https://chat.example.org", host: "chat.example.org" },
    });
    expect(parseRemoteUrl("http://[fd7a:115c:a1e0::1]:4317")).toMatchObject({
      ok: true,
      target: { host: "[fd7a:115c:a1e0::1]:4317" },
    });
  });

  it("refuses other schemes, credentials, paths, queries and fragments", () => {
    for (const value of [
      "ftp://host:21",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "ws://host:4317",
      "http://user:secret@host:4317",
      "http://host:4317/api/events",
      "http://host:4317/?next=http://elsewhere",
      "http://host:4317/#x",
      "host:4317",
      "not a url",
    ]) {
      const result = parseRemoteUrl(value);
      expect(result?.ok, value).toBe(false);
    }
  });

  it("never repeats a password in its error", () => {
    const result = parseRemoteUrl("http://user:hunter2@host:4317");
    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).not.toContain("hunter2");
  });
});

describe("remote host: setting over config.yaml", () => {
  it("takes the setting when it is set, else the file, else none", () => {
    expect(chooseRemoteUrl("http://100.64.0.7:4317", "https://ws.example")).toMatchObject({
      source: "setting",
      result: { ok: true, target: { origin: "http://100.64.0.7:4317" } },
    });
    expect(chooseRemoteUrl("", "https://ws.example")).toMatchObject({
      source: "config.yaml",
      result: { ok: true, target: { origin: "https://ws.example" } },
    });
    expect(chooseRemoteUrl(undefined, undefined)).toBeUndefined();
  });

  it("reports a malformed setting rather than falling back to the file", () => {
    expect(chooseRemoteUrl("http://host/path", "https://ws.example")).toMatchObject({
      source: "setting",
      result: { ok: false },
    });
  });
});
