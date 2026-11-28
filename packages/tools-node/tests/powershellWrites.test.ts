/**
 * What a PowerShell command line may not do to workspace files behind
 * the file tools — and, as much, what it must stay free to do. A guard that
 * refuses `2>&1` or a build clearing its own output would be switched off
 * within the hour, and then it protects nothing.
 */

import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { powershellWorkspaceWrite } from "../src/execution/powershellWrites.js";
import { resolveShell, runCommandTool } from "../src/execution/runCommand.js";
import { gitIgnoreProbe } from "../src/git/repositories.js";

const workspaces = new Set<string>();

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "localharness-pswrite-"));
  workspaces.add(root);
  return root;
}

afterEach(async () => {
  await Promise.all([...workspaces].map((root) => rm(root, { recursive: true, force: true })));
  workspaces.clear();
});

/** The guard's answer for a command run at the root of a plain workspace. */
async function refusal(command: string, root = "/workspace"): Promise<string | undefined> {
  return powershellWorkspaceWrite(command, { workspaceRoot: root, cwd: root });
}

describe("redirection into a file", () => {
  // Seen in a session: `echo "..." > file` after a refused patch. Windows PowerShell
  // 5.1 wrote UTF-16LE and the source file came out full of NUL bytes.
  it.each([
    'echo "export const a = 1;" > src/a.ts',
    "echo x >> notes.md",
    "npm run build > build.log 2>&1",
    "Get-Content a.ts 2> errors.txt",
    'Write-Output x >"quoted name.txt"',
    "git log --pretty=format:%h->%s",
  ])("refuses %s", async (command) => {
    const message = await refusal(command);
    expect(message).toContain("cannot redirect output into a workspace file");
    expect(message).toContain("write_file or edit_file");
  });

  it.each([
    // What is kept out of the shell is source: a log is not.
    "npm run build > $env:TEMP\\build.log 2>&1",
    "npm run build > dist/build.log",
    "npm test 2>> coverage/errors.txt",
    "npm run build 2>&1",
    "npm test *>&1",
    "git status 2>$null",
    "Remove-Variable x > $null",
    "node build.js 1> nul",
    'Write-Output "a > b"',
    "Write-Output 'x >> y'",
    "<# a note #> Get-Date",
    "if ($count -gt 3) { Write-Output many }",
  ])("leaves %s alone", async (command) => {
    expect(await refusal(command)).toBeUndefined();
  });
});

describe("cmdlets and .NET calls that write a file", () => {
  it.each([
    ["Set-Content -Path source.ts -Value 'bad'", "Set-Content"],
    ["Set-Content -Value 'bad' source.ts", "Set-Content"],
    ["pnpm exec prettier SPEC.md | Out-File -Encoding utf8 SPEC.fmt.md", "Out-File"],
    ["Get-Date | Out-File $target", "Out-File"],
    ["New-Item -ItemType File -Path empty.ts", "New-Item -ItemType File"],
    ["npm run build | Tee-Object -FilePath build.log", "Tee-Object"],
    ["npm run build | tee build.log", "Tee-Object"],
    ["[IO.File]::WriteAllText('a.ts', $text)", "[IO.File]::WriteAllText"],
    ["[System.IO.File]::AppendAllText('a.ts', $text)", "[IO.File]::AppendAllText"],
    ["[System.IO.File]::Delete('a.ts')", "[IO.File]::Delete"],
  ])("refuses %s", async (command, named) => {
    const message = await refusal(command);
    expect(message).toContain(`${named} cannot create or rewrite workspace files`);
  });

  it.each([
    "npm run build | Tee-Object -FilePath $env:TEMP\\build.log",
    "npm run build | tee -Append dist/build.log",
    // Recorded in a session: a formatter's output sent to the temp folder
    // to diff against the original, turned away as if it were a source write.
    "pnpm exec prettier SPEC.md 2>$null | Out-File -Encoding utf8 $env:TEMP\\spec.fmt.md",
    "Set-Content -Path dist/version.txt -Value '1.0.0'",
    "npm run build | Tee-Object -Variable log",
    "[IO.File]::ReadAllText('a.ts')",
    "[System.IO.File]::Exists('a.ts')",
    "Get-ChildItem src/tee/",
    "New-Item -ItemType Directory -Path src/new",
  ])("leaves %s alone", async (command) => {
    expect(await refusal(command)).toBeUndefined();
  });
});

describe("deleting, moving and copying", () => {
  it.each([
    "Remove-Item src/app/doc.service.ts",
    "Remove-Item -Force -Path src\\app\\doc.service.ts",
    "rm src/a.ts",
    "del a.ts, b.ts",
    "Remove-Item -Recurse -Force src",
    "Remove-Item *.spec.ts",
    "Remove-Item $target",
    "Move-Item src/a.ts src/b.ts",
    "mv src/a.ts $env:TEMP\\a.ts",
    "Rename-Item old.ts new.ts",
    "Copy-Item template.ts src/new.ts",
    "cp a.ts -Destination b.ts",
    "if (Test-Path a.ts) { Remove-Item a.ts }",
    "git status; rm a.ts",
  ])("refuses %s", async (command) => {
    const message = await refusal(command);
    expect(message).toContain("cannot delete, move or copy over workspace files");
    expect(message).toContain("Delete a file with delete_file");
  });

  it("refuses paths that only arrive through the pipeline", async () => {
    const message = await refusal("Get-ChildItem -Recurse *.spec.ts | Remove-Item");
    expect(message).toContain("its paths come from the pipeline");
  });

  it.each([
    // Build and dependency output, the same set the workspace walk skips.
    "Remove-Item -Recurse -Force dist",
    "rm -r node_modules",
    "Remove-Item -Recurse -Force packages/web/dist/*",
    "Remove-Item coverage -Recurse -ErrorAction SilentlyContinue",
    // Outside the workspace.
    "Remove-Item $env:TEMP\\scratch.txt",
    "Copy-Item src/a.ts $env:TEMP\\a.ts",
    "Copy-Item src/a.ts -Destination dist/a.ts",
    // Not files at all.
    "Remove-Item Env:FOO",
    "git rm --cached a.ts",
    "npm run rm",
    "@{ move = 1; copy = 2 }",
  ])("leaves %s alone", async (command) => {
    expect(await refusal(command)).toBeUndefined();
  });

  it("resolves a relative path against the directory the command runs in", async () => {
    const context = { workspaceRoot: "/workspace", cwd: "/workspace/packages/web" };
    expect(await powershellWorkspaceWrite("Remove-Item ../../../elsewhere/x.txt", context))
      .toBeUndefined();
    expect(await powershellWorkspaceWrite("Remove-Item ../core/src/a.ts", context))
      .toContain('"../core/src/a.ts" is a workspace path');
  });

  it("lets a path git ignores go, and holds one it tracks", async () => {
    const root = await workspace();
    const git = (...args: string[]): void => {
      execFileSync("git", args, { cwd: root, stdio: "pipe" });
    };
    git("init", "--initial-branch=main");
    await writeFile(join(root, ".gitignore"), ".angular/\n*.log\n", "utf8");
    await mkdir(join(root, ".angular", "cache"), { recursive: true });
    await writeFile(join(root, "app.ts"), "export {};\n", "utf8");
    const context = { workspaceRoot: root, cwd: root, isIgnored: gitIgnoreProbe(root) };

    expect(await powershellWorkspaceWrite("Remove-Item -Recurse -Force .angular/cache", context))
      .toBeUndefined();
    expect(await powershellWorkspaceWrite("Remove-Item build.log", context)).toBeUndefined();
    // The same line drawn for a redirection: a log git ignores may be written.
    expect(await powershellWorkspaceWrite("npm run build > build.log 2>&1", context)).toBeUndefined();
    expect(await powershellWorkspaceWrite("npm run build > app.ts", context))
      .toContain("cannot redirect output into a workspace file");
    expect(await powershellWorkspaceWrite("Remove-Item app.ts", context))
      .toContain('"app.ts" is a workspace path');
  }, 30_000);
});

describe("run_command under PowerShell", () => {
  it("turns the write away before anything runs", async () => {
    const root = await workspace();
    const tool = runCommandTool(root, resolveShell("powershell"));

    for (const command of ['echo "x" > source.ts', "Remove-Item source.ts"]) {
      const raw = await tool.execute({ command });
      expect(raw.error?.code).toBe("COMMAND_REFUSED");
      expect(raw.error?.message).toMatch(/write_file|delete_file/);
      expect(raw.error?.message).not.toContain("apply_patch");
    }
  });
});
