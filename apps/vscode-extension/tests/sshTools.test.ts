import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateConfig } from "@localharness/core";
import { composeHostTools } from "@localharness/host";
import type { RawExecution, ToolAdapter, Verification } from "@localharness/protocol";
import { describe, expect, it, vi } from "vitest";
import { withLiveSshPolicy } from "../src/chat/sshTools.js";

function stub(name: string, mark: string): ToolAdapter {
  return {
    spec: { name, description: mark, parameters: { type: "object", properties: {} } },
    execute: async (): Promise<RawExecution> =>
      ({ ok: true, detail: `executed ${mark}` }) as unknown as RawExecution,
    verify: async (): Promise<Verification> =>
      ({ status: "verified", detail: `verified ${mark}` }) as unknown as Verification,
  };
}

describe("withLiveSshPolicy", () => {
  it("resolves each call against the policy in force at that moment", async () => {
    let admitted = false;
    const shared = stub("mcp_tool", "shared");
    const [tool, passthrough] = withLiveSshPolicy(
      [stub("run_command", "blocked"), shared],
      [stub("run_command", "admitting"), shared],
      () => admitted,
    );

    expect(await tool!.execute({})).toMatchObject({ detail: "executed blocked" });
    admitted = true;
    expect(await tool!.execute({})).toMatchObject({ detail: "executed admitting" });
    expect(await tool!.verify({}, {} as RawExecution)).toMatchObject({
      detail: "verified admitting",
    });

    // Provider-owned adapters are the same object in both catalogues and must
    // reach the orchestrator unwrapped.
    expect(passthrough).toBe(shared);
  });

  it("publishes the blocked catalogue's specs", () => {
    const [tool] = withLiveSshPolicy(
      [stub("run_command", "blocked")],
      [stub("run_command", "admitting")],
      () => true,
    );
    expect(tool!.spec.description).toBe("blocked");
  });

  // `Required` is the point: an optional member added to ToolAdapter makes
  // this stub stop compiling until the wrapper is taught about it, and the
  // loop below then checks it without anyone remembering to add a case.
  it("forwards every optional adapter method to both catalogues", () => {
    const full = (name: string, mark: string): Required<ToolAdapter> => ({
      ...stub(name, mark),
      forgetConversation: vi.fn(),
    });
    const blocked = full("read_file", "blocked");
    const admitting = full("read_file", "admitting");
    const perCall = new Set(["spec", "execute", "verify"]);
    const optional = (Object.keys(blocked) as Array<keyof ToolAdapter>).filter(
      (key) => !perCall.has(key),
    );
    expect(optional).not.toHaveLength(0);

    for (const admitted of [false, true]) {
      const [tool] = withLiveSshPolicy([blocked], [admitting], () => admitted);
      for (const key of optional) {
        (tool![key] as () => void)();
        expect(blocked[key], `${key} on blocked, admitted=${admitted}`).toHaveBeenCalledTimes(1);
        expect(admitting[key], `${key} on admitting, admitted=${admitted}`).toHaveBeenCalledTimes(1);
        vi.mocked(blocked[key] as () => void).mockClear();
        vi.mocked(admitting[key] as () => void).mockClear();
      }
    }
  });
});

describe("a context handoff against the real read adapter", () => {
  // Under `SSH: allow` the reads used to go through the admitting
  // catalogue's read_file, and only the blocked one was told to forget.
  it.each([
    ["blocked", false],
    ["allow", true],
  ])("serves the bytes again after the handoff under SSH: %s", async (_label, admitted) => {
    const workspace = await mkdtemp(join(tmpdir(), "localharness-ssh-forget-"));
    try {
      await writeFile(join(workspace, "note.txt"), "alpha beta gamma\n", "utf8");
      const profile = validateConfig(undefined);
      const compose = (sshPolicy: "allow" | "blocked"): ToolAdapter[] =>
        composeHostTools({
          workspaceRoot: workspace,
          config: { ...profile, tools: { ...profile.tools, sshPolicy } },
        });
      const tools = withLiveSshPolicy(compose("blocked"), compose("allow"), () => admitted);
      const read = tools.find((tool) => tool.spec.name === "read_file")!;

      await read.execute({ path: "note.txt" });
      const repeat = await read.execute({ path: "note.txt" });
      expect(repeat.observations[0]?.message).toContain("byte-identical");

      // What turnExecution does when it replaces the conversation.
      for (const tool of tools) tool.forgetConversation?.();
      const fresh = await read.execute({ path: "note.txt" });
      expect(fresh.observations[0]?.message).toBe("alpha beta gamma\n");
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });
});

describe("the SSH selector against the real command adapter", () => {
  const compose = (sshPolicy: "allow" | "blocked"): ToolAdapter[] => {
    const profile = validateConfig(undefined);
    return composeHostTools({
      workspaceRoot: process.cwd(),
      config: { ...profile, tools: { ...profile.tools, sshPolicy } },
    });
  };
  const runCommand = (admitted: () => boolean): ToolAdapter =>
    withLiveSshPolicy(compose("blocked"), compose("allow"), admitted).find(
      (tool) => tool.spec.name === "run_command",
    )!;

  // The case that mattered: a profile that admits SSH, a chat switched to
  // "block". The tool set used to be composed under the profile
  // and kept admitting SSH while the composer line claimed it was blocked.
  it("rejects SSH once the chat blocks it, whatever the profile allows", async () => {
    const raw = (await runCommand(() => false).execute({
      command: "ssh user@example.com uptime",
    })) as RawExecution & { error?: { code?: string } };
    expect(raw.error?.code).toBe("SSH_BLOCKED");
  });

  it("stops rejecting on the policy once the chat admits it", async () => {
    // An SSH-shaped command whose program does not exist: whatever comes back,
    // it cannot be the transport policy, which is the whole assertion. Nothing
    // is dialled and no connection is attempted.
    const raw = (await runCommand(() => true).execute({
      command: "localharness-no-such-program git@example.com:repo.git",
      timeoutMs: 5_000,
    })) as RawExecution & { error?: { code?: string } };
    expect(raw.error?.code).not.toBe("SSH_BLOCKED");
    // The command's own five seconds were also vitest's default for the test:
    // a cold shell under a full suite reached both at once, and the test was
    // killed before it could see that even a timeout is not SSH_BLOCKED
    // (seen once in a full run, never alone).
  }, 30_000);
});
