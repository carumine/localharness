/**
 * The ways a PowerShell command line writes, moves or deletes workspace files
 * behind the file tools, and the sentence that turns each one back.
 *
 * This is an application-level guard for the commands local models were seen
 * to use, not an OS-level security boundary: an arbitrary child process can
 * still mutate the workspace, and what it changed stays observable through the
 * command footprint.
 *
 * It began as a list of four cmdlets. Then a model whose patch had
 * been refused went around it with `echo "..." > file` — under Windows
 * PowerShell 5.1 a redirection writes UTF-16LE, so the source file it produced
 * was full of NUL bytes — and then removed the evidence with `Remove-Item`.
 * Neither was on the list. What is refused now is every direct route of that
 * kind: redirection to a file, the cmdlets and .NET calls that write one, and
 * deleting, moving or copying onto a path the workspace treats as source.
 *
 * Source is the operative word. A build has to be able to clear its own
 * output, so a path under a dependency or build directory, one git ignores, or
 * one outside the workspace is none of this guard's business.
 */

import { homedir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import { EXCLUDED_DIRECTORIES } from "../filesystem/workspaceWalk.js";

/**
 * Hide quoted content so shell-token checks do not reject data literals. Each
 * hidden character becomes one space, so an index into the result is the same
 * index into the source.
 */
export function unquotedCommand(source: string): string {
  let quote: "'" | '"' | undefined;
  let result = "";
  for (let index = 0; index < source.length; index++) {
    const char = source[index]!;
    if (quote) {
      if (char === "`" && quote === '"') {
        result += "  ";
        index += 1;
        continue;
      }
      if (char === quote) {
        if (quote === "'" && source[index + 1] === "'") {
          result += "  ";
          index += 1;
          continue;
        }
        quote = undefined;
      }
      result += " ";
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      result += " ";
      continue;
    }
    result += char;
  }
  return result;
}

export interface WriteGuardContext {
  workspaceRoot: string;
  /** Directory the command runs in; relative operands resolve against it. */
  cwd: string;
  /** Whether git ignores an absolute path. Absent, nothing counts as ignored. */
  isIgnored?: (absolutePath: string) => Promise<boolean>;
}

/**
 * The code of a command turned away before it ran: for what it would write,
 * or for being written in another shell's syntax. Its arguments parsed, so it
 * is not INVALID_ARGS, which the loop answers as a malformed call.
 */
export const COMMAND_REFUSED_CODE = "COMMAND_REFUSED";

const USE_FILE_TOOLS =
  "Create or change files with write_file or edit_file; if neither can be made to work, report BLOCKED.";

/**
 * The reason a command may not run, as the whole message for the model, or
 * undefined when nothing in it writes workspace files directly.
 */
export async function powershellWorkspaceWrite(
  command: string,
  context: WriteGuardContext,
): Promise<string | undefined> {
  const visible = unquotedCommand(command);

  const writer = await contentWriter(visible, command, context);
  if (writer !== undefined) {
    return `${writer} cannot create or rewrite workspace files through run_command. ${USE_FILE_TOOLS}`;
  }

  const redirection = await fileRedirection(visible, command, context);
  if (redirection !== undefined) {
    return (
      `'${redirection}' cannot redirect output into a workspace file through run_command: ` +
      "Windows PowerShell writes it as UTF-16, which fills a source file with NUL bytes. " +
      "The command's output is already returned to you, so drop the redirection (to " +
      'discard a stream use "> $null" or "2>$null"; a log under a path git ignores or ' +
      `outside the workspace is allowed). ${USE_FILE_TOOLS}`
    );
  }

  for (const statement of fileStatements(visible, command)) {
    const refusal = await protectedOperand(statement, context);
    if (refusal === undefined) continue;
    return (
      `${statement.name} cannot delete, move or copy over workspace files through ` +
      `run_command: ${refusal}. Delete a file with delete_file; to move or rename one, ` +
      "write it at the new path with write_file and then delete the old one. " +
      "Build output, caches and other paths git ignores, and paths outside the workspace, " +
      "are not covered by this rule."
    );
  }
  return undefined;
}

/** Cmdlets and .NET calls whose whole purpose is to put content in a file. */
async function contentWriter(
  visible: string,
  source: string,
  context: WriteGuardContext,
): Promise<string | undefined> {
  // The same line as for a redirection: what may not be written is source. A
  // formatter's output sent to the temp folder for a diff — the one recorded
  // use of Out-File that was turned away — touches nothing the workspace keeps.
  for (const writer of visible.matchAll(
    /\b(Set-Content|Add-Content|Clear-Content|Out-File)\b([^\r\n;|]*)/giu,
  )) {
    const hidden = writer[2] ?? "";
    const end = writer.index + writer[0].length;
    const path = writtenPath(source.slice(end - hidden.length, end));
    if (path === undefined || (await isProtected(path, context))) return writer[1]!;
  }
  if (/\bNew-Item\b[^\r\n;|]*(?:^|\s)-ItemType\s+File\b/iu.test(visible)) {
    return "New-Item -ItemType File";
  }
  // Tee-Object writes a file unless it was asked for a variable instead
  // ("-va…": "-v" alone would also be the start of -Verbose).
  for (const tee of visible.matchAll(
    /(?:^|[;|\r\n{(&])\s*(?:Tee-Object|tee)\b([^\r\n;|]*)/giu,
  )) {
    const hidden = tee[1] ?? "";
    if (/(?:^|\s)-va\w*/iu.test(hidden)) continue;
    // A build log is not source: the copy may go where a deletion may.
    const end = tee.index + tee[0].length;
    const path = writtenPath(source.slice(end - hidden.length, end));
    if (path === undefined || (await isProtected(path, context))) return "Tee-Object";
  }
  const dotnet = visible.match(
    /\[(?:System\.)?IO\.File\]\s*::\s*((?:Write|Append|Create)\w*|Delete|Copy|Move|Replace)\b/iu,
  );
  return dotnet ? `[IO.File]::${dotnet[1]}` : undefined;
}

/** Targets that discard a stream rather than create a file. */
const DISCARD_TARGET = /^(?:\$null\b|nul\b|\/dev\/null\b)/iu;

/**
 * The first ">" or ">>" that sends a stream to a file. "2>&1" merges streams,
 * "> $null" discards one, and the ">" of a "#>" closes a block comment.
 */
async function fileRedirection(
  visible: string,
  source: string,
  context: WriteGuardContext,
): Promise<string | undefined> {
  for (let index = 0; index < visible.length; index += 1) {
    if (visible[index] !== ">") continue;
    const previous = visible[index - 1];
    if (previous === ">" || previous === "#") continue;
    const append = visible[index + 1] === ">";
    const after = index + (append ? 2 : 1);
    if (/^&\d/u.test(visible.slice(after))) continue;
    const rest = source.slice(after).trimStart();
    if (DISCARD_TARGET.test(rest)) continue;
    // What is being kept out of the shell is source. A log sent to the temp
    // folder, to build output or to a path git ignores corrupts nothing.
    const target = argumentsOf(rest.split(/[;|\r\n]/u, 1)[0] ?? "")[0];
    if (target !== undefined && !(await isProtected(target, context))) continue;
    return append ? ">>" : ">";
  }
  return undefined;
}

/**
 * The file a content cmdlet writes — Out-File, Set-Content, Add-Content,
 * Clear-Content, Tee-Object: its -FilePath, -LiteralPath or -Path, or else its
 * first operand. Undefined when the path cannot be read off the command line.
 */
function writtenPath(text: string): string | undefined {
  const tokens = argumentsOf(text);
  for (let index = 0; index < tokens.length; index += 1) {
    const parameter = tokens[index]!.match(/^-([A-Za-z]\w*)(?::(.*))?$/u);
    if (!parameter) return tokens[index];
    const name = parameter[1]!.toLowerCase();
    if (name.length >= 2 && names(name, ["filepath", "literalpath", "path"])) {
      return parameter[2] ?? tokens[index + 1];
    }
    // The other parameters that take a value; the rest are switches.
    if (
      name.length >= 2 &&
      names(name, ["inputobject", "encoding", "value", "width", "stream", "filter", "include", "exclude"]) &&
      parameter[2] === undefined
    ) {
      index += 1;
    }
  }
  return undefined;
}

type FileVerb = "remove" | "copy" | "move";

/** The cmdlets and the aliases a model trained on bash reaches for first. */
const FILE_CMDLETS = new Map<string, { name: string; verb: FileVerb }>(
  (
    [
      ["Remove-Item", "remove", ["ri", "rm", "rmdir", "rd", "del", "erase"]],
      ["Copy-Item", "copy", ["cpi", "cp", "copy"]],
      ["Move-Item", "move", ["mi", "mv", "move"]],
      ["Rename-Item", "move", ["rni", "ren"]],
    ] as const
  ).flatMap(([name, verb, aliases]) =>
    [name, ...aliases].map((spelling) => [spelling.toLowerCase(), { name, verb }] as const),
  ),
);

interface FileStatement {
  name: string;
  verb: FileVerb;
  /** True when the paths arrive from the pipeline and cannot be read here. */
  piped: boolean;
  /** Argument text after the cmdlet, in the original spelling. */
  arguments: string;
}

/** Every statement of the command line that starts with one of those cmdlets. */
function fileStatements(visible: string, source: string): FileStatement[] {
  const statements: FileStatement[] = [];
  // Not followed by "=": `@{ move = 1 }` names a key, it does not move a file.
  const opener = /(^|[;|\r\n{(&])\s*([A-Za-z][\w-]*)(?![\w-])(?!\s*=)/gu;
  for (const match of visible.matchAll(opener)) {
    const cmdlet = FILE_CMDLETS.get(match[2]!.toLowerCase());
    if (!cmdlet) continue;
    const start = match.index + match[0].length;
    const rest = visible.slice(start);
    const end = rest.search(/[;|\r\n}]/u);
    statements.push({
      ...cmdlet,
      piped: match[1] === "|",
      arguments: source.slice(start, end < 0 ? source.length : start + end),
    });
  }
  return statements;
}

/** Parameters that take a value which is not a path to protect. */
const VALUE_PARAMETERS = [
  "filter",
  "include",
  "exclude",
  "erroraction",
  "ea",
  "warningaction",
  "wa",
  "informationaction",
  "errorvariable",
  "ev",
  "warningvariable",
  "wv",
  "outvariable",
  "ov",
  "outbuffer",
  "ob",
  "pipelinevariable",
  "pv",
  "credential",
  "stream",
  "newname",
];
const PATH_PARAMETERS = ["path", "literalpath", "lp", "pspath"];

/** PowerShell accepts any unambiguous prefix of a parameter name. */
function names(prefix: string, candidates: readonly string[]): boolean {
  return candidates.some((candidate) => candidate.startsWith(prefix));
}

/** Split on whitespace outside quotes, keeping a comma-separated list whole. */
function argumentsOf(text: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: string | undefined;
  for (const char of text) {
    if (quote) {
      if (char === quote) quote = undefined;
      else current += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (/\s/u.test(char)) {
      if (current !== "") tokens.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  if (current !== "") tokens.push(current);
  // "a, b" and "a ,b" are one argument: an array of paths.
  const joined: string[] = [];
  for (const token of tokens) {
    const previous = joined.at(-1);
    if (previous !== undefined && (previous.endsWith(",") || token.startsWith(","))) {
      joined[joined.length - 1] = previous + token;
    } else {
      joined.push(token);
    }
  }
  return joined;
}

/**
 * The first operand of a statement this guard has to refuse, described for
 * the model, or undefined when every path it names is fair game.
 */
async function protectedOperand(
  statement: FileStatement,
  context: WriteGuardContext,
): Promise<string | undefined> {
  if (statement.piped) return "its paths come from the pipeline, so they cannot be checked";

  const sources: string[] = [];
  let destination: string | undefined;
  const positional: string[] = [];
  const tokens = argumentsOf(statement.arguments);
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    const parameter = token.match(/^-([A-Za-z]\w*)(?::(.*))?$/u);
    if (!parameter) {
      positional.push(token);
      continue;
    }
    const name = parameter[1]!.toLowerCase();
    const inline = parameter[2];
    const takeValue = (): string | undefined => inline ?? tokens[++index];
    if (names(name, PATH_PARAMETERS)) {
      const value = takeValue();
      if (value !== undefined) sources.push(value);
    } else if (name.startsWith("des") && names(name, ["destination"])) {
      // "-d" and "-de" are also the start of -Debug.
      destination = takeValue();
    } else if (
      VALUE_PARAMETERS.includes(name) ||
      (name.length >= 2 && names(name, ["erroraction", "filter", "include", "exclude"]))
    ) {
      takeValue();
    }
    // Anything else is a switch (-Recurse, -Force, -Confirm:$false).
  }
  if (sources.length === 0 && positional.length > 0) sources.push(positional.shift()!);
  if (statement.verb !== "remove" && destination === undefined) destination = positional.shift();

  // Copying reads its source; only where the copy lands is a write. Renaming
  // names its target relative to the source, which is already checked.
  const operands =
    statement.verb === "copy"
      ? [destination]
      : statement.verb === "move" && statement.name === "Move-Item"
        ? [...sources, destination]
        : sources;
  if (operands.length === 0 || operands.some((operand) => operand === undefined)) {
    return "it does not name its paths literally, so they cannot be checked";
  }
  for (const operand of operands as string[]) {
    for (const path of operand.split(",").filter((part) => part !== "")) {
      if (await isProtected(path, context)) return `"${path}" is a workspace path`;
    }
  }
  return undefined;
}

/** PowerShell drives that are not the filesystem. */
const OTHER_PROVIDER = /^(?:env|variable|function|alias|hklm|hkcu|cert|wsman):/iu;
const TEMP_VARIABLE = /^\$env:(?:temp|tmp)(?=$|[\\/])/iu;

/** Whether a path operand names something the workspace treats as source. */
async function isProtected(operand: string, context: WriteGuardContext): Promise<boolean> {
  if (OTHER_PROVIDER.test(operand) || TEMP_VARIABLE.test(operand)) return false;
  // A variable or a subexpression: what it expands to is unknowable here.
  if (/[$`(){}@]/u.test(operand)) return true;
  // A Windows path cannot be inside a POSIX workspace; on Windows `resolve`
  // understands it natively.
  if (process.platform !== "win32" && /^(?:[A-Za-z]:[\\/]|\\\\)/u.test(operand)) return false;

  // A wildcard can only match below its literal directory prefix. "~" is the
  // home directory to PowerShell, which may or may not hold the workspace.
  const segments = operand
    .replaceAll("\\", "/")
    .replace(/^~(?=$|\/)/u, homedir().replaceAll("\\", "/"))
    .split("/");
  const wildcard = segments.findIndex((segment) => /[*?[]/u.test(segment));
  const literal = (wildcard < 0 ? segments : segments.slice(0, wildcard)).join("/");
  const absolute = resolve(context.cwd, literal === "" && operand.startsWith("/") ? "/" : literal);
  const inside = relative(resolve(context.workspaceRoot), absolute);
  if (inside.startsWith("..") || isAbsolute(inside)) return false;
  if (inside.split(/[\\/]/u).some((segment) => EXCLUDED_DIRECTORIES.has(segment))) return false;
  // "dist/*" was settled by its prefix above; "*.ts" at the root was not, and
  // git cannot be asked about a pattern.
  if (wildcard >= 0) return true;
  return !(await context.isIgnored?.(absolute));
}
