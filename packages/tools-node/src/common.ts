/**
 * Shared helpers for Node tool adapters: workspace-confined path resolution,
 * observation factories and filesystem probes used by verifiers.
 */

import { createHash } from "node:crypto";
import { readFile, readlink, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  CANCELLED_CODE,
  type Observation,
  type RawExecution,
  type ToolAdapter,
  type ToolError,
  type ToolExecutionContext,
} from "@localharness/protocol";

export { CANCELLED_CODE };

const SENSITIVE_ENV_NAME =
  /(?:^|[_-])(?:api[_-]?key|access[_-]?(?:key(?:[_-]?id)?|token)|auth(?:entication)?|bearer|credentials?|cookie|dsn|jwt|key|pass(?:word|wd|phrase)?|pat|private[_-]?key|pwd|secret|token)(?:$|[_-])/iu;
const SENSITIVE_CONNECTION_NAME =
  /(?:^|[_-])(?:(?:database|db|redis|mongo(?:db)?|postgres(?:ql)?|mysql|mariadb|amqp|broker)[_-](?:url|uri)|connection[_-]string)(?:$|[_-])/iu;
/**
 * The same words glued to a prefix with no separator, the way several tools
 * name their variables: `PGPASSWORD`, `TS_AUTHKEY`, `HTPASSWD`, `OPENAIKEY`.
 * Only at the end of the name, where such a word is the noun and not a part of
 * another one (`TOKENIZERS_PARALLELISM` stays).
 */
const SENSITIVE_GLUED_SUFFIX = /(?:password|passwd|passphrase|secret|token|key)$/iu;
/**
 * Unlocked password-manager sessions: `BW_SESSION` (Bitwarden) and
 * `OP_SESSION_<account>` (1Password). A name that ends in `_SESSION` is read
 * as one; the desktop's own `DESKTOP_SESSION` (a session name such as
 * "ubuntu") is not, nor are `XDG_SESSION_TYPE` and the like, which do not end
 * in it.
 */
const SENSITIVE_SESSION_NAME = /(?:^|[_-])session$|^op_session_/iu;
const NOT_SECRET_SESSION_NAMES = new Set(["DESKTOP_SESSION"]);
const SENSITIVE_EXACT_NAMES = new Set([
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_SSH_VARIANT",
  "KUBECONFIG",
  "NETRC",
  "SSH_AGENT_PID",
  "SSH_ASKPASS",
  "SSH_CONFIG",
]);

const SSH_EXECUTABLE =
  /(?:^|[\\/])(?:ssh|scp|sftp|ssh-add|ssh-keygen|ssh-agent)(?:\.exe)?$/iu;
const SSH_ENTRYPOINT =
  /(?:^|[;&|(){}\r\n]\s*|\b(?:sudo|env|command|exec)\s+)(?:["']?(?:[A-Za-z]:[\\/])?[^\s;&|(){}"']*[\\/])?(?:ssh|scp|sftp|ssh-add|ssh-keygen|ssh-agent)(?:\.exe)?(?=\s|$|["';&|(){}])/iu;
const SSH_TRANSPORT =
  /(?:ssh:\/\/|\bgit@[^\s/:]+:|(?:^|[\s;&|])GIT_SSH(?:_COMMAND)?\s*=|\brsync\b[\s\S]*(?:\s-e\s+|\s--rsh(?:=|\s+))["']?ssh(?:\.exe)?\b)/iu;
const SSH_NESTED_SHELL =
  /\b(?:bash|sh|cmd(?:\.exe)?|powershell(?:\.exe)?)\b[\s\S]*?(?:-c|-command)\s+["']?[\s\S]*?\b(?:ssh|scp|sftp|ssh-add|ssh-keygen|ssh-agent)(?:\.exe)?(?=\s|$|["';&|(){}])/iu;

/** Conservative name-only check: values are never inspected or logged. */
export function isSensitiveEnvironmentName(name: string): boolean {
  const upper = name.toUpperCase();
  // PWD is the ordinary shell working-directory hint. Names such as DB_PWD
  // remain sensitive through the segment rule above.
  if (upper === "PWD") return false;
  return (
    SENSITIVE_EXACT_NAMES.has(upper) ||
    SENSITIVE_ENV_NAME.test(name) ||
    SENSITIVE_GLUED_SUFFIX.test(name) ||
    (SENSITIVE_SESSION_NAME.test(name) && !NOT_SECRET_SESSION_NAMES.has(upper)) ||
    SENSITIVE_CONNECTION_NAME.test(name)
  );
}

/** Return a stable reason when a command attempts an SSH transport. */
export function sshBlockReason(
  command: string,
  args: readonly string[] = [],
  options: { allowSsh?: boolean } = {},
): string | undefined {
  if (options.allowSsh === true) return undefined;
  return usesSshTransport(command, args)
    ? "SSH, SCP and SFTP execution is disabled by LocalHarness policy"
    : undefined;
}

/** Detect SSH-family transports without deciding whether policy allows them. */
export function usesSshTransport(
  command: string,
  args: readonly string[] = [],
): boolean {
  const line = [command, ...args].join(" ");
  return (
    SSH_EXECUTABLE.test(command.trim()) ||
    SSH_ENTRYPOINT.test(line) ||
    SSH_TRANSPORT.test(line) ||
    SSH_NESTED_SHELL.test(line)
  );
}

/** Fail before spawning a terminal/background process. */
export function rejectSshCommand(
  command: string,
  args: readonly string[] = [],
  options: { allowSsh?: boolean } = {},
): void {
  const reason = sshBlockReason(command, args, options);
  if (reason !== undefined) throw new ToolArgumentError("SSH_BLOCKED", reason);
}

/**
 * Environment inherited by child tools.
 *
 * Tool processes run as the current user, so inheriting the complete host
 * environment would silently hand model-controlled commands API keys and
 * credentials. Keep normal runtime variables (PATH, HOME, locale, temp
 * directories) but remove names that conventionally carry secrets. Explicit
 * MCP/LSP launch configuration may add a deliberate value afterwards; those
 * overrides are trusted host configuration, not inherited ambient state.
 */
export function sanitizedChildEnv(
  base: NodeJS.ProcessEnv = process.env,
  overrides: NodeJS.ProcessEnv = {},
  options: { allowSensitiveOverrides?: boolean } = {},
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined && !isSensitiveEnvironmentName(key)) result[key] = value;
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (
      value !== undefined &&
      (options.allowSensitiveOverrides === true || !isSensitiveEnvironmentName(key))
    ) {
      result[key] = value;
    }
  }
  return result;
}

/**
 * Thrown at the first checkpoint an adapter reaches after cancellation. The
 * `where` is part of the message on purpose: "cancelled during the workspace
 * walk" and "cancelled while waiting for the language provider" tell a human
 * reading a transcript how much work was actually abandoned.
 */
export class ToolCancelledError extends Error {
  readonly code = CANCELLED_CODE;

  constructor(where: string) {
    super(`cancelled by the user during ${where}`);
    this.name = "ToolCancelledError";
  }
}

/**
 * The checkpoint itself. Long read-only work calls this often enough that Stop
 * feels immediate, and never between a mutation and its verification: an
 * adapter that has started a transaction must finish or roll it back, not
 * abandon it half-applied.
 */
export function throwIfCancelled(
  signal: AbortSignal | undefined,
  where: string,
): void {
  if (signal?.aborted) throw new ToolCancelledError(where);
}

/**
 * The same answer, returned instead of thrown. Adapters that catch their own
 * errors use this so cancellation cannot escape as an exception into the turn
 * loop, and so every adapter reports Stop with one shape.
 */
export function cancelledExecution(where: string): RawExecution {
  const error = new ToolCancelledError(where);
  return {
    observations: [observe("system", error.message)],
    changedPaths: [],
    error: { code: error.code, message: error.message },
  };
}

export class ToolArgumentError extends Error {
  /**
   * Carry a stable machine code through ordinary JavaScript exception paths.
   * Adapters may use throw for local control flow while the orchestrator still
   * receives a structured, user-visible failure instead of a generic stack.
   */
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ToolArgumentError";
  }
}

const OUTSIDE_WORKSPACE_HINT =
  " If the request names a file outside the workspace, use run_command to read it; no file-tool permission is added.";

/**
 * Resolve a workspace-relative path and reject anything that escapes the
 * workspace root (tools.workspaceOnly policy).
 */
export function resolveWithinWorkspace(
  workspaceRoot: string,
  candidate: string,
): string {
  if (typeof candidate !== "string" || candidate.trim() === "") {
    throw new ToolArgumentError("INVALID_PATH", "path must be a non-empty string");
  }
  const absolute = resolve(workspaceRoot, candidate);
  const rel = relative(resolve(workspaceRoot), absolute);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new ToolArgumentError(
      "PATH_OUTSIDE_WORKSPACE",
      `path escapes the workspace root: ${candidate}${OUTSIDE_WORKSPACE_HINT}`,
    );
  }
  return absolute;
}

/**
 * Lexical confinement plus a physical check: symlinks and NTFS junctions
 * INSIDE the workspace may still point outside it, which `resolve`/`relative`
 * cannot see. Both the workspace root and the deepest existing ancestor of
 * the target are resolved through the filesystem before comparing.
 */
export async function resolveRealWithinWorkspace(
  workspaceRoot: string,
  candidate: string,
): Promise<string> {
  const absolute = resolveWithinWorkspace(workspaceRoot, candidate);
  let realRoot: string;
  try {
    realRoot = await realpath(resolve(workspaceRoot));
  } catch (error) {
    // A workspace on a drive that was unplugged answered every call with a
    // bare "ENOENT: no such file or directory, realpath 'D:\'", five times in
    // a row in one recorded turn: nothing in it says the workspace is gone.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    throw new ToolArgumentError(
      "WORKSPACE_UNAVAILABLE",
      `the workspace root ${resolve(workspaceRoot)} cannot be reached: the folder was removed ` +
        "or its drive is disconnected. No tool can work in it until it is back.",
    );
  }
  const real = await realDeepestExisting(absolute);
  const rel = relative(realRoot, real);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new ToolArgumentError(
      "PATH_OUTSIDE_WORKSPACE",
      `path resolves outside the workspace root: ${candidate}${OUTSIDE_WORKSPACE_HINT}`,
    );
  }
  return absolute;
}

/**
 * A path segment that names a repository's own directory: `.git` in any case,
 * with the trailing dots, spaces or stream suffix Windows strips (`.git.`,
 * `.git::$INDEX_ALLOCATION`), and the NTFS short name `GIT~1`.
 */
const REPOSITORY_INTERNALS_SEGMENT = /^(?:\.git[. ]*(?::.*)?|git~\d+)$/iu;

/** True when a workspace-relative path lies inside (or is) a `.git` entry. */
export function isRepositoryInternalsPath(path: string): boolean {
  return path.split(/[\\/]/u).some((segment) => REPOSITORY_INTERNALS_SEGMENT.test(segment));
}

/**
 * Refuse a write into repository internals. `.git` is configuration git
 * executes: `core.fsmonitor`, an external diff, a filter or a hook written
 * there runs on the next `git status`, the read-only git tools included, so a
 * file tool that wrote it would hand the model the terminal a `deny` withheld.
 */
export function rejectRepositoryInternals(path: string): void {
  if (isRepositoryInternalsPath(path)) {
    throw new ToolArgumentError(
      "INVALID_PATH",
      `${path} is inside a .git directory: the file tools do not write repository internals`,
    );
  }
}

/**
 * `resolveRealWithinWorkspace` for a path about to be written: the same
 * confinement, and neither the path as named nor the file it physically leads
 * to (through a link) may be inside a `.git` directory.
 */
export async function resolveWritableWithinWorkspace(
  workspaceRoot: string,
  candidate: string,
): Promise<string> {
  const absolute = await resolveRealWithinWorkspace(workspaceRoot, candidate);
  rejectRepositoryInternals(relative(resolve(workspaceRoot), absolute));
  const realRoot = await realpath(resolve(workspaceRoot));
  const physical = relative(realRoot, await realDeepestExisting(absolute));
  if (isRepositoryInternalsPath(physical)) {
    throw new ToolArgumentError(
      "INVALID_PATH",
      `${candidate} leads to ${physical.replaceAll("\\", "/")}, inside a .git directory: ` +
        "the file tools do not write repository internals",
    );
  }
  return absolute;
}

/** How many dangling links one path may lead through before it is refused. */
const MAX_DANGLING_LINKS = 40;

/**
 * Realpath of the deepest existing ancestor, with the missing tail joined
 * back lexically. Not-yet-created targets stay checkable this way.
 *
 * A dangling symbolic link is not a missing path: `realpath` fails on it, but
 * a write to it follows the link and creates its target. So the link is
 * followed here too, and its target — not the link's own name — is what the
 * workspace check sees. A dangling link to a missing file inside the workspace
 * stays usable; one that leads outside is refused like any other escape.
 */
async function realDeepestExisting(absolute: string, links = 0): Promise<string> {
  let current = absolute;
  let tail = "";
  for (;;) {
    try {
      const real = await realpath(current);
      return tail === "" ? real : join(real, tail);
    } catch {
      const target = await readlink(current).catch(() => undefined);
      if (target !== undefined) {
        if (links >= MAX_DANGLING_LINKS) {
          throw new ToolArgumentError(
            "PATH_OUTSIDE_WORKSPACE",
            `symbolic links do not resolve (a loop, or more than ${MAX_DANGLING_LINKS}): ${absolute}`,
          );
        }
        const followed = resolve(dirname(current), target);
        return realDeepestExisting(tail === "" ? followed : join(followed, tail), links + 1);
      }
      const parent = dirname(current);
      if (parent === current) return absolute;
      tail = tail === "" ? relative(parent, current) : join(relative(parent, current), tail);
      current = parent;
    }
  }
}

/**
 * Stamp a raw fact at the boundary where it is observed. Sources distinguish
 * command output from host commentary; neither source is itself proof that a
 * requested postcondition holds.
 */
export function observe(
  source: Observation["source"],
  message: string,
): Observation {
  return { timestamp: new Date().toISOString(), message, source };
}

/**
 * Normalize domain and Node failures without discarding their useful codes.
 * Unknown thrown values are still made printable, because every failed tool
 * call must become a complete transcript event rather than escape the loop.
 */
export function toToolError(error: unknown): ToolError {
  if (error instanceof ToolCancelledError || error instanceof ToolArgumentError) {
    return { code: error.code, message: error.message };
  }
  const nodeError = error as NodeJS.ErrnoException;
  return {
    code: nodeError?.code ?? "UNKNOWN",
    message: nodeError?.message ?? String(error),
  };
}

/**
 * Wrap an execute body so a thrown error becomes a complete RawExecution
 * rather than escaping the tool loop.
 *
 * Every adapter needs this and every adapter needs it identically: a failed
 * call must still produce observations the model can read, an empty
 * changedPaths (execution that threw claims no workspace effect) and a
 * structured error. Writing it once means a new tool cannot accidentally ship
 * a subtly different failure shape — or, worse, let an exception escape and
 * take down the turn instead of failing one call.
 */
export function guardedExecute(
  body: (
    args: Record<string, unknown>,
    context?: ToolExecutionContext,
  ) => Promise<RawExecution>,
): ToolAdapter["execute"] {
  return async (args, context) => {
    try {
      return await body(args, context);
    } catch (error) {
      return {
        observations: [observe("system", String(error))],
        changedPaths: [],
        error: toToolError(error),
      };
    }
  };
}

/** Probe what actually exists at a path; verifiers must rely on this, not on claims. */
export async function statKind(
  absolutePath: string,
): Promise<"file" | "directory" | "other" | "missing"> {
  try {
    const info = await stat(absolutePath);
    if (info.isFile()) return "file";
    if (info.isDirectory()) return "directory";
    return "other";
  } catch {
    return "missing";
  }
}

/** Return a deterministic digest used to compare intended and real content. */
export function sha256(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

/**
 * Read a UTF-8 file while refusing to load anything beyond a hard byte cap
 * into memory. The size is checked via stat before the read: a tool must
 * never buffer a multi-gigabyte file just because the model named it. The
 * cap is a memory guard, not a security boundary, so the stat/read gap is
 * acceptable.
 */
export async function readUtf8FileBounded(
  absolutePath: string,
  maxBytes: number,
): Promise<string> {
  const info = await stat(absolutePath);
  if (info.size > maxBytes) {
    throw new ToolArgumentError(
      "FILE_TOO_LARGE",
      `file is ${info.size} bytes; this tool reads at most ${maxBytes} bytes`,
    );
  }
  return readFile(absolutePath, "utf8");
}

/**
 * Scanner read: the text of a small UTF-8 file, or undefined for anything a
 * scan skips — unreadable, larger than `maxBytes`, or binary (a NUL byte in
 * the first 8 KiB). The size is taken from `stat` BEFORE the read. Checking
 * the buffer afterwards, as the scanners used to, meant a search that walked
 * past an 87 MB executable read it whole only to discard it, and the discarded
 * bytes counted against no budget. Same memory-guard contract as
 * readUtf8FileBounded, so the stat/read gap is acceptable here too.
 */
export async function readScannableText(
  absolutePath: string,
  maxBytes: number,
): Promise<string | undefined> {
  try {
    if ((await stat(absolutePath)).size > maxBytes) return undefined;
    const buffer = await readFile(absolutePath);
    // A file that grew between the stat and the read is still refused.
    if (buffer.byteLength > maxBytes) return undefined;
    if (buffer.subarray(0, 8_192).includes(0)) return undefined;
    return buffer.toString("utf8");
  } catch {
    return undefined;
  }
}

/**
 * Read a required string argument at the adapter boundary. Centralizing this
 * check keeps malformed model JSON from being silently coerced into paths,
 * commands or file contents with surprising semantics.
 */
export function requireString(
  args: Record<string, unknown>,
  key: string,
): string {
  const value = args[key];
  if (typeof value !== "string") {
    throw new ToolArgumentError(
      "INVALID_ARGS",
      `argument "${key}" must be a string`,
    );
  }
  return value;
}
