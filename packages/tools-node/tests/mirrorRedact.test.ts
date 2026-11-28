/**
 * The owner's optional look at what it is about to show another machine.
 *
 * The point of these tests is the boundary: a credential goes, a chat full of
 * code, paths and hostnames stays. A filter that also removed code would be
 * `protectOutgoing`, and applying that here would refuse almost every tool
 * result — the mirror would look broken and the user would turn it off.
 */

import { describe, expect, it } from "vitest";
import type { TranscriptEvent } from "@localharness/protocol";
import { createMirrorRedactor } from "../src/mirror/mirrorRedact.js";

function event(fields: Record<string, unknown>): TranscriptEvent {
  return { type: "tool_result", seq: 1, timestamp: "t1", ...fields } as unknown as TranscriptEvent;
}

describe("createMirrorRedactor", () => {
  it("masks the credential shapes", () => {
    const redactor = createMirrorRedactor();
    const cases = [
      "export DB_PASSWORD=s3cr3t-value",
      "Authorization: Bearer abcdef0123456789",
      "key = sk-ant-abcdefghijklmnopqrstuvwxyz",
      "postgres://admin:hunter2@db.internal:5432/app",
      "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaA\n-----END OPENSSH PRIVATE KEY-----",
    ];
    for (const text of cases) {
      const result = redactor.redact(event({ output: text })) as unknown as { output: string };
      expect(result.output, text).not.toContain("s3cr3t-value");
      expect(result.output, text).not.toContain("hunter2");
      expect(result.output, text).not.toContain("abcdef0123456789");
      // The wording differs by shape (`<redacted>`, `<redacted private key>`).
      expect(result.output, text).toMatch(/<redacted/u);
    }
  });

  it("leaves code, paths and hostnames as they are", () => {
    const redactor = createMirrorRedactor();
    // biome-ignore-start lint/suspicious/noTemplateCurlyInString: code samples, not template literals
    const code =
      "for (String path : files) {\n  log.info(\"reading {}\", path);\n}\n" +
      "// see https://docs.spring.io/spring-boot/docs/reference/\n" +
      "const value = await fetch(`/api/orders/${id}`, { method: \"GET\" });";
    // biome-ignore-end lint/suspicious/noTemplateCurlyInString: code samples, not template literals
    const untouched = redactor.redact(event({ output: code })) as unknown as { output: string };
    expect(untouched.output).toBe(code);
  });

  it("returns the very same event when there is nothing to mask", () => {
    const redactor = createMirrorRedactor();
    const original = event({ output: "a plain line about the build" });
    expect(redactor.redact(original)).toBe(original);
    expect(redactor.redactedEvents).toBe(0);
  });

  it("never touches the recorder's object", () => {
    const redactor = createMirrorRedactor();
    const original = event({ nested: { note: "api_key: leaked-value" } }) as unknown as {
      nested: { note: string };
    };
    const copy = redactor.redact(original as unknown as TranscriptEvent) as unknown as {
      nested: { note: string };
    };
    expect(copy).not.toBe(original);
    expect(copy.nested).not.toBe(original.nested);
    expect(copy.nested.note).toContain("<redacted>");
    // The transcript on disk and in memory keeps what actually happened.
    expect(original.nested.note).toBe("api_key: leaked-value");
  });

  it("masks a value reached twice through the same object", () => {
    const redactor = createMirrorRedactor();
    const shared = { note: "token: leaked-token-value" };
    const original = event({ first: shared, second: shared });
    const copy = redactor.redact(original) as unknown as {
      first: { note: string };
      second: { note: string };
    };
    expect(copy.first.note).toContain("<redacted>");
    expect(copy.second.note).toContain("<redacted>");
    expect(copy.second.note).not.toContain("leaked-token-value");
  });

  it("masks the host's own values wherever they stand", () => {
    const redactor = createMirrorRedactor({ secretValues: ["ghp_abcdefghijklmnopqrstuvwxyz123456"] });
    const result = redactor.redact(
      event({ output: "the remote answered with ghp_abcdefghijklmnopqrstuvwxyz123456 in the body" }),
    ) as unknown as { output: string };
    expect(result.output).toContain("<redacted>");
    expect(result.output).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz123456");
  });

  it("keeps the event's type, and counts what it changed", () => {
    const notices: Array<{ eventType: string; redactions: number }> = [];
    const redactor = createMirrorRedactor({ onRedact: (info) => notices.push(info) });
    const result = redactor.redact(
      event({ output: "one: password=aaaa1111\ntwo: pwd=bbbb2222" }),
    ) as unknown as { type: string; output: string };
    expect(result.type).toBe("tool_result");
    expect(result.output).not.toContain("aaaa1111");
    expect(result.output).not.toContain("bbbb2222");
    expect(redactor.redactedEvents).toBe(1);
    expect(redactor.redactions).toBe(2);
    expect(notices).toEqual([{ eventType: "tool_result", redactions: 2 }]);
  });

  it("survives a structure deeper than a transcript ever is", () => {
    const redactor = createMirrorRedactor({ maxDepth: 3 });
    const deep = { a: { b: { c: { d: { e: "password=deep-secret" } } } } };
    const result = redactor.redact(event({ payload: deep })) as unknown as {
      payload: { a: { b: { c: { d: { e: string } } } } };
    };
    // Bounded, not crashed: past the cap the branch is left as it was.
    expect(typeof result.payload.a.b.c.d.e).toBe("string");
  });
});
