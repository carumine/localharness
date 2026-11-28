/**
 * delegate_task and the profile-based consult_expert with a scripted worker
 * model: the dossier the worker receives, the report that comes back, the
 * limits, and that a read-only worker never sees an editing tool.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, validateConfig, type GenerateFn, type LocalHarnessConfig } from "@localharness/core";
import type { ChatMessage, ToolDefinition } from "@localharness/protocol";
import type { LoadedConfigCatalog } from "@localharness/tools-node";
import { describe, expect, it } from "vitest";
import { consultProfileTool } from "../src/consultProfile.js";
import { delegateTaskTool } from "../src/delegate.js";

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "workers-"));
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir });
  git("init", "-q");
  git("config", "user.email", "t@t.test");
  git("config", "user.name", "t");
  writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
  git("add", ".");
  git("commit", "-qm", "init");
  writeFileSync(join(dir, "a.ts"), "export const a = 2;\nconst token = 'sk-secret';\n");
  return dir;
}

const WORKER_CONFIG: LocalHarnessConfig = validateConfig({
  model: { apiBase: "http://127.0.0.1:9", model: "worker-model" },
});

function catalog(): () => Promise<LoadedConfigCatalog> {
  const loaded = { name: "worker", config: WORKER_CONFIG, path: "/x/config.yaml", source: "file" as const };
  return async () => ({ active: loaded, profiles: [loaded] });
}

/** A worker model that reads one file, then reports; records what it was given. */
function scripted(seen: { messages: ChatMessage[][]; tools: ToolDefinition[][] }, report = "REPORT: a.ts exports a = 2."): GenerateFn {
  let step = 0;
  return async (messages, tools) => {
    seen.messages.push(messages.map((m) => ({ ...m })));
    seen.tools.push(tools);
    step += 1;
    if (step === 1) {
      return {
        message: { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "a.ts" }) } }] },
        finishReason: "tool_calls",
        metrics: { promptTokens: 10, completionTokens: 5 },
      };
    }
    return { message: { role: "assistant", content: report }, finishReason: "stop", metrics: { promptTokens: 20, completionTokens: 10 } };
  };
}

describe("delegate_task", () => {
  it("runs a read-only worker on the named profile and returns its labelled report", async () => {
    const dir = repo();
    const seen = { messages: [] as ChatMessage[][], tools: [] as ToolDefinition[][] };
    const tool = delegateTaskTool(
      dir,
      { profiles: ["worker"], maxCalls: 2, maxGenerations: 10, timeoutMs: 60_000, allowWrites: false },
      { loadCatalog: catalog(), generateFor: () => scripted(seen) },
    );
    const raw = await tool.execute({ profile: "worker", task: "What does a.ts export?", paths: ["a.ts"] });
    expect(raw.error).toBeUndefined();
    const text = raw.observations[0]!.message;
    expect(text).toMatch(/^REPORT from worker "worker" \(worker-model, local; 2 generations, 1 tool calls/u);
    expect(text).toContain("REPORT: a.ts exports a = 2.");
    expect((await tool.verify({}, raw)).status).toBe("success");
    // The worker saw the task and the starting file in its user message...
    const user = seen.messages[0]!.find((m) => m.role === "user");
    expect(user?.content).toContain("What does a.ts export?");
    expect(user?.content).toContain("- a.ts");
    // ...and only read-only tools, never an editor, a terminal or a nested delegation.
    const names = seen.tools[0]!.map((t) => t.function.name);
    expect(names).toContain("read_file");
    expect(names).not.toContain("edit_file");
    expect(names).not.toContain("run_command");
    expect(names).not.toContain("delegate_task");
    expect(names).not.toContain("web_fetch");
  });

  it("refuses an unknown profile, an empty task and the call past maxCalls", async () => {
    const dir = repo();
    const seen = { messages: [] as ChatMessage[][], tools: [] as ToolDefinition[][] };
    const tool = delegateTaskTool(
      dir,
      { profiles: ["worker"], maxCalls: 1, maxGenerations: 10, timeoutMs: 60_000, allowWrites: false },
      { loadCatalog: catalog(), generateFor: () => scripted(seen) },
    );
    expect((await tool.execute({ profile: "other", task: "x" })).error?.code).toBe("DELEGATE_PROFILE");
    expect((await tool.execute({ profile: "worker", task: "  " })).error?.code).toBe("INVALID_ARGS");
    expect((await tool.execute({ profile: "worker", task: "ok" })).error).toBeUndefined();
    expect((await tool.execute({ profile: "worker", task: "again" })).error?.code).toBe("DELEGATE_LIMIT");
  });

  it("ends a worker that exceeds its generation budget and reports it", async () => {
    const dir = repo();
    const loop: GenerateFn = async () => ({
      message: { role: "assistant", content: "", tool_calls: [{ id: "c", type: "function", function: { name: "find_files", arguments: JSON.stringify({ pattern: "*.ts" }) } }] },
      finishReason: "tool_calls",
    });
    const tool = delegateTaskTool(
      dir,
      { profiles: ["worker"], maxCalls: 1, maxGenerations: 3, timeoutMs: 60_000, allowWrites: false },
      { loadCatalog: catalog(), generateFor: () => loop },
    );
    const raw = await tool.execute({ profile: "worker", task: "loop forever" });
    expect(raw.error?.code).toBe("DELEGATE_NO_REPORT");
    expect(raw.error?.message).toMatch(/generation_budget|budget/u);
    expect((await tool.verify({}, raw)).status).toBe("failure");
  });
});

describe("a worker never gets SSH (by design)", () => {
  it("blocks ssh in a writing worker even when its profile and the delegating one allow it", async () => {
    const dir = repo();
    const permissive = { fileWritesPolicy: "allow", terminalPolicy: "allow", mcpPolicy: "allow", delegationPolicy: "allow", sshPolicy: "allow" };
    const workerConfig = validateConfig({ model: { apiBase: "http://127.0.0.1:9", model: "worker-model" }, tools: permissive });
    expect(workerConfig.tools.sshPolicy).toBe("allow");
    const parentTools = validateConfig({ tools: permissive }).tools;
    const loaded = { name: "worker", config: workerConfig, path: "/x/config.yaml", source: "file" as const };
    const seen: ChatMessage[][] = [];
    let step = 0;
    const sshThenReport: GenerateFn = async (messages) => {
      seen.push(messages.map((m) => ({ ...m })));
      step += 1;
      if (step === 1) {
        return {
          message: { role: "assistant", content: "", tool_calls: [{ id: "s1", type: "function", function: { name: "run_command", arguments: JSON.stringify({ command: "ssh user@host.example true" }) } }] },
          finishReason: "tool_calls",
        };
      }
      return { message: { role: "assistant", content: "REPORT: tried ssh." }, finishReason: "stop" };
    };
    const tool = delegateTaskTool(
      dir,
      { profiles: ["worker"], maxCalls: 1, maxGenerations: 4, timeoutMs: 60_000, allowWrites: true },
      { loadCatalog: async () => ({ active: loaded, profiles: [loaded] }), generateFor: () => sshThenReport, parentTools },
    );
    const raw = await tool.execute({ profile: "worker", task: "Check the remote host.", mode: "write" });
    expect(raw.error).toBeUndefined();
    // The worker had run_command (writing mode, terminal allowed)...
    const toolResult = seen[1]!.find((m) => m.role === "tool");
    expect(String(toolResult?.content)).toMatch(/SSH, SCP and SFTP execution is disabled/u);
  });
});

describe("consult_expert through a profile", () => {
  it("hands the dossier with the redacted diff to the worker and labels the answer as advice", async () => {
    const dir = repo();
    const seen = { messages: [] as ChatMessage[][], tools: [] as ToolDefinition[][] };
    const tool = consultProfileTool(
      dir,
      { ...DEFAULT_CONFIG_CONSULT, profile: "worker" },
      { loadCatalog: catalog(), generateFor: () => scripted(seen, "Split a.ts in two.") },
    );
    const raw = await tool.execute({ question: "How should I structure a.ts?" });
    expect(raw.error).toBeUndefined();
    expect(raw.observations[0]!.message).toMatch(/^ADVICE from worker "worker"/u);
    expect(raw.observations[0]!.message).toContain("Split a.ts in two.");
    const dossier = seen.messages[0]!.find((m) => m.role === "user")?.content as string;
    expect(dossier).toContain("How should I structure a.ts?");
    expect(dossier).toContain("export const a = 2;");
    expect(dossier).not.toContain("sk-secret");
    expect((await tool.verify({}, raw)).status).toBe("success");
  });
});

const DEFAULT_CONFIG_CONSULT = { maxCalls: 3, timeoutMs: 60_000, maxDiffChars: 30_000 };
void DEFAULT_CONFIG;
