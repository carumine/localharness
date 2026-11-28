/**
 * consult_expert with a fake consultant: what leaves the machine (the dossier,
 * redacted), what comes back (advice, labelled as such), and the limits.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { consultExpertTool, redactSecrets, type ConsultRunner } from "../src/consult/tool.js";

const CONFIG = { command: "claude", model: "claude-opus-5-5", maxCalls: 2, timeoutMs: 60_000, maxDiffChars: 10_000 };

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "consult-"));
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir });
  git("init", "-q");
  git("config", "user.email", "t@t.test");
  git("config", "user.name", "t");
  writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
  writeFileSync(join(dir, ".env"), "API_KEY=old\n");
  git("add", ".");
  git("commit", "-qm", "init");
  writeFileSync(join(dir, "a.ts"), "export const a = 2;\nconst apiKey = 'sk-very-secret';\n");
  writeFileSync(join(dir, ".env"), "API_KEY=new-secret\n");
  return dir;
}

function fake(answer: string, seen: string[][] = []): ConsultRunner {
  return async (_cmd, args) => {
    seen.push([...args]);
    return {
      stdout: JSON.stringify({ type: "result", is_error: false, result: answer, total_cost_usd: 0.12 }),
      stderr: "",
      exitCode: 0,
      timedOut: false,
      cancelled: false,
    };
  };
}

describe("consult_expert", () => {
  it("sends the question and a redacted diff, and returns labelled advice", async () => {
    const dir = repo();
    const seen: string[][] = [];
    const tool = consultExpertTool(dir, CONFIG, { runner: fake("Split the module in two.", seen) });
    const raw = await tool.execute({ question: "How should I structure a.ts?", paths: ["a.ts"] });
    expect(raw.error).toBeUndefined();
    const prompt = seen[0]![seen[0]!.indexOf("-p") + 1]!;
    expect(prompt).toContain("How should I structure a.ts?");
    expect(prompt).toContain("- a.ts");
    expect(prompt).toContain("export const a = 2;");
    expect(prompt).not.toContain("sk-very-secret");
    expect(prompt).not.toContain("new-secret");
    expect(seen[0]).toContain("--model");
    expect(seen[0]).toContain("Read,Grep,Glob");
    expect(raw.observations[0]!.message).toMatch(/ADVICE from claude-opus-5-5 .*\$0\.12/);
    expect(raw.observations[0]!.message).toContain("Split the module in two.");
    expect((await tool.verify({}, raw)).status).toBe("success");
  });

  it("refuses beyond maxCalls", async () => {
    const tool = consultExpertTool(repo(), CONFIG, { runner: fake("ok") });
    await tool.execute({ question: "q1" });
    await tool.execute({ question: "q2" });
    const third = await tool.execute({ question: "q3" });
    expect(third.error?.code).toBe("CONSULT_LIMIT");
  });

  it("refuses paths outside the workspace", async () => {
    const tool = consultExpertTool(repo(), CONFIG, { runner: fake("ok") });
    const raw = await tool.execute({ question: "q", paths: ["../../etc/passwd"] });
    expect(raw.error?.code).toBe("PATH_OUTSIDE_WORKSPACE");
  });

  it("reports a failed consultation without counting it as advice", async () => {
    const runner: ConsultRunner = async () => ({
      stdout: JSON.stringify({ is_error: true, result: "credit balance too low" }),
      stderr: "",
      exitCode: 1,
      timedOut: false,
      cancelled: false,
    });
    const tool = consultExpertTool(repo(), CONFIG, { runner });
    const raw = await tool.execute({ question: "q" });
    expect(raw.error?.code).toBe("CONSULT_FAILED");
    expect((await tool.verify({}, raw)).status).toBe("failure");
  });

  it("reports a missing command", async () => {
    const runner: ConsultRunner = async () => ({ stdout: "", stderr: "", exitCode: -1, timedOut: false, cancelled: false });
    const raw = await consultExpertTool(repo(), CONFIG, { runner }).execute({ question: "q" });
    expect(raw.error?.code).toBe("CONSULT_NOT_FOUND");
  });

  it("redacts secret-looking added, removed and context lines, never the headers", () => {
    // Context lines used to pass in clear: a `password:` line next to a change
    // left the machine (found in a security review).
    const { text, redacted } = redactSecrets(
      "diff --git a/config/token.yml b/config/token.yml\n--- a/config/token.yml\n+++ b/config/token.yml\n" +
        "@@ -1,3 +1,3 @@\n+const token = 'x'\n context token\n-password=1\n+ok",
    );
    expect(redacted).toBe(3);
    expect(text).not.toContain("context token");
    expect(text).toContain(" [line redacted by the host");
    expect(text).toContain("+ok");
    expect(text).toContain("+++ b/config/token.yml");
    expect(text).toContain("diff --git a/config/token.yml b/config/token.yml");
  });
});
