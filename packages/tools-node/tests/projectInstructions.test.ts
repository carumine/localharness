import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ARTIFACTS_PROMPT_BLOCK } from "../src/artifacts/prompt.js";
import {
  composeCodingSystemMessage,
  composeCodingSystemPrompt,
  loadProjectInstructions,
  projectInstructionsBlock,
  workspaceExecutionBlock,
} from "../src/config/projectInstructions.js";

let workspace: string;

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), "localharness-instr-"));
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

describe("loadProjectInstructions", () => {
  it("loads a present LOCALHARNESS.md and renders a provenance-marked block", async () => {
    await writeFile(
      join(workspace, "LOCALHARNESS.md"),
      "# Conventions\nComments in English.\n",
      "utf8",
    );
    const instructions = await loadProjectInstructions(workspace);
    expect(instructions).toEqual({
      text: "# Conventions\nComments in English.",
      truncated: false,
    });
    const block = projectInstructionsBlock(instructions!);
    expect(block).toContain("Project instructions from LOCALHARNESS.md");
    expect(block).toContain("Comments in English.");
    expect(block).toContain("[End of project instructions]");
    expect(block).toContain("never override");
  });

  it("returns undefined for absent, empty and binary-looking files", async () => {
    expect(await loadProjectInstructions(workspace)).toBeUndefined();
    await writeFile(join(workspace, "LOCALHARNESS.md"), "  \n\t\n", "utf8");
    expect(await loadProjectInstructions(workspace)).toBeUndefined();
    await writeFile(join(workspace, "LOCALHARNESS.md"), "rules\0garbage", "utf8");
    expect(await loadProjectInstructions(workspace)).toBeUndefined();
  });

  // A workspace that kept its rules in AGENTS.md ran local sessions with no
  // project instructions at all.
  it("falls back to AGENTS.md when there is no LOCALHARNESS.md, and names it", async () => {
    await writeFile(join(workspace, "AGENTS.md"), "# Rules\nCommits are the owner's.\n", "utf8");
    const instructions = await loadProjectInstructions(workspace);
    expect(instructions).toEqual({
      text: "# Rules\nCommits are the owner's.",
      truncated: false,
      source: "AGENTS.md",
    });
    const block = projectInstructionsBlock(instructions!);
    expect(block).toContain("Project instructions from AGENTS.md");
    expect(block).not.toContain("LOCALHARNESS.md");
  });

  it("prefers LOCALHARNESS.md, and reads AGENTS.md when the own file is empty", async () => {
    await writeFile(join(workspace, "AGENTS.md"), "shared rules", "utf8");
    await writeFile(join(workspace, "LOCALHARNESS.md"), "own rules", "utf8");
    expect(await loadProjectInstructions(workspace)).toEqual({ text: "own rules", truncated: false });
    await writeFile(join(workspace, "LOCALHARNESS.md"), "  \n", "utf8");
    expect((await loadProjectInstructions(workspace))?.source).toBe("AGENTS.md");
  });

  it("truncates oversized instructions and says so in the block", async () => {
    await writeFile(join(workspace, "LOCALHARNESS.md"), "x".repeat(20_000), "utf8");
    const instructions = await loadProjectInstructions(workspace);
    expect(instructions?.truncated).toBe(true);
    expect(instructions?.text.length).toBe(16_384);
    expect(projectInstructionsBlock(instructions!)).toContain("truncated at 16384 chars");
  });

  it("renders an authoritative workspace and task write contract", () => {
    const block = workspaceExecutionBlock({
      workspaceRoot: "C:\\work\\fixture",
      terminalShell: "PowerShell",
      allowedWritePaths: ["src/app.ts", "test/app.test.ts"],
      protectedPaths: ["verify.mjs"],
    });
    expect(block).toContain("Workspace root: C:\\work\\fixture");
    expect(block).toContain("Terminal shell: PowerShell");
    expect(block).toContain("run_command cwd argument");
    expect(block).toContain("Allowed write scope: src/app.ts, test/app.test.ts");
    expect(block).toContain("Protected paths: verify.mjs");
    expect(block).toContain("inspect, edit, verify");
    expect(block).toContain("nested project");
  });

  it("places host context after workspace-authored instructions", () => {
    const message = composeCodingSystemMessage(
      "host rules",
      { workspaceRoot: "/work" },
      { text: "project rules", truncated: false },
    );
    expect(message.indexOf("host rules")).toBeLessThan(message.indexOf("project rules"));
    expect(message.indexOf("project rules")).toBeLessThan(message.indexOf("Workspace root: /work"));
  });

  it("accounts stable prompt blocks in UTF-8 bytes", () => {
    const composed = composeCodingSystemPrompt(
      "regole è",
      { workspaceRoot: "C:\\work" },
      { text: "convenzione ✓", truncated: false },
    );
    const encoder = new TextEncoder();
    const byteLength = (value: string): number => encoder.encode(value).byteLength;

    expect(composed.message).toBe(
      composeCodingSystemMessage(
        "regole è",
        { workspaceRoot: "C:\\work" },
        { text: "convenzione ✓", truncated: false },
      ),
    );
    expect(composed.sourceBytes).toEqual({
      baseSystemPrompt: byteLength("regole è"),
      projectInstructions: byteLength(
        projectInstructionsBlock({ text: "convenzione ✓", truncated: false }),
      ),
      workspaceContext: byteLength(
        workspaceExecutionBlock({ workspaceRoot: "C:\\work" }),
      ),
    });
  });

  it("places the artifacts block after the memory and accounts it, only when given", () => {
    const composed = composeCodingSystemPrompt(
      "host rules",
      { workspaceRoot: "/work" },
      undefined,
      "memory index",
      ARTIFACTS_PROMPT_BLOCK,
    );
    const message = composed.message;
    expect(message.indexOf("memory index")).toBeLessThan(message.indexOf("[Artifacts."));
    expect(message.indexOf("[End of artifacts instructions]")).toBeLessThan(message.indexOf("Workspace root: /work"));
    expect(composed.sourceBytes.artifacts).toBe(new TextEncoder().encode(ARTIFACTS_PROMPT_BLOCK).byteLength);
    const without = composeCodingSystemPrompt("host rules", { workspaceRoot: "/work" });
    expect(without.message).not.toContain("[Artifacts.");
    expect(without.sourceBytes.artifacts).toBeUndefined();
  });
});
