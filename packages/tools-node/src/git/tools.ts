/**
 * git_status / git_diff / git_log — readonly repository observation. The
 * model gets the "recent history" context it lacks (what changed, when, why)
 * without arbitrary command execution: git is invoked through the process
 * supervisor seam (no shell), refs and paths are validated against option
 * injection, and every output is byte-bounded.
 */

import { isAbsolute, relative, resolve } from "node:path";
import type { RawExecution, ToolAdapter, Verification } from "@localharness/protocol";
import {
  guardedExecute,
  observe,
  resolveWithinWorkspace,
  throwIfCancelled,
  ToolArgumentError,
} from "../common.js";
import { nestedRepositories } from "./repositories.js";
import { runGit, type GitOutput } from "./runGit.js";

export { runGit, type GitOutput } from "./runGit.js";

const MAX_DIFF_CHARS = 96 * 1024;
const DIFF_SUMMARY_THRESHOLD_CHARS = 32 * 1024;
const MAX_DIFF_SUMMARY_FILES = 200;
const MAX_STATUS_ENTRIES = 500;
/**
 * In a folder of checkouts each repository shows at most this many entries; `changed` keeps the full count.
 * Without it, git_status on a workspace holding 24 repositories returned 107 KB, more than a
 * small model's whole context (45K tokens): the request was rejected and the work done so far was lost.
 */
const MAX_NESTED_STATUS_ENTRIES = 25;
const DEFAULT_LOG_COUNT = 10;
const HARD_LOG_COUNT = 50;
const MAX_REF_CHARS = 200;
const MAX_BLAME_LINES = 300;

export function gitFailure(operation: string, output: GitOutput): RawExecution {
  const detail = output.stderr.trim().split(/\r?\n/, 1)[0] ?? "";
  const code =
    output.exitCode === -1
      ? "GIT_NOT_FOUND"
      : /not a git repository/i.test(output.stderr)
        ? "GIT_NO_REPOSITORY"
        : "GIT_ERROR";
  const message =
    code === "GIT_NOT_FOUND"
      ? "git executable not found on PATH"
      : `${operation} failed: ${detail || `git exited with code ${output.exitCode}`}`;
  return {
    observations: [observe("system", message)],
    changedPaths: [],
    error: { code, message },
  };
}

/**
 * A ref must never be able to smuggle an option or an unexpected shape into
 * the git invocation. Conservative allowlist; "--" separates paths anyway.
 */
function validateRef(value: string): string {
  if (
    value.length === 0 ||
    value.length > MAX_REF_CHARS ||
    value.startsWith("-") ||
    !/^[A-Za-z0-9._/@^~-]+$/.test(value)
  ) {
    throw new ToolArgumentError("INVALID_ARGS", `invalid git ref: ${value}`);
  }
  return value;
}

/** Confine and normalize an optional repo-relative pathspec. */
export function validatePathspec(workspaceRoot: string, value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim() === "" || value.startsWith("-")) {
    throw new ToolArgumentError("INVALID_ARGS", 'argument "path" must be a workspace-relative path');
  }
  // Lexical confinement is enough here: git only reads repo content, and a
  // deleted file must remain addressable (real-resolution would reject it).
  resolveWithinWorkspace(workspaceRoot, value);
  return value.replaceAll("\\", "/");
}

/**
 * Shared verify: every work tree the answer came from must still be one. The
 * roots are the ones `execute` recorded; absent, the workspace itself.
 */
async function verifyRepository(
  workspaceRoot: string,
  operation: string,
  raw?: RawExecution,
): Promise<Verification> {
  const recorded = raw?.verificationHint?.repositories;
  const roots =
    Array.isArray(recorded) && recorded.every((root) => typeof root === "string") && recorded.length > 0
      ? (recorded as string[])
      : [workspaceRoot];
  for (const root of roots) {
    const probe = await runGit(root, ["rev-parse", "--is-inside-work-tree"]);
    if (probe.exitCode !== 0 || probe.stdout.trim() !== "true") {
      return { status: "failure", details: "workspace is not inside a git work tree" };
    }
  }
  return {
    status: "success",
    details:
      roots.length === 1
        ? `${operation} ran inside a live git work tree`
        : `${operation} ran inside ${roots.length} live git work trees`,
  };
}

/** A repository root as the model should name it: relative to the workspace. */
function repositoryName(workspaceRoot: string, root: string): string {
  return relative(workspaceRoot, root).replaceAll("\\", "/") || ".";
}

/** Where a git question has to be put when the workspace root is no repository. */
interface NestedScope {
  root: string;
  /** The caller's path, re-expressed relative to `root`. */
  pathspec?: string;
}

/**
 * The repository a path-scoped question belongs to, in a workspace that is a
 * folder of checkouts rather than one of them. Undefined when it holds none —
 * the caller's original failure is then the truth — and a ready failure when
 * the question cannot be attributed to exactly one.
 *
 * Only consulted after git itself said "not a git repository", so a workspace
 * that IS a repository never pays for the search.
 */
async function nestedScope(
  workspaceRoot: string,
  operation: string,
  pathspec: string | undefined,
): Promise<NestedScope | RawExecution | undefined> {
  const nested = await nestedRepositories(workspaceRoot);
  if (nested.length === 0) return undefined;
  const names = nested.map((root) => repositoryName(workspaceRoot, root)).join(", ");
  const refuse = (message: string): RawExecution => ({
    observations: [observe("system", message)],
    changedPaths: [],
    error: { code: "GIT_AMBIGUOUS_REPOSITORY", message },
  });
  if (pathspec !== undefined) {
    const absolute = resolve(workspaceRoot, pathspec);
    const owner = nested
      .filter((root) => {
        const inside = relative(root, absolute);
        return !inside.startsWith("..") && !isAbsolute(inside);
      })
      .sort((a, b) => b.length - a.length)[0];
    return owner === undefined
      ? refuse(
          `${operation}: "${pathspec}" is in none of the repositories this workspace holds (${names})`,
        )
      : { root: owner, pathspec: relative(owner, absolute).replaceAll("\\", "/") || "." };
  }
  return nested.length === 1
    ? { root: nested[0]! }
    : refuse(
        `${operation}: this workspace is not one repository, it holds ${nested.length} (${names}). ` +
          'Pass "path" inside the one you mean.',
      );
}

/**
 * Run a git command built from an optional pathspec, in the workspace or — if
 * the workspace is a folder of repositories — in the one the path belongs to.
 */
async function runScoped(
  workspaceRoot: string,
  operation: string,
  pathspec: string | undefined,
  build: (pathspec: string | undefined) => string[],
  signal?: AbortSignal,
): Promise<{ output: GitOutput; root: string; pathspec: string | undefined } | RawExecution> {
  const direct = await runGit(workspaceRoot, build(pathspec), signal);
  throwIfCancelled(signal, "the git call");
  if (direct.exitCode === 0) return { output: direct, root: workspaceRoot, pathspec };
  const failure = gitFailure(operation, direct);
  if (failure.error?.code !== "GIT_NO_REPOSITORY") return failure;
  const scope = await nestedScope(workspaceRoot, operation, pathspec);
  if (scope === undefined) return failure;
  if (!("root" in scope)) return scope;
  const output = await runGit(scope.root, build(scope.pathspec), signal);
  throwIfCancelled(signal, "the git call");
  return output.exitCode === 0
    ? { output, root: scope.root, pathspec: scope.pathspec }
    : gitFailure(operation, output);
}

interface StatusReport {
  branch: string;
  upstream?: string;
  ahead: number;
  behind: number;
  entries: Array<{ status: string; path: string; renamedFrom?: string }>;
  clean: boolean;
  truncated: boolean;
}

/** `git status --porcelain=v1 --branch` as the structure git_status returns. */
function parseStatus(stdout: string, prefix = ""): StatusReport {
  const lines = stdout.split(/\r?\n/).filter((line) => line !== "");
  const header = lines[0]?.startsWith("## ") ? lines.shift()!.slice(3) : "";
  const branchMatch = /^(\S+?)(?:\.\.\.(\S+))?(?: \[(?:ahead (\d+))?(?:, )?(?:behind (\d+))?\])?$/.exec(header);
  const entries = lines.slice(0, MAX_STATUS_ENTRIES).map((line) => {
    const status = line.slice(0, 2);
    const rest = line.slice(3);
    const rename = rest.split(" -> ");
    return rename.length === 2
      ? { status, path: `${prefix}${rename[1]!}`, renamedFrom: `${prefix}${rename[0]!}` }
      : { status, path: `${prefix}${rest}` };
  });
  return {
    branch: branchMatch?.[1] ?? header,
    ...(branchMatch?.[2] ? { upstream: branchMatch[2] } : {}),
    ahead: Number(branchMatch?.[3] ?? 0),
    behind: Number(branchMatch?.[4] ?? 0),
    entries,
    clean: lines.length === 0,
    truncated: lines.length > MAX_STATUS_ENTRIES,
  };
}

export function gitStatusTool(workspaceRoot: string): ToolAdapter {
  return {
    spec: {
      name: "git_status",
      description:
        "Show the current git branch, upstream divergence and changed files (structured, like git status --porcelain). Use it to understand the work in progress before editing.",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      readonly: true,
    },

    execute: guardedExecute(async (_args, context): Promise<RawExecution> => {
      const output = await runGit(
        workspaceRoot,
        ["status", "--porcelain=v1", "--branch"],
        context?.signal,
      );
      // A killed git exits non-zero. Asking the signal first keeps Stop from
      // being reported to the model as a broken repository.
      throwIfCancelled(context?.signal, "the git call");
      if (output.exitCode === 0) {
        return {
          observations: [observe("stdout", JSON.stringify(parseStatus(output.stdout)))],
          changedPaths: [],
          verificationHint: { operation: "git_status" },
        };
      }
      const failure = gitFailure("git_status", output);
      if (failure.error?.code !== "GIT_NO_REPOSITORY") return failure;

      // A folder of checkouts rather than one of them (for example a run on
      // c:\Workspace): the status of the workspace is the status of each
      // repository in it, with paths the other tools can use as they are.
      const nested = await nestedRepositories(workspaceRoot);
      if (nested.length === 0) return failure;
      const repositories: Array<StatusReport & { repository: string; changed: number }> = [];
      for (const root of nested) {
        const status = await runGit(root, ["status", "--porcelain=v1", "--branch"], context?.signal);
        throwIfCancelled(context?.signal, "the git call");
        if (status.exitCode !== 0) return gitFailure("git_status", status);
        const repository = repositoryName(workspaceRoot, root);
        const report = parseStatus(status.stdout, `${repository}/`);
        repositories.push({
          repository,
          ...report,
          entries: report.entries.slice(0, MAX_NESTED_STATUS_ENTRIES),
          changed: report.entries.length,
          truncated: report.truncated || report.entries.length > MAX_NESTED_STATUS_ENTRIES,
        });
      }
      return {
        observations: [
          observe(
            "system",
            `The workspace root is not a git repository; it holds ${nested.length}. ` +
              "Entry paths are relative to the workspace. Each repository lists at most " +
              `${MAX_NESTED_STATUS_ENTRIES} entries; \`changed\` counts them all. ` +
              "For one repository in detail use git_diff with a path inside it.",
          ),
          observe("stdout", JSON.stringify({ repositories })),
        ],
        changedPaths: [],
        verificationHint: { operation: "git_status", repositories: nested },
      };
    }),

    verify: (_args, raw) => verifyRepository(workspaceRoot, "git_status", raw),
  };
}

interface DiffFileStat {
  path: string;
  added: number;
  deleted: number;
  binary: boolean;
}

/** Parse the NUL-delimited numstat stream without losing rename paths. */
function parseDiffNumstat(stdout: string, prefix = ""): DiffFileStat[] | undefined {
  if (stdout === "") return [];
  const fields = stdout.split("\0");
  const entries: DiffFileStat[] = [];
  let index = 0;
  while (index < fields.length) {
    // Each ordinary record is one NUL-delimited field containing
    // `added<TAB>deleted<TAB>path`. The final NUL produces one empty field.
    const record = fields[index];
    if (record === "") {
      if (index === fields.length - 1) break;
      return undefined;
    }
    const firstTab = record.indexOf("\t");
    const secondTab = record.indexOf("\t", firstTab + 1);
    if (firstTab < 0 || secondTab < 0) return undefined;
    const counts = parseDiffNumstatCounts(
      record.slice(0, firstTab),
      record.slice(firstTab + 1, secondTab),
    );
    if (counts === undefined) return undefined;
    const path = record.slice(secondTab + 1);
    index += 1;
    let displayPath = `${prefix}${path}`;
    if (path === "") {
      // With -z a rename is `added<TAB>deleted<TAB>NUL old NUL new NUL`.
      // The empty path in the first record is the rename marker.
      const oldPath = fields[index];
      const newPath = fields[index + 1];
      if (oldPath === undefined || newPath === undefined || oldPath === "" || newPath === "") {
        return undefined;
      }
      displayPath = `${prefix}${oldPath} -> ${prefix}${newPath}`;
      index += 2;
    }
    entries.push({ path: displayPath, ...counts });
  }
  return entries;
}

function parseDiffNumstatCounts(
  added: string,
  deleted: string,
): { added: number; deleted: number; binary: boolean } | undefined {
  if (added === "-" && deleted === "-") return { added: 0, deleted: 0, binary: true };
  if (!/^\d+$/.test(added) || !/^\d+$/.test(deleted)) return undefined;
  const addedCount = Number(added);
  const deletedCount = Number(deleted);
  if (!Number.isSafeInteger(addedCount) || !Number.isSafeInteger(deletedCount)) return undefined;
  return { added: addedCount, deleted: deletedCount, binary: false };
}

function boundedDiffText(stdout: string): string {
  const truncated = stdout.length > MAX_DIFF_CHARS;
  return truncated
    ? `${stdout.slice(0, MAX_DIFF_CHARS)}\n[... diff truncated at ${MAX_DIFF_CHARS} chars]`
    : stdout;
}

function formatDiffSummary(entries: readonly DiffFileStat[], diffChars: number): string {
  const added = entries.reduce((total, entry) => total + entry.added, 0);
  const deleted = entries.reduce((total, entry) => total + entry.deleted, 0);
  const lines = [
    `${entries.length} files, +${added} -${deleted} lines, ${diffChars} chars (${(diffChars / 1024).toFixed(1)} KiB) diff`,
    ...entries.slice(0, MAX_DIFF_SUMMARY_FILES).map((entry) =>
      entry.binary ? `${entry.path}: binary` : `${entry.path}: +${entry.added} -${entry.deleted}`,
    ),
  ];
  const remaining = entries.length - MAX_DIFF_SUMMARY_FILES;
  if (remaining > 0) {
    lines.push(`... ${remaining} more ${remaining === 1 ? "file" : "files"} not listed`);
  }
  lines.push("Repeat this git_diff call with path set to one file or a directory to see the text.");
  return lines.join("\n");
}

export function gitDiffTool(workspaceRoot: string): ToolAdapter {
  return {
    spec: {
      name: "git_diff",
      description:
        "Show uncommitted changes as a unified diff. By default the unstaged working-tree diff; set staged=true for the index, or ref to diff against a commit/branch. Optionally scope to one path. Over 32 KiB, multiple files are summarized; a single file is truncated beyond 96 KiB.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Workspace-relative file or directory to scope the diff to.",
          },
          staged: {
            type: "boolean",
            description: "Diff the staged index instead of the working tree (default false).",
          },
          ref: {
            type: "string",
            description: "Commit/branch to diff against (e.g. HEAD~1, main).",
          },
        },
        additionalProperties: false,
      },
      readonly: true,
    },

    execute: guardedExecute(async (args, context): Promise<RawExecution> => {
      const gitArgs = ["diff", "--no-color", "--no-ext-diff", "--no-textconv"];
      if (args.staged === true) gitArgs.push("--staged");
      if (args.ref !== undefined) {
        if (typeof args.ref !== "string") {
          throw new ToolArgumentError("INVALID_ARGS", 'argument "ref" must be a string');
        }
        gitArgs.push(validateRef(args.ref));
      }
      const pathspec = validatePathspec(workspaceRoot, args.path);
      const diffArgs = (scoped: string | undefined, numstat = false): string[] => [
        ...gitArgs,
        ...(numstat ? ["--numstat", "-z"] : []),
        "--",
        ...(scoped === undefined ? [] : [scoped]),
      ];
      const ran = await runScoped(
        workspaceRoot,
        "git_diff",
        pathspec,
        (scoped) => diffArgs(scoped),
        context?.signal,
      );
      if (!("output" in ran)) return ran;
      const { output } = ran;
      let diff = boundedDiffText(output.stdout);
      if (output.stdout.length > DIFF_SUMMARY_THRESHOLD_CHARS) {
        const numstat = await runGit(ran.root, diffArgs(ran.pathspec, true), context?.signal);
        throwIfCancelled(context?.signal, "the git call");
        if (numstat.exitCode === 0) {
          const repository = repositoryName(workspaceRoot, ran.root);
          const entries = parseDiffNumstat(
            numstat.stdout,
            repository === "." ? "" : `${repository}/`,
          );
          if (entries !== undefined && entries.length > 1) {
            diff = formatDiffSummary(entries, output.stdout.length);
          }
        }
      }
      return {
        observations: [
          observe("stdout", diff === "" ? "(no differences)" : diff),
        ],
        changedPaths: [],
        verificationHint: { operation: "git_diff", repositories: [ran.root] },
      };
    }),

    verify: (_args, raw) => verifyRepository(workspaceRoot, "git_diff", raw),
  };
}

export function gitBlameTool(workspaceRoot: string): ToolAdapter {
  return {
    spec: {
      name: "git_blame",
      description:
        "Show who last changed each line of a file and in which commit (grouped into ranges with hash, author, ISO date and commit subject). Use it to understand WHY code looks the way it does before changing it — a strange line may be a deliberate fix.",
      parameters: {
        type: "object",
        required: ["path"],
        properties: {
          path: {
            type: "string",
            description: "Workspace-relative file path to blame.",
          },
          start_line: {
            type: "integer",
            minimum: 1,
            description: "First line of the range (1-based, default 1).",
          },
          end_line: {
            type: "integer",
            minimum: 1,
            description: `Last line of the range (default start_line+${MAX_BLAME_LINES - 1}, span cap ${MAX_BLAME_LINES} lines).`,
          },
        },
        additionalProperties: false,
      },
      readonly: true,
    },

    execute: guardedExecute(async (args, context): Promise<RawExecution> => {
      const pathspec = validatePathspec(workspaceRoot, args.path);
      if (pathspec === undefined) {
        throw new ToolArgumentError("INVALID_ARGS", 'argument "path" is required');
      }
      const start = optionalLine(args, "start_line") ?? 1;
      const requestedEnd = optionalLine(args, "end_line") ?? start + MAX_BLAME_LINES - 1;
      if (requestedEnd < start) {
        throw new ToolArgumentError("INVALID_ARGS", "end_line must be >= start_line");
      }
      const end = Math.min(requestedEnd, start + MAX_BLAME_LINES - 1);
      const ran = await runScoped(
        workspaceRoot,
        "git_blame",
        pathspec,
        (scoped) => ["blame", "--line-porcelain", "-L", `${start},${end}`, "--", scoped ?? pathspec],
        context?.signal,
      );
      if (!("output" in ran)) return ran;
      const ranges = groupBlameRanges(parseLinePorcelain(ran.output.stdout));
      const result = {
        file: pathspec,
        startLine: start,
        endLine: end,
        ranges,
        truncated: requestedEnd > end,
      };
      return {
        observations: [observe("stdout", JSON.stringify(result))],
        changedPaths: [],
        verificationHint: { operation: "git_blame", repositories: [ran.root] },
      };
    }),

    verify: (_args, raw) => verifyRepository(workspaceRoot, "git_blame", raw),
  };
}

interface BlameLine {
  line: number;
  hash: string;
  author: string;
  date: string;
  summary: string;
}

function optionalLine(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || (value as number) < 1) {
    throw new ToolArgumentError("INVALID_ARGS", `argument "${key}" must be an integer >= 1`);
  }
  return value as number;
}

/**
 * --line-porcelain repeats the full header per line: a record starts with
 * "<sha> <origLine> <finalLine>[ <n>]", carries key/value tags and ends with
 * the tab-prefixed content line (which we drop — read_file owns content).
 */
function parseLinePorcelain(stdout: string): BlameLine[] {
  const lines: BlameLine[] = [];
  let current: Partial<BlameLine> | undefined;
  for (const raw of stdout.split("\n")) {
    if (raw.startsWith("\t")) {
      if (current?.hash !== undefined && current.line !== undefined) {
        lines.push({
          line: current.line,
          hash: current.hash,
          author: current.author ?? "",
          date: current.date ?? "",
          summary: current.summary ?? "",
        });
      }
      current = undefined;
      continue;
    }
    const header = /^([0-9a-f]{40}) \d+ (\d+)(?: \d+)?$/.exec(raw);
    if (header) {
      current = { hash: header[1]!.slice(0, 12), line: Number(header[2]) };
      continue;
    }
    if (!current) continue;
    if (raw.startsWith("author ")) current.author = raw.slice(7);
    else if (raw.startsWith("author-time ")) {
      const epoch = Number(raw.slice(12));
      if (Number.isFinite(epoch)) current.date = new Date(epoch * 1000).toISOString();
    } else if (raw.startsWith("summary ")) current.summary = raw.slice(8);
  }
  return lines;
}

/** Consecutive lines from the same commit collapse into one range: far fewer tokens. */
function groupBlameRanges(lines: BlameLine[]): Array<{
  startLine: number;
  endLine: number;
  hash: string;
  author: string;
  date: string;
  summary: string;
}> {
  const ranges: ReturnType<typeof groupBlameRanges> = [];
  for (const line of lines) {
    const last = ranges[ranges.length - 1];
    if (last && last.hash === line.hash && last.endLine === line.line - 1) {
      last.endLine = line.line;
    } else {
      ranges.push({
        startLine: line.line,
        endLine: line.line,
        hash: line.hash,
        author: line.author,
        date: line.date,
        summary: line.summary,
      });
    }
  }
  return ranges;
}

export function gitLogTool(workspaceRoot: string): ToolAdapter {
  return {
    spec: {
      name: "git_log",
      description:
        "List recent commits (hash, author, ISO date, subject), newest first. Optionally scope to one path to see a file's history. Use it to understand why code recently changed before modifying it.",
      parameters: {
        type: "object",
        properties: {
          max_count: {
            type: "integer",
            minimum: 1,
            maximum: HARD_LOG_COUNT,
            description: `Number of commits (default ${DEFAULT_LOG_COUNT}, hard cap ${HARD_LOG_COUNT}).`,
          },
          path: {
            type: "string",
            description: "Workspace-relative path to filter the history by.",
          },
        },
        additionalProperties: false,
      },
      readonly: true,
    },

    execute: guardedExecute(async (args, context): Promise<RawExecution> => {
      const count = Math.min(
        typeof args.max_count === "number" && Number.isInteger(args.max_count) && args.max_count >= 1
          ? args.max_count
          : DEFAULT_LOG_COUNT,
        HARD_LOG_COUNT,
      );
      const pathspec = validatePathspec(workspaceRoot, args.path);
      // \x1f/\x1e separators cannot appear in the formatted fields.
      const gitArgs = [
        "log",
        `-n${count}`,
        "--format=%H%x1f%an%x1f%aI%x1f%s%x1e",
      ];
      gitArgs.push("--");
      const ran = await runScoped(
        workspaceRoot,
        "git_log",
        pathspec,
        (scoped) => (scoped === undefined ? gitArgs : [...gitArgs, scoped]),
        context?.signal,
      );
      if (!("output" in ran)) return ran;
      const commits = ran.output.stdout
        .split("\x1e")
        .map((record) => record.trim())
        .filter((record) => record !== "")
        .map((record) => {
          const [hash, author, date, subject] = record.split("\x1f");
          return { hash, author, date, subject };
        });
      return {
        observations: [
          observe("stdout", JSON.stringify({ commits, count: commits.length })),
        ],
        changedPaths: [],
        verificationHint: { operation: "git_log", repositories: [ran.root] },
      };
    }),

    verify: (_args, raw) => verifyRepository(workspaceRoot, "git_log", raw),
  };
}
