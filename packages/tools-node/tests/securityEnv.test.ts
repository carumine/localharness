import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { rejectSshCommand, sanitizedChildEnv, sshBlockReason } from "../src/common.js";
import { execToolProcess } from "../src/execution/process/execToolProcess.js";
import { BackgroundProcessManager } from "../src/execution/backgroundProcess.js";
import { runCommandTool, type ShellIdentity } from "../src/execution/runCommand.js";

const nodeShell: ShellIdentity = {
  command: process.execPath,
  args: ["-e"],
  label: "node",
};

describe("child process environment", () => {
  it("does not inherit host credentials into tool processes", () => {
    const env = sanitizedChildEnv({
      PATH: "path",
      HOME: "home",
      LOCALHARNESS_API_KEY: "secret",
      GITHUB_TOKEN: "token",
      DB_PASSWORD: "password",
      AWS_ACCESS_KEY_ID: "access-key",
      AZURE_STORAGE_KEY: "storage-key",
      GITHUB_PAT: "pat",
      CI_JOB_JWT: "jwt",
      DATABASE_URL: "postgres://user:pass@example.test/db",
      KUBECONFIG: "kubeconfig",
      NPM_CONFIG__AUTH: "npm-auth",
      GIT_SSH_COMMAND: "ssh -i private.key",
      SSH_AGENT_PID: "1234",
      NORMAL_FLAG: "1",
      GIT_AUTHOR_NAME: "Developer",
      PWD: "/workspace",
    });

    expect(env).toEqual({
      PATH: "path",
      HOME: "home",
      NORMAL_FLAG: "1",
      GIT_AUTHOR_NAME: "Developer",
      PWD: "/workspace",
    });
  });

  it("also removes credentials whose names glue the word on or name a session", () => {
    const env = sanitizedChildEnv({
      PATH: "path",
      PGPASSWORD: "x",
      MYSQL_PWD: "x",
      HTPASSWD: "x",
      GPG_PASSPHRASE: "x",
      PASSPHRASE: "x",
      TS_AUTHKEY: "x",
      TAILSCALE_AUTHKEY: "x",
      OPENAIKEY: "x",
      HFTOKEN: "x",
      CLIENTSECRET: "x",
      BW_SESSION: "x",
      OP_SESSION_myaccount: "x",
      // Ordinary desktop and tool variables keep flowing.
      DESKTOP_SESSION: "ubuntu",
      XDG_SESSION_TYPE: "wayland",
      XDG_SESSION_ID: "2",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
      SESSION_MANAGER: "local/host:@/tmp/.ICE-unix/1",
      TOKENIZERS_PARALLELISM: "false",
      KEYMAP: "us",
      PASSIVE_MODE: "1",
    });

    expect(env).toEqual({
      PATH: "path",
      DESKTOP_SESSION: "ubuntu",
      XDG_SESSION_TYPE: "wayland",
      XDG_SESSION_ID: "2",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
      SESSION_MANAGER: "local/host:@/tmp/.ICE-unix/1",
      TOKENIZERS_PARALLELISM: "false",
      KEYMAP: "us",
      PASSIVE_MODE: "1",
    });
  });

  it("keeps ordinary overrides but requires an explicit opt-in for launch credentials", () => {
    const base = { API_TOKEN: "parent" };
    const overrides = { TOOL_MODE: "test", SERVICE_TOKEN: "configured" };
    expect(sanitizedChildEnv(base, overrides)).toEqual({ TOOL_MODE: "test" });
    expect(
      sanitizedChildEnv(base, overrides, { allowSensitiveOverrides: true }),
    ).toEqual({ TOOL_MODE: "test", SERVICE_TOKEN: "configured" });
  });

  it("removes a real inherited secret from foreground and background processes", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "localharness-env-"));
    const manager = new BackgroundProcessManager();
    const name = "LOCALHARNESS_SECURITY_TEST_SECRET";
    const previous = process.env[name];
    process.env[name] = "must-not-leak";
    const probe = `process.stdout.write(process.env.${name} ?? "missing")`;
    try {
      const foreground = await runCommandTool(workspace, nodeShell).execute({ command: probe });
      expect(
        foreground.observations.find((entry) => entry.source === "stdout")?.message,
      ).toBe("missing");

      const background = manager.start(nodeShell, probe, workspace);
      await new Promise<void>((resolve, reject) => {
        background.child.once("error", reject);
        background.child.once("close", () => resolve());
      });
      expect(background.stdout.readFrom(0).text).toBe("missing");
    } finally {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
      await manager.closeAll();
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("blocks SSH entry points before a child process is spawned", async () => {
    expect(sshBlockReason("ssh", ["example.test"])).toContain("disabled");
    expect(sshBlockReason("git", ["clone", "ssh://example.test/repo"])).toContain("disabled");
    expect(sshBlockReason("powershell.exe", ["-Command", "ssh example.test"])).toContain("disabled");
    expect(sshBlockReason("echo", ["ssh"])).toBeUndefined();
    expect(() => rejectSshCommand("scp", ["file", "host:/tmp/file"])).toThrowError(
      expect.objectContaining({ code: "SSH_BLOCKED" }),
    );

    const workspace = await mkdtemp(join(tmpdir(), "localharness-ssh-"));
    const manager = new BackgroundProcessManager();
    try {
      const foreground = await runCommandTool(workspace, nodeShell).execute({
        command: "ssh example.test",
      });
      expect(foreground.error).toMatchObject({ code: "SSH_BLOCKED" });
      expect(() => manager.start(nodeShell, "sftp example.test", workspace)).toThrowError(
        expect.objectContaining({ code: "SSH_BLOCKED" }),
      );
    } finally {
      await manager.closeAll();
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("allows SSH entry points only with an explicit launcher opt-in", async () => {
    expect(sshBlockReason("ssh", ["example.test"], { allowSsh: true })).toBeUndefined();
    expect(() =>
      rejectSshCommand("scp", ["file", "host:/tmp/file"], { allowSsh: true }),
    ).not.toThrow();

    const workspace = await mkdtemp(join(tmpdir(), "localharness-ssh-allow-"));
    const manager = new BackgroundProcessManager();
    try {
      const foreground = await runCommandTool(workspace, nodeShell, {
        allowSsh: true,
      }).execute({ command: "ssh example.test", timeoutMs: 1 });
      expect(foreground.error?.code).not.toBe("SSH_BLOCKED");

      expect(() =>
        manager.start(nodeShell, "sftp example.test", workspace, {
          allowSsh: true,
        }),
      ).not.toThrow();

      const generic = await execToolProcess("ssh", ["example.test"], {
        cwd: workspace,
        timeoutMs: 1,
        maxOutputChars: 128,
        allowSsh: true,
      });
      expect(generic.stderr).not.toContain("disabled by LocalHarness policy");
    } finally {
      await manager.closeAll();
      await rm(workspace, { recursive: true, force: true });
    }
  }, 15_000);
});
