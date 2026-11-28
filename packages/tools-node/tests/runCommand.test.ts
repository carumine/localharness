/**
 * run_command contract: the exit code is the outcome. Exit 0 verifies,
 * anything else fails — the founding rule of this project.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  effectiveTimeoutMs,
  resolveShell,
  runCommandTool,
} from "../src/execution/runCommand.js";

async function makeWorkspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), "localharness-cmd-"));
}

const shell = resolveShell("auto");

describe("runCommandTool", () => {
  it("captures stdout and verifies exit code 0", async () => {
    const ws = await makeWorkspace();
    const tool = runCommandTool(ws, shell);

    const raw = await tool.execute({ command: "echo hi" });
    expect(raw.error).toBeUndefined();
    const stdout = raw.observations.find((o) => o.source === "stdout");
    expect(stdout?.message).toContain("hi");

    const verification = await tool.verify({ command: "echo hi" }, raw);
    expect(verification.status).toBe("success");
  // A cold shell on a loaded runner can take longer than vitest's default
  // five seconds to answer `echo`; what is under test is the capture.
  }, 30_000);

  it("fails with EXIT_NONZERO on a non-zero exit code (exit-code honesty rule)", async () => {
    const ws = await makeWorkspace();
    const raw = await runCommandTool(ws, shell).execute({ command: "exit 7" });
    expect(raw.error?.code).toBe("EXIT_NONZERO");
    expect(raw.error?.details).toEqual({ exitCode: 7 });
  });

  it("preserves a native process exit code through PowerShell", async () => {
    if (process.platform !== "win32") return;
    const ws = await makeWorkspace();
    const raw = await runCommandTool(ws, resolveShell("powershell")).execute({
      command: 'node -e "process.exit(5)"',
    });

    expect(raw.error?.code).toBe("EXIT_NONZERO");
    expect(raw.error?.details).toEqual({ exitCode: 5 });
    expect(raw.observations.at(-1)?.message).toBe("exit code 5");
  });

  it("fails with TIMEOUT when the command does not finish in time", async () => {
    const ws = await makeWorkspace();
    const raw = await runCommandTool(ws, shell).execute({
      command: 'node -e "setTimeout(function(){},15000)"',
      timeoutMs: 500,
    });
    expect(raw.error?.code).toBe("TIMEOUT");
    // The model chose too little: it is told how much more it may ask for.
    expect(raw.error?.message).toBe(
      "command did not finish within 500ms (timeoutMs may be raised up to 600000)",
    );
  }, 15_000);

  // An Angular build that needs three to four minutes, killed at
  // the 120 s the model had asked for, and run three times in all.
  describe("the timeout a command runs under", () => {
    const profile = {
      defaultMs: 120_000,
      maxMs: 900_000,
      commands: { "ng build": 600_000, "npm run e2e": 1_800_000 },
    };

    it("uses the built-in bounds when the profile sets none", () => {
      expect(effectiveTimeoutMs("npm test", undefined)).toEqual({ timeoutMs: 60_000, maxMs: 600_000 });
      expect(effectiveTimeoutMs("npm test", 999_999)).toEqual({
        timeoutMs: 600_000,
        maxMs: 600_000,
        cappedFrom: 999_999,
      });
    });

    it("takes its default and its ceiling from the profile", () => {
      expect(effectiveTimeoutMs("npm test", undefined, profile).timeoutMs).toBe(120_000);
      expect(effectiveTimeoutMs("npm test", 400_000, profile).timeoutMs).toBe(400_000);
      expect(effectiveTimeoutMs("npm test", 5_000_000, profile).timeoutMs).toBe(900_000);
    });

    it("gives a command the profile names as slow at least its floor", () => {
      // Whatever the model asked for, and wherever in the line it appears.
      expect(effectiveTimeoutMs("npx NG BUILD --configuration production", 120_000, profile))
        .toEqual({ timeoutMs: 600_000, maxMs: 900_000, floor: "ng build" });
      expect(effectiveTimeoutMs("cd app; ng build", undefined, profile).timeoutMs).toBe(600_000);
      // A floor may exceed the ceiling: it is the owner's own statement.
      expect(effectiveTimeoutMs("npm run e2e", 60_000, profile).timeoutMs).toBe(1_800_000);
      // A longer request is not shortened by a floor.
      expect(effectiveTimeoutMs("ng build", 800_000, profile).timeoutMs).toBe(800_000);
    });

    // 39 of the 68 timeouts on record had asked for 600000 ms under a silent
    // 300000 ceiling, and were sent again with the same 600000.
    it("says so when the timeout asked for was above the ceiling", async () => {
      const ws = await makeWorkspace();
      const raw = await runCommandTool(ws, shell, { timeouts: { maxMs: 500 } }).execute({
        command: 'node -e "setTimeout(function(){},15000)"',
        timeoutMs: 600_000,
      });

      expect(raw.error?.code).toBe("TIMEOUT");
      expect(raw.error?.message).toContain("did not finish within 500ms");
      expect(raw.error?.message).toContain("the 600000ms asked for exceeds this profile's ceiling of 500ms");
      expect(raw.error?.message).toContain("asking again changes nothing");
    }, 15_000);

    it("states the profile's bounds in the tool schema", () => {
      const spec = runCommandTool("/workspace", shell, { timeouts: profile }).spec;
      const properties = spec.parameters.properties as Record<string, { description: string }>;
      expect(properties.timeoutMs!.description).toBe("Timeout in ms (default 120000, max 900000)");
    });
  });

  it("caps captured output at arrival and reports the dropped volume", async () => {
    const ws = await makeWorkspace();
    // ~1 MiB of stdout; the sink must keep only the head plus a drop marker.
    const raw = await runCommandTool(ws, shell).execute({
      command: 'node -e "process.stdout.write(\'y\'.repeat(1048576))"',
    });
    expect(raw.error).toBeUndefined();
    const stdout = raw.observations.find((o) => o.source === "stdout");
    expect(stdout?.message.length).toBeLessThan(9_000);
    expect(stdout?.message).toContain("[output truncated:");
    expect(stdout?.message).toContain("more chars dropped]");
  }, 15_000);

  // A build prints its progress first and its errors last. Keeping only the
  // first 8 KB showed the model the bundling log of a failed build and none
  // of the failures.
  it("keeps the end of a long output, where the errors and the summary are", async () => {
    const ws = await makeWorkspace();
    const script =
      "process.stdout.write('BUILD STARTED\\n' + 'chunk emitted\\n'.repeat(60000) + " +
      "'ERROR in src/app.ts: TS2304 Cannot find name\\nBUILD FAILED\\n')";
    const raw = await runCommandTool(ws, shell).execute({ command: `node -e "${script}"` });

    const stdout = raw.observations.find((o) => o.source === "stdout")?.message ?? "";
    expect(stdout.startsWith("BUILD STARTED")).toBe(true);
    expect(stdout).toContain("ERROR in src/app.ts: TS2304 Cannot find name");
    expect(stdout.trimEnd().endsWith("BUILD FAILED")).toBe(true);
    expect(stdout).toMatch(/\[output truncated: \d+ more chars dropped\] \[the last \d+ chars follow\]/);
    expect(stdout.length).toBeLessThan(9_000);
  }, 15_000);

  // A workspace on an unplugged drive answered five calls in a row with a
  // bare "ENOENT ... realpath 'D:\'".
  it("says the workspace is gone instead of a bare ENOENT", async () => {
    const gone = join(await makeWorkspace(), "unplugged");
    const raw = await runCommandTool(gone, shell).execute({ command: "echo hi" });

    expect(raw.error?.code).toBe("WORKSPACE_UNAVAILABLE");
    expect(raw.error?.message).toContain("cannot be reached");
  });

  // Test runners colour their output even into a pipe when told to, and the
  // model was handed "[31m[1mAssertionError[22m".
  it("hands the model text, without the terminal's colour sequences", async () => {
    const ws = await makeWorkspace();
    const script =
      "const e=String.fromCharCode(27);" +
      "process.stdout.write(e+'[31m'+e+'[1mAssertionError'+e+'[22m'+e+'[39m: expected 1 to be 2\\n')";
    const raw = await runCommandTool(ws, shell).execute({ command: `node -e "${script}"` });

    const stdout = raw.observations.find((o) => o.source === "stdout")?.message ?? "";
    expect(stdout.trim()).toBe("AssertionError: expected 1 to be 2");
  }, 15_000);

  it("does not hang on a command that reads stdin", async () => {
    const ws = await makeWorkspace();
    const started = Date.now();
    // Reading stdin returns immediately because the host closed the pipe.
    const raw = await runCommandTool(ws, shell).execute({
      command:
        'node -e "process.stdin.on(\'data\', function(){}); process.stdin.on(\'end\', function(){ process.exit(0) })"',
      timeoutMs: 20_000,
    });
    expect(raw.error).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 30_000);

  it("rejects a cwd escaping the workspace", async () => {
    const ws = await makeWorkspace();
    const raw = await runCommandTool(ws, shell).execute({
      command: "echo hi",
      cwd: "..",
    });
    expect(raw.error?.code).toBe("PATH_OUTSIDE_WORKSPACE");
  });

  it("declares its shell identity in the tool description", () => {
    const ws = "irrelevant";
    const tool = runCommandTool(ws, resolveShell("powershell"));
    expect(tool.spec.description).toContain("PowerShell");
    expect(tool.spec.description).toContain("cwd argument");
    expect(tool.spec.category).toBe("terminal");
  });

  it("rejects obvious Bash syntax before spawning Windows PowerShell", async () => {
    const ws = await makeWorkspace();
    const tool = runCommandTool(ws, resolveShell("powershell"));
    const raw = await tool.execute({
      command: "cd nested && cat > out.txt << 'EOF'",
    });

    // Not INVALID_ARGS: the loop answers that one as a malformed call.
    expect(raw.error?.code).toBe("COMMAND_REFUSED");
    expect(raw.error?.message).toContain("Windows PowerShell 5.1");
    expect(raw.error?.message).toContain("cwd argument");
  });

  it("does not mistake quoted shell examples for active syntax", async () => {
    if (process.platform !== "win32") return;
    const ws = await makeWorkspace();
    const raw = await runCommandTool(ws, resolveShell("powershell")).execute({
      command: "Write-Output 'use && only in bash'",
    });

    expect(raw.error).toBeUndefined();
  });

  it("rejects direct PowerShell file writers before they change the workspace", async () => {
    const ws = await makeWorkspace();
    const tool = runCommandTool(ws, resolveShell("powershell"));

    for (const command of [
      "Set-Content -Path source.ts -Value 'bad'",
      "New-Item -ItemType File -Path empty.ts",
    ]) {
      const raw = await tool.execute({ command });
      expect(raw.error?.code).toBe("COMMAND_REFUSED");
      expect(raw.error?.message).toContain("write_file or edit_file");
    }
  });
});

describe("resolveShell on a POSIX host", () => {
  const posix = process.platform !== "win32";

  it.runIf(posix)("picks bash for auto when there is one, and sh when there is none", () => {
    expect(resolveShell("auto", () => true)).toEqual({ command: "bash", args: ["-c"], label: "bash" });
    expect(resolveShell("auto", () => false)).toEqual({ command: "/bin/sh", args: ["-c"], label: "sh" });
    // A profile that names a shell gets it, whatever is installed.
    expect(resolveShell("sh", () => true).label).toBe("sh");
    expect(resolveShell("bash", () => false).label).toBe("bash");
  });

  // `diff <(…) <(…)` under /bin/sh (dash) on Debian or Ubuntu —
  // "Syntax error: "(" unexpected".
  it.runIf(posix && resolveShell("auto").label === "bash")(
    "runs a process substitution under the default shell",
    async () => {
      const ws = await mkdtemp(join(tmpdir(), "localharness-shell-"));
      try {
        const raw = await runCommandTool(ws, resolveShell("auto")).execute({
          command: "diff <(printf 'a\\n') <(printf 'a\\n') && echo same",
        });
        expect(raw.error).toBeUndefined();
        expect(raw.observations.map((entry) => entry.message).join("\n")).toContain("same");
      } finally {
        await rm(ws, { recursive: true, force: true });
      }
    },
    20_000,
  );
});
