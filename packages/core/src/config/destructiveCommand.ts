/**
 * Which terminal command lines can destroy what cannot be brought back.
 *
 * "Approve for me" admits every command line without asking, and that is what
 * it is for. But it put `rm -rf` of a large model directory on the same
 * footing as `ls`: the deletion ran without a question, while a read-only
 * memory search in the same chat waited fifteen minutes for one. The risk of a
 * command follows the damage it can do, and the damage of a recursive delete,
 * a hard reset or a disk tool is of another order than a build's.
 *
 * This module answers one question: does this line contain something
 * destructive? It is the reverse of readOnlyCommand.ts and leans the other
 * way. A false positive costs one question under a mode that otherwise asks
 * none; a false negative leaves things as they were before this module. So
 * the line is read loosely — split on the shell's separators, wrappers such as
 * `sudo`, `xargs` or `nice` skipped — and anything that looks like one of the
 * listed operations counts. It is a confirmation for the person at the
 * keyboard, not a sandbox: a command that builds `rm` out of variables or
 * runs a script that deletes is not seen, and SECURITY.md says so.
 */

import type { ToolCallRequest } from "@localharness/protocol";

/** Where one command ends and the next may begin. */
const SEPARATORS = /\|\||&&|[;&|\n\r`(){}]|\$\(/;

/** Programs that run the command after them; their own options are skipped. */
const WRAPPERS: ReadonlySet<string> = new Set([
  "sudo",
  "doas",
  "env",
  "nohup",
  "time",
  "nice",
  "ionice",
  "taskset",
  "chrt",
  "stdbuf",
  "timeout",
  "command",
  "exec",
  "builtin",
  "xargs",
  "busybox",
]);

/** Wrapper options that take the next token as their value. */
const WRAPPER_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "-n", // nice, xargs
  "-u", // sudo, env
  "-g", // sudo
  "-c", // ionice
  "-p", // chrt
  "-I", // xargs
  "-L", // xargs
  "-P", // xargs
  "-s", // timeout
  "-k", // timeout
]);

/** Disk and filesystem tools: nothing they do is undone by a rebuild. */
const ALWAYS_DESTRUCTIVE: ReadonlyMap<string, string> = new Map([
  ["mkfs", "creates a filesystem (mkfs)"],
  ["mke2fs", "creates a filesystem (mke2fs)"],
  ["mkswap", "formats a swap area (mkswap)"],
  ["wipefs", "wipes filesystem signatures (wipefs)"],
  ["shred", "overwrites files beyond recovery (shred)"],
  ["fdisk", "edits a partition table (fdisk)"],
  ["sfdisk", "edits a partition table (sfdisk)"],
  ["parted", "edits a partition table (parted)"],
  ["blkdiscard", "discards a device's blocks (blkdiscard)"],
  ["truncate", "truncates files (truncate)"],
  ["format", "formats a volume (format)"],
  ["format-volume", "formats a volume (Format-Volume)"],
  ["clear-disk", "clears a disk (Clear-Disk)"],
  ["remove-partition", "removes a partition (Remove-Partition)"],
]);

/**
 * An argument naming something outside the working directory: a home or
 * absolute path, a drive, or a `..` segment (the same reading as
 * readOnlyCommand.ts). The policy does not know the workspace's own absolute
 * path, so an absolute path inside it counts too: one more question, never one
 * fewer.
 */
const OUTSIDE_WORKSPACE = /^(~|[\\/]|[A-Za-z]:)|(^|[\\/])\.\.([\\/]|$)/;

/** PowerShell's -Recurse and -Force, in any unambiguous abbreviation. */
const POWERSHELL_RECURSE_OR_FORCE = /^-(r|re|rec|recu|recur|recurs|recurse|fo|for|forc|force)$/i;

/**
 * Scratch space that a command may empty without a question: something below
 * /tmp, /var/tmp or $TMPDIR (never the directory itself, a whole-directory glob
 * or a path that climbs out with ..), or a variable the same command line filled
 * from mktemp. A Firefox profile made with `mktemp -d` and removed after the
 * screenshot is not the model directory the rule exists for.
 */
const SCRATCH_ROOT = /^(\/tmp|\/var\/tmp|\$TMPDIR|\$\{TMPDIR\})\/(.+)$/;

function isScratchTarget(argument: string, mktempVariables: ReadonlySet<string>): boolean {
  if (/(^|[\\/])\.\.([\\/]|$)/.test(argument)) return false;
  const root = SCRATCH_ROOT.exec(argument);
  if (root !== null) {
    const first = root[2]!.split("/")[0]!;
    return first !== "" && /[^*?[\]]/.test(first);
  }
  const variable = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?(\/.*)?$/.exec(argument);
  return variable !== null && mktempVariables.has(variable[1]!);
}

/**
 * Directories a build, a test run or an install recreates: removing them is how
 * a clean rebuild starts, not a loss. Matched on the last path segment, inside
 * the workspace only, with no glob and no `..`.
 */
const REGENERABLE = new Set([
  "node_modules", "dist", "build", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", "target",
  ".cache", "coverage", ".next", ".turbo", ".parcel-cache", ".vite", "out-tsc",
]);

function isRegenerable(target: string): boolean {
  if (/[*?[\]]/.test(target) || /(^|[\\/])\.\.([\\/]|$)/.test(target)) return false;
  const last = target.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "";
  return REGENERABLE.has(last);
}

/**
 * Where the chat works, when the caller knows it. The policy runs in core,
 * which has no filesystem: the host passes the workspace's absolute path and
 * the home directory, so that `rm ~/proj/build.log` inside a workspace at
 * `~/proj` is read as inside, not as "absolute, therefore outside".
 */
export interface DestructiveContext {
  workspaceRoot?: string;
  homeDir?: string;
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/$/, "");
}

/** True when the argument names something inside the workspace root (absolute or ~), with no `..` and no glob at the root. */
function insideWorkspace(argument: string, context: DestructiveContext): boolean {
  const root = context.workspaceRoot;
  if (!root || /(^|[\\/])\.\.([\\/]|$)/.test(argument)) return false;
  let path = argument;
  if (path === "~" || path.startsWith("~/")) {
    if (!context.homeDir) return false;
    path = context.homeDir + path.slice(1);
  } else if (!/^([\\/]|[A-Za-z]:)/.test(path)) {
    return false;
  }
  const windows = /^[A-Za-z]:/.test(root) || /^[A-Za-z]:/.test(path);
  const a = normalizePath(windows ? path.toLowerCase() : path);
  const r = normalizePath(windows ? root.toLowerCase() : root);
  return a.startsWith(`${r}/`) && a.length > r.length + 1;
}

/**
 * Heredoc bodies are input to the program before them, not command lines:
 * `python3 - <<'EOF'` followed by Python. They are dropped before the line is
 * split, unless the program reading them is a shell, whose body is commands.
 */
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish"]);

function withoutHeredocBodies(commandLine: string): string {
  const lines = commandLine.split("\n");
  const out: string[] = [];
  let terminator: string | undefined;
  for (const line of lines) {
    if (terminator !== undefined) {
      if (line.replace(/^\t+/, "").trim() === terminator) terminator = undefined;
      continue;
    }
    out.push(line);
    const match = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(line);
    if (match) {
      const before = line.slice(0, match.index);
      const segment = before.split(SEPARATORS).pop() ?? before;
      const program = commandTokens(segment)[0];
      if (program === undefined || !SHELLS.has(programName(program))) terminator = match[2]!;
    }
  }
  return out.join("\n");
}

/** Newlines inside quotes belong to one argument (a commit message), not to new commands. */
function joinQuotedNewlines(commandLine: string): string {
  let out = "";
  let quote: string | undefined;
  for (const char of commandLine) {
    if (quote === undefined && (char === "'" || char === '"')) quote = char;
    else if (quote !== undefined && char === quote) quote = undefined;
    out += quote !== undefined && (char === "\n" || char === "\r") ? " " : char;
  }
  return out;
}

/** Variables the command line assigns from mktemp: `TMP=$(mktemp -d)`. */
function mktempVariables(commandLine: string): Set<string> {
  const names = new Set<string>();
  for (const match of commandLine.matchAll(/(?:^|[\s;&|(])([A-Za-z_][A-Za-z0-9_]*)=["']?\$\(\s*mktemp\b[^)]*\)/g)) {
    names.add(match[1]!);
  }
  // A variable assigned anything else as well might point anywhere by the time rm runs.
  for (const name of [...names]) {
    const assignments = commandLine.match(new RegExp(`(?:^|[\\s;&|(])${name}=`, "g")) ?? [];
    const fromMktemp = commandLine.match(new RegExp(`(?:^|[\\s;&|(])${name}=["']?\\$\\(\\s*mktemp\\b`, "g")) ?? [];
    if (assignments.length !== fromMktemp.length) names.delete(name);
  }
  return names;
}

function unquote(token: string): string {
  return token.replace(/^["']+|["']+$/g, "");
}

/** Argument zero as a lower-case program name: no directory, no `.exe`. */
function programName(token: string): string {
  const base = token.split(/[\\/]/).pop() ?? token;
  return base.toLowerCase().replace(/\.exe$/, "");
}

/** The tokens of one command, wrappers and assignments stripped from the front. */
function commandTokens(segment: string): string[] {
  const tokens = segment.trim().split(/\s+/).filter((token) => token !== "").map(unquote);
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      index += 1;
      continue;
    }
    if (!WRAPPERS.has(programName(token))) break;
    const wrapper = programName(token);
    index += 1;
    // The wrapper's own options, and a value where one is expected.
    while (index < tokens.length) {
      const option = tokens[index]!;
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(option)) {
        index += 1;
      } else if (option.startsWith("-")) {
        index += WRAPPER_VALUE_OPTIONS.has(option) ? 2 : 1;
      } else if (
        (wrapper === "timeout" || wrapper === "taskset" || wrapper === "chrt") &&
        /^[0-9.,xa-fA-F]+[smhd]?$/.test(option)
      ) {
        // timeout's duration, taskset's mask, chrt's priority.
        index += 1;
      } else {
        break;
      }
    }
  }
  return tokens.slice(index);
}

function shortFlagsInclude(argument: string, letters: RegExp): boolean {
  return /^-[A-Za-z]+$/.test(argument) && letters.test(argument.slice(1));
}

/** What one command destroys, or undefined. */
function destructiveCommand(
  tokens: readonly string[],
  scratch: ReadonlySet<string> = new Set(),
  context: DestructiveContext = {},
): string | undefined {
  const [first, ...args] = tokens;
  if (first === undefined) return undefined;
  const name = programName(first);
  const always = ALWAYS_DESTRUCTIVE.get(name) ?? (name.startsWith("mkfs.") ? "creates a filesystem (mkfs)" : undefined);
  // cmd's `format` formats only when it names a volume (`format D:`); a word
  // "format" at the start of a segment (a heredoc line, a message) is not it.
  if (name === "format" && !args.some((argument) => /^[A-Za-z]:\\?$|^\/fs:/i.test(argument))) return undefined;
  if (always !== undefined) return always;
  const outside = args.find((argument) => !argument.startsWith("-") && OUTSIDE_WORKSPACE.test(argument));

  switch (name) {
    case "rm": {
      const targets = args.filter((argument) => !argument.startsWith("-"));
      if (targets.length > 0 && targets.every((target) => isScratchTarget(target, scratch))) return undefined;
      if (args.includes("--no-preserve-root")) return "recursive or forced removal (rm -r/-f)";
      const outsideTarget = targets.find(
        (target) => OUTSIDE_WORKSPACE.test(target) && !isScratchTarget(target, scratch) && !insideWorkspace(target, context),
      );
      if (outsideTarget !== undefined) return `removal outside the workspace (rm ${outsideTarget})`;
      const recursive = args.some(
        (argument) =>
          shortFlagsInclude(argument, /[rR]/) || argument === "--recursive" || /^-(r|re|rec|recu|recur|recurs|recurse)$/i.test(argument),
      );
      // No target on the line: the names come from xargs or a pipe, so nobody has read them.
      if (targets.length === 0) return "removal of names read from input (xargs rm)";
      // Files in the workspace, forced or not, are one file at a time and mostly in git: no question.
      if (!recursive) return undefined;
      // A tree goes without a question only when every target is one a build or an install makes again.
      if (targets.length > 0 && targets.every(isRegenerable)) return undefined;
      return "recursive or forced removal (rm -r/-f)";
    }
    case "unlink":
    case "rmdir":
      // POSIX rmdir removes empty directories only; cmd's `rmdir /s` is a tree.
      if (args.some((argument) => argument.toLowerCase() === "/s")) return "recursive removal (rmdir /s)";
      return outside === undefined ? undefined : `removal outside the workspace (${name} ${outside})`;
    case "remove-item":
    case "ri":
    case "del":
    case "erase":
    case "rd": {
      if (args.some((argument) => POWERSHELL_RECURSE_OR_FORCE.test(argument) || /^\/[sSqQ]$/.test(argument))) {
        return `recursive or forced removal (${first})`;
      }
      return outside === undefined ? undefined : `removal outside the workspace (${first} ${outside})`;
    }
    case "find": {
      if (args.includes("-delete")) return "deletes what it finds (find -delete)";
      for (const [index, argument] of args.entries()) {
        if (["-exec", "-execdir", "-ok", "-okdir"].includes(argument)) {
          const run = args[index + 1];
          if (run !== undefined && ["rm", "shred", "unlink", "truncate"].includes(programName(run))) {
            return `deletes what it finds (find ${argument} ${run})`;
          }
        }
      }
      return undefined;
    }
    case "dd":
      return args.some((argument) => argument.toLowerCase().startsWith("of=")) ? "writes raw blocks (dd of=)" : undefined;
    case "git": {
      // Global options first: -C <path> and -c <key=value> take a value.
      let index = 0;
      while (index < args.length && args[index]!.startsWith("-")) {
        index += args[index] === "-C" || args[index] === "-c" ? 2 : 1;
      }
      const subcommand = args[index];
      const rest = args.slice(index + 1);
      if (subcommand === "reset" && rest.includes("--hard")) {
        return "discards uncommitted work (git reset --hard)";
      }
      if (subcommand === "clean" && rest.some((argument) => argument === "--force" || shortFlagsInclude(argument, /f/))) {
        return "deletes untracked files (git clean -f)";
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

/**
 * Why this command line is destructive, or undefined when nothing in it is.
 * `extraPatterns` are the profile's own additions (`tools.destructiveCommandPatterns`):
 * text matched anywhere in the line without regard to case, like the slow
 * commands of `tools.commandTimeouts`.
 */
export function destructiveCommandLine(
  commandLine: string,
  extraPatterns: readonly string[] = [],
  context: DestructiveContext = {},
): string | undefined {
  if (typeof commandLine !== "string" || commandLine.trim() === "") return undefined;
  const scratch = mktempVariables(commandLine);
  const lines = joinQuotedNewlines(withoutHeredocBodies(commandLine));
  for (const segment of lines.split(SEPARATORS)) {
    const reason = destructiveCommand(commandTokens(segment), scratch, context);
    if (reason !== undefined) return reason;
  }
  const lowered = commandLine.toLowerCase();
  const pattern = extraPatterns.find((candidate) => lowered.includes(candidate.toLowerCase()));
  return pattern === undefined ? undefined : `matches tools.destructiveCommandPatterns "${pattern}"`;
}

/** The same question for a proposed terminal call, read where the adapter reads it. */
export function destructiveCommandRequest(
  request: ToolCallRequest,
  extraPatterns: readonly string[] = [],
  context: DestructiveContext = {},
): string | undefined {
  const command = request.arguments.command;
  return typeof command === "string" ? destructiveCommandLine(command, extraPatterns, context) : undefined;
}
