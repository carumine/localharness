/**
 * The privacy contract of the shared composition: which consultant a profile
 * gets under its data class, and that the abstract one is offered only where
 * someone can approve the preview. Fake transport, no network.
 */

import { execFileSync } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { defaultPrivacy, validateConfig, type LocalHarnessConfig } from "@localharness/core";
import type { ConsultPreview } from "@localharness/tools-node";
import { composeHostTools } from "../src/tools.js";

const abstractConsult = { mode: "abstract", apiKeyEnv: "TEST_CONSULT_KEY", retention: "30 days (test)" };
const consultTool = (tools: ReturnType<typeof composeHostTools>) => tools.find((tool) => tool.spec.name === "consult_expert");
const approveAll = async () => ({ approved: true, surface: "test" });

describe("consultant by data class", () => {
  it("offers the dossier consultant only in a public profile", () => {
    const config = validateConfig({ consult: { command: "claude" }, privacy: { dataClass: "public" } });
    expect(consultTool(composeHostTools({ workspaceRoot: tmpdir(), config }))).toBeDefined();
  });

  it("refuses the dossier consultant again in the composition, outside public", () => {
    // A config that skipped validation (built by hand) still gets no consultant.
    const base = validateConfig({});
    for (const dataClass of ["internal", "client"] as const) {
      const config: LocalHarnessConfig = {
        ...base,
        consult: { command: "claude", maxCalls: 3, timeoutMs: 600_000, maxDiffChars: 30_000 },
        privacy: defaultPrivacy(dataClass),
      };
      expect(consultTool(composeHostTools({ workspaceRoot: tmpdir(), config, consult: { approve: approveAll } }))).toBeUndefined();
    }
  });

  it("does not load a client profile with a non-abstract consultant", () => {
    expect(() =>
      validateConfig({ consult: { command: "claude" }, privacy: { dataClass: "client" }, tools: { webPolicy: "ask" } }),
    ).toThrow(/mode: abstract/);
  });
});

describe("the abstract consultant in the composition", () => {
  const client = validateConfig({
    consult: abstractConsult,
    privacy: { dataClass: "client", blockedTerms: ["Halcyon"] },
    tools: { webPolicy: "ask" },
  });

  it("is not offered where no one can approve the preview (localharness run)", () => {
    expect(consultTool(composeHostTools({ workspaceRoot: tmpdir(), config: client }))).toBeUndefined();
  });

  it("has no context and no paths in its schema", () => {
    const tool = consultTool(composeHostTools({ workspaceRoot: tmpdir(), config: client, consult: { approve: approveAll } }));
    expect(tool).toBeDefined();
    const properties = (tool!.spec.parameters as { properties: Record<string, unknown> }).properties;
    expect(Object.keys(properties)).toEqual(["problem", "constraints", "alternatives", "question"]);
    expect(properties).not.toHaveProperty("context");
    expect(properties).not.toHaveProperty("paths");
  });

  it("reads the key only from the named variable", async () => {
    const tool = consultTool(
      composeHostTools({
        workspaceRoot: tmpdir(),
        config: client,
        consult: { approve: approveAll, env: { ANTHROPIC_API_KEY: "present-but-not-named" } },
      }),
    );
    const raw = await tool!.execute({ problem: "A cache stampede at midnight.", question: "Which lock?" });
    expect(raw.error?.code).toBe("CONSULT_NO_KEY");
  });

  it("never sends the diff: an uncommitted change stays on the machine", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "lh-host-private-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: workspace, stdio: "ignore" });
    git("init", "-q");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@users.noreply.example");
    git("config", "commit.gpgsign", "false");
    await writeFile(join(workspace, "notes.txt"), "first\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    await writeFile(join(workspace, "notes.txt"), "first\nDIFF-SPY-7731 uncommitted line\n");

    const home = await mkdtemp(join(tmpdir(), "lh-host-private-home-"));
    const sent: string[] = [];
    const previews: ConsultPreview[] = [];
    const tool = consultTool(
      composeHostTools({
        workspaceRoot: workspace,
        config: validateConfig({ consult: abstractConsult }),
        consult: {
          approve: async (preview) => {
            previews.push(preview);
            return { approved: true, surface: "test" };
          },
          env: { TEST_CONSULT_KEY: "test-key-not-real" },
          auditPath: join(home, "consult.jsonl"),
          transport: async (request) => {
            sent.push(request.body);
            return { text: "advice", stopReason: "end_turn" };
          },
          profile: "work",
        },
      }),
    );
    const raw = await tool!.execute({
      problem: "A nightly job writes notes and sometimes duplicates a line after a crash.",
      question: "How do I make the append idempotent?",
    });
    expect(raw.error).toBeUndefined();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toBe(previews[0]!.body);
    expect(sent[0]).not.toContain("DIFF-SPY-7731");
    expect(sent[0]).not.toContain("diff");
    expect(previews[0]!.profile).toBe("work");
  });
});

describe("client roots and the rest of the client class (review follow-up)", () => {
  const names = (tools: ReturnType<typeof composeHostTools>) => tools.map((tool) => tool.spec.name);

  it("holds a workspace inside privacy.clientRoots to the client rules, whatever the profile says", async () => {
    const root = await mkdtemp(join(tmpdir(), "lh-client-root-"));
    const workspace = join(root, "acme", "app");
    const base = validateConfig({ consult: { command: "claude" }, privacy: { dataClass: "public" } });
    const config: LocalHarnessConfig = { ...base, clientRoots: [root] };
    const inside = names(composeHostTools({ workspaceRoot: workspace, config, consult: { approve: approveAll } }));
    expect(inside).not.toContain("consult_expert");
    expect(inside).not.toContain("web_search");
    expect(inside).not.toContain("web_fetch");
    // Outside the roots the same profile is public, as before.
    const outside = names(composeHostTools({ workspaceRoot: tmpdir(), config, consult: { approve: approveAll } }));
    expect(outside).toEqual(expect.arrayContaining(["consult_expert", "web_search"]));
    // Asking before a web query is allowed inside the roots.
    const asking = { ...config, tools: { ...config.tools, webPolicy: "ask" as const } };
    expect(names(composeHostTools({ workspaceRoot: workspace, config: asking }))).toContain("web_search");
  });

  it("offers the abstract consultant inside a client root only with a declared retention", async () => {
    const root = await mkdtemp(join(tmpdir(), "lh-client-root-"));
    const withoutRetention = { ...validateConfig({ consult: { mode: "abstract", apiKeyEnv: "TEST_CONSULT_KEY" } }), clientRoots: [root] };
    const withRetention = { ...validateConfig({ consult: abstractConsult }), clientRoots: [root] };
    const seams = { approve: approveAll, env: { TEST_CONSULT_KEY: "test-key-not-real" } };
    expect(consultTool(composeHostTools({ workspaceRoot: root, config: withoutRetention, consult: seams }))).toBeUndefined();
    expect(consultTool(composeHostTools({ workspaceRoot: root, config: withRetention, consult: seams }))).toBeDefined();
  });

  it("refuses at run time a worker on another endpoint for client code", async () => {
    const root = await mkdtemp(join(tmpdir(), "lh-client-root-"));
    const config: LocalHarnessConfig = {
      ...validateConfig({ model: { apiBase: "http://127.0.0.1:8080/v1" }, delegate: { profiles: ["cloud"] } }),
      clientRoots: [root],
    };
    const cloud = validateConfig({ model: { apiBase: "https://cloud.example/v1" } });
    const tool = composeHostTools({
      workspaceRoot: root,
      config,
      workers: { loadCatalog: async () => ({ profiles: [{ name: "cloud", config: cloud }] }) as never },
    }).find((candidate) => candidate.spec.name === "delegate_task");
    const raw = await tool!.execute({ profile: "cloud", task: "read the code" });
    expect(raw.error?.code).toBe("DELEGATE_PRIVACY");
  });

  it("refuses a key variable the model's commands would see (D3)", async () => {
    const config = validateConfig({ consult: { mode: "abstract", apiKeyEnv: "CLAUDE_CONSULT" } });
    const tool = consultTool(
      composeHostTools({ workspaceRoot: tmpdir(), config, consult: { approve: approveAll, env: { CLAUDE_CONSULT: "VALUE-NOT-SHOWN-123" } } }),
    );
    const raw = await tool!.execute({ problem: "A cache stampede.", question: "Which lock?" });
    expect(raw.error?.code).toBe("CONSULT_KEY_NAME");
    expect(raw.error?.message).not.toContain("VALUE-NOT-SHOWN-123");
  });
});
