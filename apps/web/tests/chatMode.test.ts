import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSession } from "../src/host/session.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) =>
      rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    ),
  );
});

describe("private artifact chat mode", () => {
  it("hides its storage root, keeps policy-gated tools and excludes project services", async () => {
    const root = join(tmpdir(), `localharness-web-chat-${randomUUID()}`);
    const home = join(root, "home");
    const storage = join(root, "chat-storage");
    const config = join(home, ".localharness", "config.yaml");
    roots.push(root);
    await mkdir(join(home, ".localharness"), { recursive: true });
    await mkdir(storage, { recursive: true });
    await writeFile(
      config,
      [
        "defaultProfile: local",
        "profiles:",
        "  local:",
        "    model:",
        "      apiBase: http://127.0.0.1:1/v1",
        "      model: test-model",
        "    agent:",
        "      toolRouting:",
        "        enabled: true",
        "        include: [run_command]",
        "      observationProjection:",
        "        enabled: true",
        "        tools:",
        "          run_command: 4096",
        "    mcp:",
        "      servers:",
        "        configured_mcp:",
        "          command: must-not-start-in-chat-mode",
        "    lsp:",
        "      servers:",
        "        configured_lsp:",
        "          command: must-not-start-in-chat-mode",
        "          extensions: [.ts]",
        "",
      ].join("\n"),
      "utf8",
    );

    const session = await WebSession.create(
      {
        workspaceRoot: storage,
        mode: "chat",
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          LOCALHARNESS_CONFIG: config,
          LOCALHARNESS_PROFILE: "local",
        },
      },
      () => undefined,
    );
    try {
      const state = session.snapshot();
      expect(state.mode).toBe("chat");
      expect(state.workspace).toBeUndefined();
      expect(state.services).toEqual([]);
      expect(state.policies).toMatchObject({
        files: "ask",
        terminal: "ask",
        mcp: "deny",
      });
      expect(session.setPermissionMode("allow")).toBe(true);
      expect(session.snapshot().policies).toMatchObject({
        files: "allow",
        terminal: "allow",
        mcp: "deny",
      });
      await writeFile(join(storage, "artifact.txt"), "ready", "utf8");
      expect(await session.downloadableArtifact("artifact.txt"))
        .toBe(join(storage, "artifact.txt"));
      expect(await session.downloadableArtifact(".")).toBeUndefined();
      expect(await session.downloadableArtifact("../outside.txt")).toBeUndefined();
      const diagnostics = await session.diagnostics();
      expect(diagnostics.text).not.toContain("configured_mcp");
      expect(diagnostics.text).not.toContain("configured_lsp");
    } finally {
      await session.dispose();
    }
  });
});
