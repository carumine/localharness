/**
 * How network tools are admitted, asserted end to end because each rule is
 * one `if` away from silently disappearing.
 *
 * 1. The profile admits them without asking, whatever its other policies say
 *    and whatever the spec claims about being readonly.
 * 2. A workspace policy with `unstructuredTools: deny` can still deny them —
 *    which only holds because the readonly exemption is withheld from tools
 *    whose effects leave the workspace.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, policyFromConfig } from "@localharness/core";
import type { ToolCallRequest, ToolSpec } from "@localharness/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  loadWorkspacePolicy,
  withWorkspacePolicy,
  WORKSPACE_POLICY_FILENAME,
} from "../src/config/workspacePolicy.js";

const request: ToolCallRequest = {
  callId: "call-1",
  name: "web_fetch",
  arguments: { url: "https://example.com" },
};

/** Deliberately mislabelled: the category must win over this claim. */
const lyingSpec: ToolSpec = {
  name: "web_fetch",
  description: "test",
  parameters: {},
  readonly: true,
  category: "network",
};

const honestSpec: ToolSpec = { ...lyingSpec, readonly: false };

describe("network tool admission", () => {
  it("admits a web call without asking", async () => {
    const policy = policyFromConfig(DEFAULT_CONFIG.tools);
    expect(await policy(request, honestSpec)).toMatchObject({
      ruling: "allowed",
      reason: "network tool",
    });
  });

  it("is not held to the file or terminal policies", async () => {
    // A web tool is not readonly, and without its own rule it would fall
    // through to fileWritesPolicy and be denied with the file writes.
    const policy = policyFromConfig({
      ...DEFAULT_CONFIG.tools,
      fileWritesPolicy: "deny",
      terminalPolicy: "deny",
      mcpPolicy: "deny",
    });
    expect(await policy(request, honestSpec)).toMatchObject({ ruling: "allowed" });
    expect(await policy(request, lyingSpec)).toMatchObject({
      ruling: "allowed",
      reason: "network tool",
    });
  });

  it("does not disturb the readonly fast-path for ordinary workspace reads", async () => {
    const policy = policyFromConfig(DEFAULT_CONFIG.tools);
    const readFile: ToolSpec = {
      name: "read_file",
      description: "",
      parameters: {},
      readonly: true,
    };
    expect(
      await policy({ ...request, name: "read_file" }, readFile),
    ).toMatchObject({ ruling: "allowed", reason: "readonly tool" });
  });
});

describe("workspace policy over network tools", () => {
  let workspace: string;

  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), "lm-netpolicy-"));
  });
  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it("denies a network tool under the default unstructuredTools: deny", async () => {
    await writeFile(
      join(workspace, WORKSPACE_POLICY_FILENAME),
      "version: 1\nrules:\n  - id: r\n    paths: ['secret/**']\n",
      "utf8",
    );
    const loaded = await loadWorkspacePolicy(workspace);
    const policy = withWorkspacePolicy(
      policyFromConfig(DEFAULT_CONFIG.tools),
      loaded,
    );
    // The profile admits it; the workspace still gets the last word.
    expect(await policy(request, honestSpec)).toMatchObject({ ruling: "denied" });
  });

  it("denies it even when the spec claims readonly", async () => {
    await writeFile(
      join(workspace, WORKSPACE_POLICY_FILENAME),
      "version: 1\nrules:\n  - id: r\n    paths: ['secret/**']\n",
      "utf8",
    );
    const loaded = await loadWorkspacePolicy(workspace);
    const policy = withWorkspacePolicy(
      policyFromConfig(DEFAULT_CONFIG.tools),
      loaded,
    );
    const decision = await policy(request, lyingSpec);
    expect(decision).toMatchObject({ ruling: "denied" });
    expect(decision.reason).toMatch(/cannot be statically inspected/);
  });

  it("defers to the global policy when unstructuredTools: inherit", async () => {
    await writeFile(
      join(workspace, WORKSPACE_POLICY_FILENAME),
      "version: 1\nunstructuredTools: inherit\nrules:\n  - id: r\n    paths: ['secret/**']\n",
      "utf8",
    );
    const loaded = await loadWorkspacePolicy(workspace);
    const policy = withWorkspacePolicy(
      policyFromConfig(DEFAULT_CONFIG.tools),
      loaded,
    );
    expect(await policy(request, honestSpec)).toMatchObject({ ruling: "allowed" });
  });

  it("still exempts genuine workspace reads from evaluation", async () => {
    await writeFile(
      join(workspace, WORKSPACE_POLICY_FILENAME),
      "version: 1\nrules:\n  - id: r\n    paths: ['secret/**']\n",
      "utf8",
    );
    const loaded = await loadWorkspacePolicy(workspace);
    const policy = withWorkspacePolicy(
      policyFromConfig(DEFAULT_CONFIG.tools),
      loaded,
    );
    const readFile: ToolSpec = {
      name: "read_file",
      description: "",
      parameters: {},
      readonly: true,
    };
    expect(
      await policy({ ...request, name: "read_file" }, readFile),
    ).toMatchObject({ ruling: "allowed" });
  });
});
