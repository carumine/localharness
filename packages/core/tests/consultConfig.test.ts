/**
 * The `consult:` section decides whether the local model can send a dossier of
 * the workspace to a paid consultant, so it is tested for what it refuses: an
 * absent section means no consult_expert tool, never a default service.
 */

import { describe, expect, it } from "vitest";
import { validateConfig } from "../src/config.js";

// The dossier consultants need a public workspace (see privacyConfig.test.ts).
const consult = (body: Record<string, unknown>) =>
  validateConfig({ consult: body, privacy: { dataClass: "public" } }).consult;

describe("consult section", () => {
  it("is absent by default: no section, no consultant", () => {
    expect(validateConfig({}).consult).toBeUndefined();
  });

  it("defaults the budget around a given command", () => {
    expect(consult({ command: "claude" })).toEqual({
      command: "claude",
      maxCalls: 3,
      timeoutMs: 600_000,
      maxDiffChars: 30_000,
    });
  });

  it("keeps the model when given", () => {
    expect(consult({ command: "claude", model: "claude-opus-5-5" })?.model).toBe("claude-opus-5-5");
  });

  it("refuses a section with no command instead of picking a service", () => {
    expect(() => consult({})).toThrow(/will not pick a paid service/);
    expect(() => consult({ command: "  " })).toThrow(/consult.command/);
  });

  it("bounds the budgets", () => {
    expect(() => consult({ command: "claude", maxCalls: 0 })).toThrow();
    expect(() => consult({ command: "claude", timeoutMs: 1_000 })).toThrow();
    expect(consult({ command: "claude", maxDiffChars: 0 })?.maxDiffChars).toBe(0);
  });

  it("rejects an unknown key inside the section", () => {
    expect(() => consult({ command: "claude", modle: "x" })).toThrow();
  });
});

describe("consult section: profile", () => {
  it("accepts a profile instead of a command, not both", () => {
    expect(consult({ profile: "opus" })).toMatchObject({ profile: "opus", maxCalls: 3 });
    expect(consult({ profile: "opus" })?.command).toBeUndefined();
    expect(() => consult({ command: "claude", profile: "opus" })).toThrow(/exclude each other/);
  });
});

describe("consult section: editor", () => {
  const session = "0b6f2a4e-8c1d-4e55-9a3b-7d2f61c0e8a4";

  it("accepts the Claude Code extension, with a longer default budget", () => {
    expect(consult({ editor: "claude-code" })).toEqual({
      editor: "claude-code",
      maxCalls: 3,
      timeoutMs: 1_800_000,
      maxDiffChars: 30_000,
    });
    expect(consult({ editor: "claude-code", session })?.session).toBe(session);
    expect(consult({ editor: "claude-code", timeoutMs: 300_000 })?.timeoutMs).toBe(300_000);
  });

  it("refuses another editor, a second source, a model, or a session without editor", () => {
    expect(() => consult({ editor: "cursor" })).toThrow(/accepts "claude-code"/);
    expect(() => consult({ editor: "claude-code", command: "claude" })).toThrow(/exclude each other/);
    expect(() => consult({ editor: "claude-code", model: "claude-opus-5-5" })).toThrow(/no effect/);
    expect(() => consult({ command: "claude", session })).toThrow(/needs "consult.editor"/);
    expect(() => consult({ editor: "claude-code", session: "lab" })).toThrow(/UUID/);
  });
});
