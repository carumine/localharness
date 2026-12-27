/**
 * What the shared tool composition derives from the profile: the read_file
 * limit held to the context window, and the wait ceiling of the background
 * process tools.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TURN_GUARDS, validateConfig } from "@localharness/core";
import { BackgroundProcessManager } from "@localharness/tools-node";
import { composeHostTools, readFileLimit } from "../src/tools.js";
import { sessionPromptOptions } from "../src/memory.js";
import { artifactLocation, artifactNoticeLine, localArtifactPath } from "../src/artifacts.js";

describe("readFileLimit", () => {
  it("uses the shared window ceiling and ignores legacy profile numbers", () => {
    // A real GLM profile once had 262,144 characters against a
    // 45,056-token window. One read could be larger than the window.
    const glm = validateConfig({
      model: { contextSize: 45_056 },
      editing: { maxReadFileChars: 65_536 },
      agent: { toolResultContextShare: 0 },
    });
    // 45,056 x 0.2 x 3.5 bytes = 31,539; nine tenths of it for the text.
    expect(readFileLimit(glm)).toBe(28_385);

    const qwen = validateConfig({
      model: { contextSize: 196_608 },
      editing: { maxReadFileChars: 1_024 },
      agent: { toolResultContextShare: 0.25 },
    });
    expect(readFileLimit(qwen)).toBe(123_862);
  });

  it("uses the shared cap when the window is undeclared", () => {
    expect(
      readFileLimit(validateConfig({ editing: { maxReadFileChars: 65_536 } })),
    ).toBe(TURN_GUARDS.maxReadFileChars);
  });

  it("accepts a live window callback and reevaluates the limit", () => {
    let contextSize: number | undefined;
    const limit = readFileLimit(
      validateConfig({ model: { apiBase: "http://127.0.0.1:8080/v1" } }),
      () => contextSize,
    );
    expect(typeof limit).toBe("function");
    if (typeof limit !== "function") throw new Error("expected a live limit");

    expect(limit()).toBe(TURN_GUARDS.maxReadFileChars);
    contextSize = 45_056;
    expect(limit()).toBe(28_385);
    contextSize = 196_608;
    expect(limit()).toBe(123_862);
  });
});

describe("composeHostTools", () => {
  let workspace: string;
  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), "localharness-host-tools-"));
  });
  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it("makes read_file stop at the window's share and say where to continue", async () => {
    await writeFile(join(workspace, "big.txt"), `${"line of text\n".repeat(20_000)}`, "utf8");
    const config = validateConfig({
      model: { contextSize: 45_056 },
      editing: { maxReadFileChars: 262_144 },
    });
    const read = composeHostTools({ workspaceRoot: workspace, config }).find(
      (tool) => tool.spec.name === "read_file",
    )!;
    const raw = await read.execute({ path: "big.txt" });
    const output = raw.observations.map((entry) => entry.message).join("\n");
    expect(output).toContain("[... read_file truncated: first 28385 of 260000 chars");
  });

  it("offers long-running process tools only when the host supplies a manager", () => {
    const config = validateConfig({});
    const withoutManager = composeHostTools({ workspaceRoot: workspace, config });
    expect(withoutManager.map((tool) => tool.spec.name)).not.toContain(
      "await_process_output",
    );

    const withManager = composeHostTools({
      workspaceRoot: workspace,
      config,
      processManager: new BackgroundProcessManager(),
    });
    expect(withManager.map((tool) => tool.spec.name)).toContain(
      "await_process_output",
    );
  });

  it("lets await_process_output wait as long as the profile lets a command run", () => {
    const manager = new BackgroundProcessManager();
    const config = validateConfig({
      tools: { commandTimeouts: { maxMs: 1_200_000 } },
    });
    const awaitTool = composeHostTools({ workspaceRoot: workspace, config, processManager: manager }).find(
      (tool) => tool.spec.name === "await_process_output",
    )!;
    expect(JSON.stringify(awaitTool.spec.parameters)).toContain("100..1200000 ms");
  });

  it("keeps commit notices in one session map across tool-set rebuilds", async () => {
    for (const name of ["app.ts", "util.ts", "other.ts"]) {
      await writeFile(join(workspace, name), "before\n", "utf8");
    }
    const config = validateConfig({});
    const sessionMemory = new Map<string, string>();
    const compose = () =>
      composeHostTools({
        workspaceRoot: workspace,
        config,
        autoCommitVerifiedMutations: true,
        commitNoticeMemory: sessionMemory,
      });
    const verify = async (
      tool: ReturnType<typeof composeHostTools>[number],
      args: Record<string, unknown>,
    ) => {
      const raw = await tool.execute(args);
      expect(raw.error).toBeUndefined();
      return tool.verify!(args, raw);
    };

    const first = compose().find((tool) => tool.spec.name === "edit_file")!;
    const firstVerification = await verify(first, {
      path: "app.ts",
      old_string: "before",
      new_string: "after",
    });
    expect(firstVerification.details).toContain("no host commit: workspace is not inside a git work tree");

    const second = compose().find((tool) => tool.spec.name === "write_file")!;
    const secondVerification = await verify(second, { path: "util.ts", content: "after\n" });
    expect(secondVerification.details).not.toContain("no host commit");

    const separate = composeHostTools({
      workspaceRoot: workspace,
      config,
      autoCommitVerifiedMutations: true,
    }).find((tool) => tool.spec.name === "edit_file")!;
    const separateVerification = await verify(separate, {
      path: "other.ts",
      old_string: "before",
      new_string: "after",
    });
    expect(separateVerification.details).toContain("no host commit: workspace is not inside a git work tree");
  });
});

describe("artifact_publish in the composition", () => {
  it("is offered only when the profile enables artifacts", () => {
    const names = (raw: unknown) =>
      composeHostTools({ workspaceRoot: tmpdir(), config: validateConfig(raw) }).map((tool) => tool.spec.name);
    expect(names({})).not.toContain("artifact_publish");
    expect(names({ artifacts: { enabled: false } })).not.toContain("artifact_publish");
    expect(names({ artifacts: { enabled: true, directory: join(tmpdir(), "lh-artifacts-test") } })).toContain(
      "artifact_publish",
    );
  });
});

describe("artifacts in the session prompt and on this machine", () => {
  const context = { workspaceRoot: "/work" };
  it("adds the artifacts block only for a profile that enables artifacts", async () => {
    const off = sessionPromptOptions({ config: validateConfig({}), context });
    expect(off.systemMessage).not.toContain("artifact_publish");
    expect(off.systemPromptSourceBytes?.artifacts).toBeUndefined();
    const on = sessionPromptOptions({ config: validateConfig({ artifacts: { enabled: true } }), context });
    expect(on.systemMessage).toContain("[Artifacts.");
    expect(on.systemPromptSourceBytes?.artifacts).toBeGreaterThan(0);
    // A compaction composes it again.
    expect((await on.refreshSystemPrompt!())?.message).toContain("[Artifacts.");
  });

  it("opens the URL, else the local copy, and never joins a path of another shape", () => {
    const config = validateConfig({ artifacts: { enabled: true, directory: "/home/user/pagine" } });
    const artifact = {
      id: "0123456789ab",
      name: "bench",
      title: "Bench",
      kind: "html" as const,
      version: 2,
      file: "2026-11-20/bench-0123456789ab.html",
      publishedAt: "2026-11-20T10:00:00.000Z",
      sizeBytes: 10,
    };
    expect(localArtifactPath(config, artifact)).toBe(join("/home/user/pagine", "2026-11-20", "bench-0123456789ab.html"));
    expect(artifactLocation(config, { ...artifact, url: "http://127.0.0.1:8087/x" })).toBe("http://127.0.0.1:8087/x");
    expect(localArtifactPath(config, { file: "../../etc/passwd" })).toBeUndefined();
    expect(localArtifactPath(validateConfig({}), artifact)).toBeUndefined();
    expect(artifactNoticeLine(artifact, "/tmp/x.html")).toBe('artifact "Bench" v2 · html → /tmp/x.html');
  });
});
