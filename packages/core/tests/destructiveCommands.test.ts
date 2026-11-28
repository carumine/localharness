/**
 * Destructive command lines are confirmed even where the terminal is allowed.
 *
 * Seen in a chat on "Approve for me": `rm -rf` of a large model
 * directory ran without a question, while a read-only memory search waited
 * fifteen minutes for one. The table below is the whole decision: the line,
 * the profile's terminal and destructive policies, and the ruling.
 */

import { describe, expect, it } from "vitest";
import type { PolicyDecision, ToolSpec } from "@localharness/protocol";
import { ConfigError, policyFromConfig, validateConfig } from "../src/config.js";
import { destructiveCommandLine } from "../src/config/destructiveCommand.js";

const terminal: ToolSpec = {
  name: "run_command",
  description: "run_command",
  parameters: { type: "object", properties: {} },
  readonly: false,
  category: "terminal",
};

const rule = async (tools: Record<string, unknown>, command: string): Promise<PolicyDecision> =>
  policyFromConfig(validateConfig({ tools }).tools)(
    { callId: "c1", name: "run_command", arguments: { command } },
    terminal,
  );

describe("which command lines are destructive", () => {
  const destructive = [
    "rm -rf models/qwen/Q8_0",
    "rm --recursive out",
    "rm -rf src",
    "rm -rf .",
    "rm -rf *",
    "rm -rf build/../src",
    "rm -f ~/notes.txt",
    "rm ~/notes.txt",
    "rm /etc/hosts",
    "rm ../sibling/file",
    "cd lab && rm -rf logs/old",
    "ls; rm -rf tmp",
    "sudo rm -rf /var/cache/x",
    "nice -n 19 taskset -c 4-7 rm -rf big",
    "find . -name '*.bin' | xargs rm -f",
    "find logs -name '*.tmp' -delete",
    "find . -type f -exec rm {} +",
    "git reset --hard HEAD~1",
    "git -C repo reset --hard",
    "git clean -fd",
    "git clean --force -x",
    "dd if=/dev/zero of=disk.img bs=1M count=1",
    "truncate -s 0 server.log",
    "mkfs.ext4 /dev/sdb1",
    "shred -u secret.txt",
    "wipefs -a /dev/sdb",
    "Remove-Item -Recurse -Force build",
    "Remove-Item C:\\Users\\x\\file.txt",
    "rd /s /q build",
    "del /q *.log",
    "FOO=1 /bin/rm -rf x",
    'bash -c "echo; rm -rf x"',
  ];
  for (const line of destructive) {
    it(`flags: ${line}`, () => {
      expect(destructiveCommandLine(line)).toBeDefined();
    });
  }

  const ordinary = [
    "rm notes.txt",
    "rm -f package-lock.json",
    "rm -f a.png b.png",
    "rm -r build",
    "rm -Rf dist node_modules",
    "rm -rf apps/web/dist packages/core/__pycache__/",
    "rm src/old.ts src/older.ts",
    "rmdir empty-dir",
    "ls -la",
    "git status",
    "git reset HEAD file.ts",
    "git reset --soft HEAD~1",
    "git clean -n",
    "npm run format",
    "npm test 2>&1 | tail -20",
    "find . -name '*.ts'",
    "dd if=disk.img bs=1M count=1 status=none",
    "echo rm -rf is dangerous",
    "grep -r 'rm -rf' docs",
    "python3 build.py --force",
    "cp -rf a b",
  ];
  for (const line of ordinary) {
    it(`does not flag: ${line}`, () => {
      expect(destructiveCommandLine(line)).toBeUndefined();
    });
  }

  it("lets scratch space below the temporary directory go without a question", () => {
    const scratch = [
      'TMP=$(mktemp -d); firefox --headless --profile "$TMP" --screenshot /tmp/a.png; rm -rf "$TMP"',
      'P=$(mktemp -d /tmp/ff-XXXX) && run "$P" && rm -rf "$P"',
      "rm -rf /tmp/ffprof; mkdir -p /tmp/ffprof",
      "rm -f /tmp/stampa-400.png /var/tmp/build.log",
      'rm -rf "$TMPDIR/cache"',
    ];
    for (const line of scratch) expect(destructiveCommandLine(line), line).toBeUndefined();
    const notScratch = [
      "rm -rf /tmp",
      "rm -rf /tmp/",
      "rm -rf /tmp/*",
      "rm -rf /tmp/../home/user/models",
      "rm -rf /tmp/x models/qwen",
      'rm -rf "$TMP"',
      'TMP=$(mktemp -d); TMP=$HOME/models; rm -rf "$TMP"',
    ];
    for (const line of notScratch) expect(destructiveCommandLine(line), line).toBeDefined();
  });

  it("does not read heredoc bodies, commit messages or the word format as commands", () => {
    const python = "cd ~/proj && python3 - <<'EOF'\nimport yaml\nformat = 'x'\nrm -rf /\nEOF";
    expect(destructiveCommandLine(python)).toBeUndefined();
    expect(destructiveCommandLine('git commit -m "deps: x\n\nformat the wasm path"')).toBeUndefined();
    expect(destructiveCommandLine("printf '%s' x | format")).toBeUndefined();
    // A heredoc read by a shell is commands, and still counts.
    expect(destructiveCommandLine("bash <<'EOF'\nrm -rf models\nEOF")).toBe("recursive or forced removal (rm -r/-f)");
    expect(destructiveCommandLine("format D: /q")).toBeDefined();
  });

  it("reads absolute and ~ paths inside the workspace as inside when the host says where it is", () => {
    const context = { workspaceRoot: "/home/u/Workspace", homeDir: "/home/u" };
    expect(destructiveCommandLine("rm -rf ~/Workspace/Stampa3D/servizio/__pycache__", [], context)).toBeUndefined();
    expect(destructiveCommandLine("rm ~/Workspace/Stampa3D/foto/prova.jpg", [], context)).toBeUndefined();
    expect(destructiveCommandLine("rm -f /home/u/Workspace/a.log", [], context)).toBeUndefined();
    // Still asked: a tree that no build recreates, a path outside, a climb with .., no context at all.
    expect(destructiveCommandLine("rm -rf ~/Workspace/models", [], context)).toBeDefined();
    expect(destructiveCommandLine("rm ~/notes.txt", [], context)).toBeDefined();
    expect(destructiveCommandLine("rm ~/Workspace/../x", [], context)).toBeDefined();
    expect(destructiveCommandLine("rm ~/Workspace/a.log")).toBeDefined();
    expect(destructiveCommandLine("rm -rf ~/Workspace", [], context)).toBeDefined();
  });

  it("adds the profile's own patterns, without regard to case", () => {
    expect(destructiveCommandLine("terraform destroy -auto-approve", ["Terraform Destroy"])).toBe(
      'matches tools.destructiveCommandPatterns "Terraform Destroy"',
    );
    expect(destructiveCommandLine("terraform plan", ["terraform destroy"])).toBeUndefined();
  });
});

describe("the decision table", () => {
  const RM = "rm -rf models/qwen/Q8_0";
  const RM_REASON = "recursive or forced removal (rm -r/-f)";
  const table: Array<[string, Record<string, unknown>, string, PolicyDecision]> = [
    // A real session: the terminal allowed, the default for destructive lines.
    ["allowed terminal, default", { terminalPolicy: "allow" }, RM,
      { ruling: "needs_confirmation", reason: `tools.destructiveCommands=ask: ${RM_REASON}` }],
    ["allowed terminal, ask", { terminalPolicy: "allow", destructiveCommands: "ask" }, RM,
      { ruling: "needs_confirmation", reason: `tools.destructiveCommands=ask: ${RM_REASON}` }],
    ["allowed terminal, allow: as before", { terminalPolicy: "allow", destructiveCommands: "allow" }, RM,
      { ruling: "allowed", reason: "tools.terminalPolicy=allow" }],
    ["allowed terminal, deny", { terminalPolicy: "allow", destructiveCommands: "deny" }, RM,
      { ruling: "denied", reason: `tools.destructiveCommands=deny: ${RM_REASON}` }],
    ["terminal asks: the terminal's question, as before", { terminalPolicy: "ask" }, RM,
      { ruling: "needs_confirmation", reason: "tools.terminalPolicy=ask" }],
    ["terminal asks, destructive denied: denied", { terminalPolicy: "ask", destructiveCommands: "deny" }, RM,
      { ruling: "denied", reason: `tools.destructiveCommands=deny: ${RM_REASON}` }],
    ["terminal asks, destructive allowed: the terminal's question", { terminalPolicy: "ask", destructiveCommands: "allow" }, RM,
      { ruling: "needs_confirmation", reason: "tools.terminalPolicy=ask" }],
    ["terminal denied wins over everything", { terminalPolicy: "deny", destructiveCommands: "allow" }, RM,
      { ruling: "denied", reason: "tools.terminalPolicy=deny" }],
    ["an ordinary line under an allowed terminal", { terminalPolicy: "allow" }, "npm test",
      { ruling: "allowed", reason: "tools.terminalPolicy=allow" }],
    ["a read-only line under an asking terminal", { terminalPolicy: "ask" }, "git status",
      { ruling: "allowed", reason: "read-only command line" }],
    ["a pattern of the profile", { terminalPolicy: "allow", destructiveCommandPatterns: ["kubectl delete"] }, "kubectl delete ns prod",
      { ruling: "needs_confirmation", reason: 'tools.destructiveCommands=ask: matches tools.destructiveCommandPatterns "kubectl delete"' }],
  ];
  for (const [label, tools, command, expected] of table) {
    it(label, async () => {
      expect(await rule(tools, command)).toEqual(expected);
    });
  }

  it("needs no key in config.yaml: the default is ask", () => {
    expect(validateConfig({}).tools.destructiveCommands).toBe("ask");
    expect(validateConfig({}).tools.destructiveCommandPatterns).toEqual([]);
  });

  it("refuses a malformed value", () => {
    expect(() => validateConfig({ tools: { destructiveCommands: "maybe" } })).toThrow(ConfigError);
    expect(() => validateConfig({ tools: { destructiveCommandPatterns: "rm" } })).toThrow(ConfigError);
    expect(() => validateConfig({ tools: { destructiveCommandPatterns: [""] } })).toThrow(ConfigError);
  });
});

describe("MCP tools a server declares read-only", () => {
  const mcp = (readOnlyHint?: boolean): ToolSpec => ({
    name: "mcp_notes_search",
    description: "search",
    parameters: { type: "object", properties: {} },
    readonly: false,
    category: "mcp",
    ...(readOnlyHint === undefined ? {} : { readOnlyHint }),
  });
  const ruleMcp = (tools: Record<string, unknown>, spec: ToolSpec) =>
    policyFromConfig(validateConfig({ tools }).tools)(
      { callId: "c1", name: spec.name, arguments: {} },
      spec,
    );

  it("follow mcpPolicy when no read-only policy is stated", async () => {
    expect(await ruleMcp({ mcpPolicy: "ask" }, mcp(true))).toEqual({
      ruling: "needs_confirmation",
      reason: "tools.mcpPolicy=ask",
    });
  });

  it("follow mcpReadOnlyPolicy when it is stated", async () => {
    expect(await ruleMcp({ mcpPolicy: "ask", mcpReadOnlyPolicy: "allow" }, mcp(true))).toEqual({
      ruling: "allowed",
      reason: "tools.mcpReadOnlyPolicy=allow",
    });
  });

  it("do not let the claim lift a deny, nor reach a tool that makes no claim", async () => {
    expect((await ruleMcp({ mcpPolicy: "deny", mcpReadOnlyPolicy: "allow" }, mcp(true))).ruling).toBe("denied");
    expect((await ruleMcp({ mcpPolicy: "ask", mcpReadOnlyPolicy: "allow" }, mcp())).ruling).toBe(
      "needs_confirmation",
    );
    expect((await ruleMcp({ mcpPolicy: "ask", mcpReadOnlyPolicy: "allow" }, mcp(false))).ruling).toBe(
      "needs_confirmation",
    );
  });
});
