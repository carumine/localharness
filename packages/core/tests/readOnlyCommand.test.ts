/**
 * The read-only command classifier and the admission fast-path it feeds.
 *
 * Most of these cases are refusals. That is the point: the classifier exists to
 * stop asking about `git status`, and every line it cannot read literally has
 * to keep asking — a false positive here runs an unapproved command.
 */

import { describe, expect, it } from "vitest";
// The two predicates come from the module that defines them and no longer
// from the barrel: they are not public core API, and a package test must not
// force them to become one.
import {
  isReadOnlyCommandLine,
  isReadOnlyCommandRequest,
} from "../src/config/readOnlyCommand.js";
import { policyFromConfig } from "../src/config.js";

describe("isReadOnlyCommandLine", () => {
  it("admits the inspection commands the prompt was being spent on", () => {
    for (const command of [
      "git status",
      "git status --short",
      "git log --oneline -n 20",
      "git diff",
      "git diff --stat HEAD~1",
      "git show HEAD",
      "git rev-parse --abbrev-ref HEAD",
      "git ls-files",
      "git blame src/index.ts",
      "ls -la",
      "cat package.json",
      "head -n 40 README.md",
      "wc -l src/index.ts",
      "pwd",
      "node --version",
      "npm -v",
      "git --version",
    ]) {
      expect(isReadOnlyCommandLine(command), command).toBe(true);
    }
  });

  it("refuses a line the shell could turn into something else", () => {
    // Each of these STARTS with a read-only command: matching a prefix is
    // exactly the mistake this guard exists to avoid.
    for (const command of [
      "git status; rm -rf .",
      "git status && npm publish",
      "git log > log.txt",
      "git log >> log.txt",
      "cat package.json | sh",
      "echo $(rm -rf .)",
      "echo `rm -rf .`",
      // Assembled rather than written: a literal "${" here is the very thing
      // under test, and the linter would read it as a template gone wrong.
      `ls $${"{HOME}"}`,
      "ls (Get-ChildItem)",
      "git status\nrm -rf .",
    ]) {
      expect(isReadOnlyCommandLine(command), command).toBe(false);
    }
  });

  it("refuses a quoted line rather than unwrapping it", () => {
    // The classifier does not emulate a shell, so it never vouches for a value
    // it would have to unquote first.
    expect(isReadOnlyCommandLine('git log --grep="fix"')).toBe(false);
    expect(isReadOnlyCommandLine("cat 'my file.txt'")).toBe(false);
  });

  it("refuses git sub-commands that write, and escapes out of ones that do not", () => {
    for (const command of [
      "git push",
      "git commit -m x",
      "git checkout main",
      "git clean -fd",
      "git reset --hard",
      // Reporting and mutating forms differ by one argument: not worth guessing.
      "git branch",
      "git tag",
      "git stash",
      "git config user.name",
      "git remote -v",
      // Read-only sub-commands handed a file to write or a program to run.
      "git diff --output=out.diff",
      "git log -o out.txt",
      "git diff --ext-diff",
      "git grep -O less foo",
      "git fetch --upload-pack=evil",
    ]) {
      expect(isReadOnlyCommandLine(command), command).toBe(false);
    }
  });

  it("refuses the spellings git accepts for an option that runs a program", () => {
    // Git takes any unambiguous prefix of a long option and clusters short
    // ones: `--open-f=rm -e .` runs `rm` on every matching file.
    for (const command of [
      "git grep -O./x.sh hello",
      "git grep -nO./x.sh hello",
      "git grep --open-files-in-p=./x.sh hello",
      "git grep --open-f=rm -e .",
      "git grep --open-f=rm hello",
      "git grep --op hello",
      "git log --out=x",
      "git diff --outp=x",
      "git diff --ext",
      "git ls-files -o",
    ]) {
      expect(isReadOnlyCommandLine(command), command).toBe(false);
    }
  });

  it("refuses a line that reads outside the working directory", () => {
    for (const command of [
      "cat ~/.ssh/id_ed25519",
      "cat ~/.localharness/config.yaml",
      "cat /home/user/.ssh/id_ed25519",
      "cat ../../.ssh/id_rsa",
      "cat src/../../x",
      "head -c 4000 ~/.aws/credentials",
      "ls -la ~/.ssh",
      "type C:\\Users\\user\\secret.txt",
      "git diff --no-index /etc/passwd /dev/null",
      "git blame --contents=/etc/passwd a",
      "git grep -f/etc/passwd x",
      "git grep -f~/x y",
      "git grep -f../x y",
      // The accepted cost of the rule: these read harmlessly and now ask.
      "ls /tmp",
      "cat ../x",
      "git log -Sfoo",
    ]) {
      expect(isReadOnlyCommandLine(command), command).toBe(false);
    }
  });

  it("keeps admitting the ordinary inspection lines after those rules", () => {
    for (const command of [
      "git status --short",
      "git log --oneline -n 20",
      "git diff --stat HEAD~1",
      "git diff HEAD..main",
      "git log main...feature",
      "git log -p --since=2.weeks",
      "git show HEAD:a.txt",
      "git grep -n hello src",
      "cat README.md",
      "cat a..b.txt",
      "ls -la",
    ]) {
      expect(isReadOnlyCommandLine(command), command).toBe(true);
    }
  });

  it("never lets a build command run project code, whatever the arguments say", () => {
    for (const command of [
      "npm test",
      "npm run build",
      // `npm version` writes package.json and tags the repository.
      "npm version patch",
      "npx tsc",
      "node script.js",
      "python setup.py",
      "cargo build",
      "mvn package",
    ]) {
      expect(isReadOnlyCommandLine(command), command).toBe(false);
    }
  });

  it("refuses anything argument zero does not name exactly", () => {
    for (const command of [
      "",
      "   ",
      "FOO=bar git status",
      "./git status",
      "/usr/bin/git status",
      "..\\git status",
      "sudo ls",
      "rm -rf .",
      "curl http://example.test",
      // find can delete and execute; tee writes.
      "find . -delete",
      "tee out.txt",
      `git log ${"x".repeat(600)}`,
    ]) {
      expect(isReadOnlyCommandLine(command), command).toBe(false);
    }
  });

  it("allows the ambient facts bare and refuses their argument forms", () => {
    expect(isReadOnlyCommandLine("date")).toBe(true);
    // `date` takes arguments only to SET the clock.
    expect(isReadOnlyCommandLine("date -s 2020-01-01")).toBe(false);
    expect(isReadOnlyCommandLine("whoami")).toBe(true);
    expect(isReadOnlyCommandLine("whoami /priv")).toBe(false);
  });

  it("reads the command argument exactly where the adapter reads it", () => {
    const request = (args: Record<string, unknown>) => ({
      callId: "c1",
      name: "run_command",
      arguments: args,
    });
    expect(isReadOnlyCommandRequest(request({ command: "git status" }))).toBe(true);
    expect(
      isReadOnlyCommandRequest(request({ command: "git status", cwd: "src" })),
    ).toBe(true);
    expect(isReadOnlyCommandRequest(request({ cmd: "git status" }))).toBe(false);
    expect(isReadOnlyCommandRequest(request({ command: 42 }))).toBe(false);
    expect(isReadOnlyCommandRequest(request({}))).toBe(false);
  });
});

describe("policyFromConfig terminal fast-path", () => {
  const terminalSpec = {
    name: "run_command",
    description: "",
    parameters: {},
    readonly: false,
    category: "terminal" as const,
  };
  const call = (command: string) => ({
    callId: "c1",
    name: "run_command",
    arguments: { command },
  });
  const tools = (terminalPolicy: "ask" | "allow" | "deny") => ({
    fileWritesPolicy: "ask" as const,
    terminalPolicy,
    mcpPolicy: "ask" as const,
    shell: "auto" as const,
  });

  it("admits a read-only command line without asking", async () => {
    const decision = await policyFromConfig(tools("ask"))(
      call("git status"),
      terminalSpec,
    );
    expect(decision.ruling).toBe("allowed");
    expect(decision.reason).toContain("read-only command line");
  });

  it("still asks for every command line it cannot vouch for", async () => {
    for (const command of [
      "npm test",
      "git status; rm -rf .",
      "git push",
      "git grep --open-files-in-p=./x.sh hello",
      "git grep -O./x.sh hello",
      "git grep --open-f=rm -e .",
      "cat ~/.ssh/id_ed25519",
      "cat ~/.localharness/config.yaml",
      "ls /tmp",
      "cat ../x",
      "git log -Sfoo",
    ]) {
      const decision = await policyFromConfig(tools("ask"))(
        call(command),
        terminalSpec,
      );
      expect(decision.ruling, command).toBe("needs_confirmation");
      expect(decision.reason, command).toContain("terminalPolicy");
    }
  });

  it("waives the question, never the ban", async () => {
    // A host or workspace that denies the terminal keeps denying it: this
    // fast-path removes a prompt, and a prompt is not what a deny is.
    const decision = await policyFromConfig(tools("deny"))(
      call("git status"),
      terminalSpec,
    );
    expect(decision.ruling).toBe("denied");
    expect(decision.reason).toContain("terminalPolicy");
  });
});
