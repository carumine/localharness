import { describe, expect, it } from "vitest";
import {
  artifactContentDisposition,
  cookieValue,
  validHostHeader,
  validMutationOrigin,
} from "../src/host/server.js";

describe("web HTTP boundary", () => {
  it("accepts only the loopback names on the bound port", () => {
    expect(validHostHeader("127.0.0.1:4317", 4317)).toBe(true);
    expect(validHostHeader("localhost:4317", 4317)).toBe(true);
    expect(validHostHeader("evil.example:4317", 4317)).toBe(false);
    expect(validHostHeader("127.0.0.1:9999", 4317)).toBe(false);
    expect(validHostHeader("CHAT.EXAMPLE.ORG", 4317, ["chat.example.org"]))
      .toBe(true);
  });

  it("requires a same-origin mutation", () => {
    expect(
      validMutationOrigin("http://127.0.0.1:4317", "127.0.0.1:4317", 4317),
    ).toBe(true);
    expect(
      validMutationOrigin("https://evil.example", "127.0.0.1:4317", 4317),
    ).toBe(false);
    expect(validMutationOrigin(undefined, "127.0.0.1:4317", 4317)).toBe(false);
    expect(
      validMutationOrigin(
        "https://chat.example.org",
        "chat.example.org",
        4317,
        ["chat.example.org"],
      ),
    ).toBe(true);
    expect(
      validMutationOrigin(
        "https://other.example.org",
        "chat.example.org",
        4317,
        ["chat.example.org"],
      ),
    ).toBe(false);
  });

  it("reads an exact cookie name", () => {
    expect(cookieValue("a=1; localharness_web_session=secret; b=2", "localharness_web_session"))
      .toBe("secret");
    expect(cookieValue("localharness_web_session_extra=no", "localharness_web_session"))
      .toBeUndefined();
  });

  it("builds a safe, encoded artifact download name", () => {
    expect(artifactContentDisposition('folder/report "final".txt'))
      .toBe("attachment; filename=\"report _final_.txt\"; filename*=UTF-8''report%20_final_.txt");
    expect(artifactContentDisposition("dati/è pronto.txt"))
      .toContain("filename*=UTF-8''%C3%A8%20pronto.txt");
  });
});
