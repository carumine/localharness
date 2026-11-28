import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PolicyFn } from "@localharness/core";
import type { ToolCallRequest, ToolSpec } from "@localharness/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  loadWorkspacePolicy,
  withWorkspacePolicy,
  WORKSPACE_POLICY_FILENAME,
  WorkspacePolicyError,
} from "../src/config/workspacePolicy.js";

let workspace: string;

const mutation: ToolSpec = {
  name: "write_file",
  description: "test",
  parameters: {},
  readonly: false,
};
const readonly: ToolSpec = { ...mutation, name: "read_file", readonly: true };
const allowed: PolicyFn = async () => ({ ruling: "allowed", reason: "global allow" });

function request(
  name: string,
  arguments_: Record<string, unknown>,
): ToolCallRequest {
  return { callId: "call-1", name, arguments: arguments_ };
}

const addPatch = (path: string, content: string): ToolCallRequest =>
  request("write_file", { path, content });

const updatePatch = (path: string, oldText: string, newText: string): ToolCallRequest =>
  request("edit_file", { path, old_string: oldText, new_string: newText });

const deletePatch = (path: string): ToolCallRequest => request("delete_file", { path });

async function writePolicy(body: string): Promise<void> {
  await writeFile(join(workspace, WORKSPACE_POLICY_FILENAME), body, "utf8");
}

async function decision(
  toolRequest: ToolCallRequest,
  spec: ToolSpec = { ...mutation, name: toolRequest.name },
) {
  const policy = await loadWorkspacePolicy(workspace);
  return withWorkspacePolicy(allowed, policy)(toolRequest, spec);
}

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), "localharness-policy-"));
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

describe("workspace Policy-as-Code loading", () => {
  it("is inactive when localharness.policy.yaml is absent", async () => {
    expect(await loadWorkspacePolicy(workspace)).toBeUndefined();
    expect(
      await withWorkspacePolicy(allowed, undefined)(request("write_file", {}), mutation),
    ).toEqual({ ruling: "allowed", reason: "global allow" });
  });

  it("loads strict defaults and exposes audit metadata", async () => {
    await writePolicy("version: 1\nrules: []\n");
    const policy = await loadWorkspacePolicy(workspace);
    expect(policy).toMatchObject({
      path: join(workspace, WORKSPACE_POLICY_FILENAME),
      ruleCount: 0,
      unstructuredTools: "deny",
    });
  });

  it.each([
    ["empty document", ""],
    ["wrong version", "version: 2\nrules: []\n"],
    ["unknown root key", "version: 1\nrules: []\nmode: safe\n"],
    ["rules is not an array", "version: 1\nrules: nope\n"],
    ["unknown rule key", "version: 1\nrules:\n  - id: x\n    path: x\n"],
    ["missing selector", "version: 1\nrules:\n  - id: x\n"],
    ["duplicate id", "version: 1\nrules:\n  - id: x\n    paths: [a]\n  - id: x\n    paths: [b]\n"],
    ["invalid id", "version: 1\nrules:\n  - id: 'bad id'\n    paths: [a]\n"],
    ["unsafe traversal glob", "version: 1\nrules:\n  - id: x\n    paths: ['../config/**']\n"],
    ["backslash glob", "version: 1\nrules:\n  - id: x\n    paths: ['config\\**']\n"],
    ["bad unstructured mode", "version: 1\nrules: []\nunstructuredTools: allow\n"],
  ])("fails closed for %s", async (_label, body) => {
    await writePolicy(body);
    await expect(loadWorkspacePolicy(workspace)).rejects.toBeInstanceOf(
      WorkspacePolicyError,
    );
  });

  it("reads a recording restriction, and refuses one that would widen recording", async () => {
    await writePolicy("version: 1\nrules: []\nrecording: off\n");
    expect((await loadWorkspacePolicy(workspace))?.recording).toBe("off");
    await writePolicy("version: 1\nrules: []\n");
    expect((await loadWorkspacePolicy(workspace))?.recording).toBeUndefined();
    await writePolicy("version: 1\nrules: []\nrecording: on\n");
    await expect(loadWorkspacePolicy(workspace)).rejects.toThrow(/can only restrict/);
  });

  it("rejects invalid YAML, binary content and oversized policy files", async () => {
    for (const body of ["version: [\n", "version: 1\0rules: []", "x".repeat(65_537)]) {
      await writePolicy(body);
      await expect(loadWorkspacePolicy(workspace)).rejects.toBeInstanceOf(
        WorkspacePolicyError,
      );
    }
  });
});

describe("workspace path policy", () => {
  beforeEach(async () => {
    await writePolicy(`version: 1
rules:
  - id: protect-config
    paths: ["/config/**", "*.pem", "src/?ecret.ts"]
    reason: protected project configuration
`);
  });

  it.each([
    ["edit_file", updatePatch("config/app.yaml", "a", "b")],
    ["write_file", addPatch("config/new.yaml", "safe")],
    ["delete_file", deletePatch("config/app.yaml")],
  ])("denies protected paths through %s", async (name, toolRequest) => {
    if (name !== "write_file") {
      await mkdir(join(workspace, "config"), { recursive: true });
      await writeFile(join(workspace, "config", "app.yaml"), "a", "utf8");
    }
    await expect(decision(toolRequest)).resolves.toMatchObject({
      ruling: "denied",
      reason: "protected project configuration",
    });
  });

  it("supports root-anchored *, ** and ? without letting * cross directories", async () => {
    expect(
      await decision(addPatch("key.pem", "x")),
    ).toMatchObject({ ruling: "denied" });
    expect(
      await decision(addPatch("src/secret.ts", "x")),
    ).toMatchObject({ ruling: "denied" });
    expect(
      await decision(addPatch("nested/key.pem", "x")),
    ).toMatchObject({ ruling: "allowed" });
  });

  it("allows unmatched paths to fall through to global policy", async () => {
    expect(
      await decision(addPatch("src/index.ts", "safe")),
    ).toEqual({ ruling: "allowed", reason: "global allow" });
  });

  it("protects the policy itself independently of configured rules", async () => {
    expect(
      await decision(
        updatePatch(WORKSPACE_POLICY_FILENAME, "rules", "disabled"),
      ),
    ).toMatchObject({ ruling: "denied" });
    expect(await decision(deletePatch(WORKSPACE_POLICY_FILENAME))).toMatchObject({
      ruling: "denied",
    });
  });

  it("fails closed for malformed or escaping structured arguments", async () => {
    expect(await decision(deletePatch("../outside"))).toMatchObject({
      ruling: "denied",
    });
    expect(await decision(request("delete_file", {}))).toMatchObject({
      ruling: "denied",
    });
    expect(await decision(request("delete_file", { path: "" }))).toMatchObject({
      ruling: "denied",
    });
  });
});

describe("workspace content policy", () => {
  beforeEach(async () => {
    await writePolicy(`version: 1
rules:
  - id: secrets
    contentContains: [SECRET, PRIVATE_KEY]
    reason: secret-bearing files are protected
  - id: generated-token
    paths: ["generated/**"]
    contentContains: [TOKEN]
`);
  });

  it.each(["edit_file", "delete_file"])(
    "denies %s when the existing source contains a protected marker",
    async (operation) => {
      await writeFile(join(workspace, "credentials.txt"), "name=SECRET", "utf8");
      const toolRequest =
        operation === "edit_file"
          ? updatePatch("credentials.txt", "name=SECRET", "label=SECRET")
          : deletePatch("credentials.txt");
      expect(await decision(toolRequest)).toMatchObject({
        ruling: "denied",
        reason: "secret-bearing files are protected",
      });
    },
  );

  it("denies protected markers in proposed add and update content", async () => {
    await writeFile(join(workspace, "plain.txt"), "plain", "utf8");
    for (const toolRequest of [
      addPatch("new.txt", "SECRET"),
      updatePatch("plain.txt", "plain", "PRIVATE_KEY"),
      updatePatch("plain.txt", "plain", "SECRET"),
    ]) {
      expect(await decision(toolRequest)).toMatchObject({
        ruling: "denied",
      });
    }
  });

  it("uses AND semantics when a rule has both path and content selectors", async () => {
    expect(
      await decision(addPatch("generated/a.ts", "TOKEN")),
    ).toMatchObject({ ruling: "denied" });
    expect(
      await decision(addPatch("generated/a.ts", "safe")),
    ).toMatchObject({ ruling: "allowed" });
    expect(
      await decision(addPatch("src/a.ts", "TOKEN")),
    ).toMatchObject({ ruling: "allowed" });
  });

  it("fails closed when protected content cannot be safely inspected", async () => {
    await writeFile(join(workspace, "binary.dat"), "safe\0SECRET", "utf8");
    await writeFile(join(workspace, "large.txt"), "x".repeat(2 * 1024 * 1024 + 1));
    for (const path of ["binary.dat", "large.txt"]) {
      expect(await decision(deletePatch(path))).toMatchObject({
        ruling: "denied",
      });
    }
  });
});

describe("unstructured tool policy and precedence", () => {
  it("denies terminal, MCP and indirect mutations by default", async () => {
    await writePolicy("version: 1\nrules: []\n");
    for (const [name, category] of [
      ["run_command", "terminal"],
      ["start_process", "terminal"],
      ["external_write", "mcp"],
      ["rename_symbol", undefined],
      ["git_stage", undefined],
      ["git_commit", undefined],
    ] as const) {
      const spec: ToolSpec = {
        ...mutation,
        name,
        ...(category ? { category } : {}),
      };
      expect(await decision(request(name, {}), spec)).toMatchObject({ ruling: "denied" });
    }
  });

  it("denies the browser tools, readonly ones included: their effects are outside the workspace", async () => {
    await writePolicy("version: 1\nrules: []\n");
    for (const [name, isReadonly] of [
      ["browser_snapshot", true],
      ["browser_click", false],
    ] as const) {
      const spec: ToolSpec = { ...mutation, name, readonly: isReadonly, category: "browser" };
      expect(await decision(request(name, {}), spec)).toMatchObject({ ruling: "denied" });
    }
  });

  it("lets readonly tools through and can explicitly inherit unstructured decisions", async () => {
    await writePolicy("version: 1\nrules: []\nunstructuredTools: inherit\n");
    expect(await decision(request("read_file", { path: "x" }), readonly)).toEqual({
      ruling: "allowed",
      reason: "global allow",
    });
    expect(
      await decision(request("run_command", { command: "test" }), {
        ...mutation,
        name: "run_command",
        category: "terminal",
      }),
    ).toEqual({ ruling: "allowed", reason: "global allow" });
  });

  it("allows workspace denial to override global allow", async () => {
    await writePolicy(
      "version: 1\nrules:\n  - id: lock\n    paths: [locked.txt]\n",
    );
    expect(
      await decision(addPatch("locked.txt", "x")),
    ).toMatchObject({ ruling: "denied" });
  });
});

// More of the same rules, spelled with literal requests: what is there is
// inspected as well as what is proposed, and a malformed call fails closed.
describe("workspace policy over write_file and edit_file", () => {
  beforeEach(async () => {
    await writePolicy(`version: 1
rules:
  - id: protect-config
    paths: ["/config/**"]
    reason: protected project configuration
  - id: secrets
    contentContains: [SECRET]
    reason: secret-bearing files are protected
`);
  });

  it("denies a protected path through either tool", async () => {
    for (const toolRequest of [
      request("write_file", { path: "config/app.yaml", content: "a: 1" }),
      request("edit_file", { path: "config/app.yaml", old_string: "a", new_string: "b" }),
    ]) {
      expect(await decision(toolRequest)).toMatchObject({
        ruling: "denied",
        reason: "protected project configuration",
      });
    }
  });

  it("inspects both what is there and what is proposed", async () => {
    await writeFile(join(workspace, "credentials.txt"), "name=SECRET", "utf8");
    await writeFile(join(workspace, "plain.txt"), "plain", "utf8");
    for (const toolRequest of [
      // A rewrite that would remove the marker along with the content.
      request("write_file", { path: "credentials.txt", content: "harmless" }),
      request("edit_file", { path: "credentials.txt", old_string: "name", new_string: "label" }),
      request("write_file", { path: "new.txt", content: "token=SECRET" }),
      request("edit_file", { path: "plain.txt", old_string: "plain", new_string: "SECRET" }),
    ]) {
      expect(await decision(toolRequest), JSON.stringify(toolRequest.arguments)).toMatchObject({
        ruling: "denied",
        reason: "secret-bearing files are protected",
      });
    }
  });

  it("lets an unmatched path fall through to the global policy", async () => {
    await writeFile(join(workspace, "plain.txt"), "plain", "utf8");
    for (const toolRequest of [
      request("write_file", { path: "src/index.ts", content: "export {};" }),
      request("edit_file", { path: "plain.txt", old_string: "plain", new_string: "simple" }),
    ]) {
      expect(await decision(toolRequest)).toEqual({ ruling: "allowed", reason: "global allow" });
    }
  });

  it("protects the policy file and fails closed on malformed arguments", async () => {
    for (const toolRequest of [
      request("write_file", { path: WORKSPACE_POLICY_FILENAME, content: "version: 1\nrules: []\n" }),
      request("edit_file", { path: WORKSPACE_POLICY_FILENAME, old_string: "SECRET", new_string: "X" }),
      request("write_file", { path: "../outside.txt", content: "x" }),
      request("write_file", { path: "a.txt" }),
      request("edit_file", { path: "a.txt", old_string: "x" }),
      request("edit_file", { old_string: "x", new_string: "y" }),
    ]) {
      expect(await decision(toolRequest), JSON.stringify(toolRequest.arguments)).toMatchObject({
        ruling: "denied",
      });
    }
  });
});
