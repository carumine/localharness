/**
 * Which terminal command lines cannot change anything.
 *
 * `run_command` is declared `readonly: false` for a good reason: an arbitrary
 * shell command is opaque, and the host cannot undo it. But the declaration is
 * per *tool*, while the effect is per *command line* — so `git status` and
 * `rm -rf .` arrived at the approval prompt as the same question, and a user
 * who answers a dozen prompts for `git log` stops reading the one that matters.
 * Prompt fatigue is not a UX complaint: it is how consent stops being informed.
 *
 * This module answers the narrower question the prompt should have asked. It
 * recognizes a small set of command lines that provably read and never write,
 * and admits only those. Everything else keeps asking, and the tool stays
 * `readonly: false` everywhere else — this is an admission fast-path, not a
 * reclassification.
 *
 * Three rules keep it honest, in order of importance:
 *
 *   1. **The shell is never given a chance to do something else.** A single
 *      metacharacter — `;` `&` `|` `>` `` ` `` `$` `(` `{` — disqualifies the
 *      whole line, because `git status; rm -rf .` starts with `git status` and
 *      `git log > file` writes. No quote is parsed and no substitution is
 *      resolved: a line the classifier cannot read *literally* is not read-only.
 *   2. **Argument zero is matched exactly**, never a path and never an
 *      environment prefix. `FOO=x git status` and `./git` are not `git`.
 *   3. **A tool that can execute code is not on the list**, whatever its
 *      arguments look like. `npm`, `node`, `python`, `cargo` appear only for
 *      `--version` and `--help`: `npm version` writes package.json and tags the
 *      repository, and `npm test` runs whatever the project decided.
 *
 * When in doubt the answer is `false`. A false negative costs one prompt; a
 * false positive silently runs an unapproved command, which is the failure this
 * project exists to prevent.
 */

import type { ToolCallRequest } from "@localharness/protocol";

/**
 * Any of these makes the line unreadable without emulating a shell: command
 * chaining, redirection, substitution, subshells, PowerShell script blocks.
 * Globs (`*`, `?`, `[`) are deliberately absent — they expand to filenames and
 * cannot introduce a new command.
 */
const SHELL_METACHARACTER = /[;&|<>`$(){}\n\r]/;

/** Argument zero as typed: a bare program name, no path and no assignment. */
const BARE_COMMAND_NAME = /^[A-Za-z][A-Za-z0-9_.+-]*$/;

/** Asking a tool to identify itself runs none of the project's own code. */
const VERSION_FLAGS: ReadonlySet<string> = new Set([
  "-v",
  "-V",
  "--version",
  "-version",
  "--help",
  "-h",
  "--usage",
]);

interface CommandRule {
  /**
   * Read-only sub-commands, when the program has any. `git status` is safe and
   * `git push` is not, so the pair is what gets allowed — never the program.
   */
  subcommands?: ReadonlySet<string>;
  /**
   * Arguments that turn an otherwise read-only invocation into a write or an
   * execution. Matched against every argument, so an unknown flag added to a
   * future version of the tool cannot slip through by position.
   */
  forbidden?: (argument: string) => boolean;
  /** Read-only only with no arguments at all (beyond a version flag). */
  bare?: boolean;
  /** Read-only only when every argument is a version/help flag. */
  versionOnly?: boolean;
}

/**
 * `git` writes through many sub-commands, so the allowlist names the ones that
 * only report. `branch`, `tag`, `remote`, `config` and `stash` are absent on
 * purpose: each has a reporting form and a mutating form that differ by one
 * argument, and telling them apart reliably is more machinery than the prompt
 * it would save.
 */
const GIT_READONLY_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "status",
  "log",
  "diff",
  "show",
  "blame",
  "shortlog",
  "describe",
  "rev-parse",
  "rev-list",
  "ls-files",
  "ls-tree",
  "cat-file",
  "diff-tree",
  "diff-index",
  "whatchanged",
  "count-objects",
  "grep",
]);

/**
 * Escapes out of a read-only git sub-command: `--output` writes a file, and the
 * rest hand git a program to run (an external diff, a pager, a transport).
 * `-c` and `--exec-path` are not listed because they must precede the
 * sub-command, and a sub-command that is not argument one is already rejected.
 */
const GIT_EXEC_OPTIONS = [
  "--output",
  "--ext-diff",
  "--exec-path",
  "--upload-pack",
  "--receive-pack",
  "--open-files-in-pager",
];

/**
 * Git accepts any unambiguous prefix of a long option (`--open-files-in-p=rm`)
 * and clusters short ones (`-nOrm`), so the spellings are refused by rule: a
 * long option that is a prefix of a dangerous one, and any single-dash
 * argument carrying `o` or `O` (`-o`, `-O<pager>`, `-nO<pager>`).
 */
function gitForbidden(argument: string): boolean {
  if (argument.startsWith("--")) {
    const name = argument.split("=", 1)[0]!;
    return name.length > 2 && GIT_EXEC_OPTIONS.some((option) => option.startsWith(name));
  }
  return /^-[^-]*[oO]/.test(argument);
}

/**
 * An argument that names something outside the working directory: a home or
 * absolute path, a drive, or a `..` segment, bare, after `--option=` or glued
 * to a short option (`-f/etc/passwd`, `-f~/x`, `-f../x`). The file tools are
 * confined to the workspace; a line that reads elsewhere
 * (`cat ~/.ssh/id_ed25519`) is not vouched for and keeps asking.
 */
const OUTSIDE_WORKSPACE =
  /(^|=|^-[A-Za-z]+)(~|[\\/]|[A-Za-z]:)|(^|[\\/=]|^-[A-Za-z]+)\.\.([\\/]|$)/;

const COMMANDS: ReadonlyMap<string, CommandRule> = new Map<string, CommandRule>([
  ["git", { subcommands: GIT_READONLY_SUBCOMMANDS, forbidden: gitForbidden }],
  // Listing and reading. None of these has a flag that writes; `tee` and
  // `find` do, and are absent for that reason (`find -delete`, `find -exec`).
  ["ls", {}],
  ["dir", {}],
  ["cat", {}],
  ["type", {}],
  ["head", {}],
  ["tail", {}],
  ["wc", {}],
  ["nl", {}],
  ["stat", {}],
  ["file", {}],
  ["du", {}],
  ["df", {}],
  ["basename", {}],
  ["dirname", {}],
  ["realpath", {}],
  ["echo", {}],
  // Ambient facts. `date` takes arguments only to SET the clock, so it is
  // allowed bare and nothing else.
  ["pwd", { bare: true }],
  ["whoami", { bare: true }],
  ["hostname", { bare: true }],
  ["date", { bare: true }],
  ["uname", {}],
  // Build tools: they exist here to answer "which version", never to run a
  // project's own scripts, tests or build.
  ["node", { versionOnly: true }],
  ["npm", { versionOnly: true }],
  ["npx", { versionOnly: true }],
  ["pnpm", { versionOnly: true }],
  ["yarn", { versionOnly: true }],
  ["python", { versionOnly: true }],
  ["python3", { versionOnly: true }],
  ["java", { versionOnly: true }],
  ["javac", { versionOnly: true }],
  ["dotnet", { versionOnly: true }],
  ["go", { versionOnly: true }],
  ["cargo", { versionOnly: true }],
  ["rustc", { versionOnly: true }],
  ["tsc", { versionOnly: true }],
  ["mvn", { versionOnly: true }],
  ["gradle", { versionOnly: true }],
]);

/**
 * True when this exact command line only reads. Deliberately literal: the text
 * is split on whitespace and judged as written, so anything the shell would
 * still have to interpret is refused rather than guessed at.
 */
export function isReadOnlyCommandLine(commandLine: string): boolean {
  if (typeof commandLine !== "string") return false;
  const text = commandLine.trim();
  if (text === "" || text.length > 500) return false;
  if (SHELL_METACHARACTER.test(text)) return false;
  // A quote means the line carries a value the shell would unwrap; the
  // classifier does not unwrap it, so it does not get to vouch for it.
  if (text.includes('"') || text.includes("'")) return false;

  const [name, ...args] = text.split(/\s+/);
  if (name === undefined || !BARE_COMMAND_NAME.test(name)) return false;
  const rule = COMMANDS.get(name);
  if (rule === undefined) return false;

  // `git --version` and friends: identifying a tool runs none of its work.
  if (args.length > 0 && args.every((argument) => VERSION_FLAGS.has(argument))) {
    return true;
  }
  if (rule.versionOnly) return false;
  if (rule.bare) return args.length === 0;

  if (rule.subcommands) {
    const subcommand = args[0];
    if (subcommand === undefined || !rule.subcommands.has(subcommand)) return false;
  }
  if (args.some((argument) => OUTSIDE_WORKSPACE.test(argument))) return false;
  if (rule.forbidden && args.some((argument) => rule.forbidden!(argument))) {
    return false;
  }
  return true;
}

/**
 * True when a proposed terminal call carries a read-only command line. The
 * argument is read exactly where the adapter reads it; a call shaped any other
 * way is not recognized and keeps asking.
 */
export function isReadOnlyCommandRequest(request: ToolCallRequest): boolean {
  const command = request.arguments.command;
  return typeof command === "string" && isReadOnlyCommandLine(command);
}
