/**
 * write_file and edit_file: the two shapes of edit that need no patch grammar.
 *
 * apply_patch used to be the only way to change file content, on the
 * reasoning that one verified route is easier to keep honest than three. The
 * route was honest; the grammar was the cost. In one analysed
 * run, four of eight failed mutations and all three blocked commands
 * were attempts to CREATE a file — the one operation where a patch envelope
 * adds markers to get wrong and nothing to check — and a model that could not
 * get a 65-line hunk to match deleted the file and added it back whole.
 *
 * So the two things a patch is poorly suited to get their own tools, and the
 * model chooses: `write_file` says "this path holds exactly this text",
 * `edit_file` says "this text becomes that text". Neither is a second route:
 * each builds a plan and hands it to the one
 * transaction (see transaction.ts) — preflight, journalled commit, rollback,
 * detectors, hash verification.
 *
 * They are now the only way to change content: apply_patch and
 * its grammar are gone, and delete_file below covers the one operation these
 * two could not express.
 */

import { relative, resolve } from "node:path";
import type { RawExecution, ToolAdapter, Verification } from "@localharness/protocol";
import { TreeSitterAnalyzer } from "@localharness/syntax-tree";
import {
  guardedExecute,
  observe,
  requireString,
  resolveWritableWithinWorkspace,
  throwIfCancelled,
  ToolArgumentError,
} from "../common.js";
import { applyUpdateChunks, fileLines, nearestRegion } from "./patch/hunks.js";
import {
  fileConventions,
  MAX_EDIT_BYTES,
  normalizeLineBreaks,
  readState,
  withConventions,
  type FileState,
  type PatchPlan,
} from "./patch/plan.js";
import { commitPlan, verifyPlan } from "./transaction.js";

export interface FileEditToolOptions {
  analyzer?: TreeSitterAnalyzer;
  validateSyntax?: boolean;
}

const MAX_TEXT_BYTES = MAX_EDIT_BYTES;

interface Target {
  /** Workspace-relative, forward slashes: how every changed path is named. */
  path: string;
  absolute: string;
  state: FileState;
}

/** Resolve the file a call names and read what is there now. */
async function target(workspaceRoot: string, args: Record<string, unknown>): Promise<Target> {
  // Writable, not just within: no file tool writes inside a `.git` directory.
  const absolute = await resolveWritableWithinWorkspace(workspaceRoot, requireString(args, "path"));
  const path = relative(resolve(workspaceRoot), absolute).replaceAll("\\", "/");
  if (path === "") {
    throw new ToolArgumentError("INVALID_PATH", "path must name a file, not the workspace root");
  }
  return { path, absolute, state: await readState(absolute) };
}

function requireText(args: Record<string, unknown>, key: string): string {
  const text = requireString(args, key);
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > MAX_TEXT_BYTES) {
    throw new ToolArgumentError(
      "CONTENT_TOO_LARGE",
      `"${key}" is ${bytes} bytes; at most ${MAX_TEXT_BYTES} are accepted in one call`,
    );
  }
  if (text.includes("\0")) {
    throw new ToolArgumentError("INVALID_ARGS", `"${key}" contains NUL bytes; only text files are written`);
  }
  return text;
}

/** One file, already computed. */
function planFor(file: Target, newContent: string, repairs: string[] = []): PatchPlan {
  return {
    mutations: [
      {
        operation:
          file.state.kind === "missing"
            ? { type: "add", path: file.path, content: newContent }
            : { type: "update", path: file.path, chunks: [] },
        sourcePath: file.path,
        sourceAbsolute: file.absolute,
        destinationPath: file.path,
        destinationAbsolute: file.absolute,
        newContent,
      },
    ],
    before: new Map([[file.path, { absolute: file.absolute, state: file.state }]]),
    repairs,
  };
}

export function writeFileTool(
  workspaceRoot: string,
  options: FileEditToolOptions = {},
): ToolAdapter {
  const analyzer = options.analyzer ?? new TreeSitterAnalyzer();
  const validateSyntax = options.validateSyntax ?? true;
  return {
    spec: {
      name: "write_file",
      description:
        "Create a file, or replace the whole content of an existing one, with exactly the text given. " +
        "Parent folders are created. To change part of a file use edit_file.",
      parameters: {
        type: "object",
        required: ["path", "content"],
        additionalProperties: false,
        properties: {
          path: { type: "string", description: "Workspace-relative file path" },
          content: { type: "string", description: "Complete new content" },
        },
      },
      readonly: false,
    },

    execute: guardedExecute(async (args, context): Promise<RawExecution> => {
      throwIfCancelled(context?.signal, "the write planning");
      const content = requireText(args, "content");
      const file = await target(workspaceRoot, args);
      // A text file ends with a newline; a model writing JSON rarely types it.
      const ending = content.includes("\r\n") ? "\r\n" : "\n";
      const complete = content === "" || /\n$/.test(content) ? content : `${content}${ending}`;
      const notes: string[] = [];
      let newContent = complete;
      if (file.state.kind === "file") {
        const conventions = fileConventions(file.state.content!);
        newContent = withConventions(complete, conventions);
        if (newContent === file.state.content) {
          // What was asked for is a state — this path holds this text — and
          // the state holds. Failing here told a model that had already done
          // the work that it had not, and sent it looking for another way to
          // write the same bytes. Nothing was written, no path changed, and
          // Verify re-reads the file against the hash like any other outcome.
          return {
            observations: [
              observe(
                "notice",
                `${file.path} already holds exactly this content; nothing was written.`,
              ),
            ],
            changedPaths: [],
            verificationHint: {
              states: [{ path: file.path, kind: "file", sha256: file.state.sha256 }],
              repairs: 0,
            },
          };
        }
        if (newContent !== complete) {
          const kept = conventions.lineEnding === "\r\n" ? "CRLF" : conventions.lineEnding === "\r" ? "CR" : "LF";
          notes.push(
            `Kept the conventions of the file it replaces: ${kept} line endings` +
              `${conventions.bom ? ", BOM" : ""}${conventions.finalNewline ? "" : ", no final newline"}.`,
          );
        }
      }
      return commitPlan(workspaceRoot, planFor(file, newContent), {
        tool: "write_file",
        analyzer,
        validateSyntax,
        notes,
        ...(context?.signal ? { signal: context.signal } : {}),
      });
    }),

    verify: (_args, raw): Promise<Verification> => verifyPlan(workspaceRoot, raw, "write_file"),
  };
}

/** Lines of occurrences named when a text is not unique. */
const MAX_NAMED_OCCURRENCES = 5;

/** Every offset at which `needle` occurs, non-overlapping. */
function occurrences(content: string, needle: string): number[] {
  const found: number[] = [];
  for (let at = content.indexOf(needle); at >= 0; at = content.indexOf(needle, at + needle.length)) {
    found.push(at);
  }
  return found;
}

function lineOf(content: string, offset: number): number {
  return content.slice(0, offset).split(/\r\n|\r|\n/).length;
}

/** The lines of a text as a hunk would carry them: no terminators, no empty tail. */
function wholeLines(text: string): string[] {
  const lines = normalizeLineBreaks(text).split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** How many places in the file read like `pattern` when indentation is ignored. */
function looseMatches(lines: readonly string[], pattern: readonly string[]): number {
  if (pattern.length === 0 || pattern.length > lines.length) return 0;
  const wanted = pattern.map((line) => line.trim());
  let count = 0;
  for (let index = 0; index + wanted.length <= lines.length; index += 1) {
    if (wanted.every((line, offset) => lines[index + offset]!.trim() === line)) count += 1;
  }
  return count;
}

function notUnique(path: string, count: number, where: string): ToolArgumentError {
  return new ToolArgumentError(
    "NOT_UNIQUE",
    `old_string occurs ${count} times in ${path}${where}; no file was changed. ` +
      "Include more of the surrounding lines so that it matches one place only, " +
      "or set replace_all to change every occurrence.",
  );
}

/**
 * The file's text with `oldString` replaced, and what had to be relaxed to
 * find it.
 *
 * Exact text first, wherever in a line it starts and ends. Failing that, the
 * text is read as whole lines and located the way a hunk is — indifferent to
 * trailing spaces and to a uniform difference of indentation — because that
 * is the mistake a model makes when it copies a block: the words are right
 * and the leading whitespace is not. A match is never guessed between
 * candidates.
 */
function replaceIn(
  content: string,
  path: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
): { newContent: string; relaxed: string[]; matchRepairs: string[] } {
  // The model writes "\n"; the file may be CRLF. Both sides are spelled the
  // way the file is before anything is compared or inserted.
  const ending = content.includes("\r\n") ? "\r\n" : "\n";
  const respell = (text: string): string => normalizeLineBreaks(text).replaceAll("\n", ending);
  const needles = [...new Set([oldString, respell(oldString)])];
  for (const needle of needles) {
    const found = occurrences(content, needle);
    if (found.length === 0) continue;
    if (found.length > 1 && !replaceAll) {
      const lines = found.slice(0, MAX_NAMED_OCCURRENCES).map((offset) => lineOf(content, offset));
      throw notUnique(
        path,
        found.length,
        ` (lines ${lines.join(", ")}${found.length > lines.length ? ", …" : ""})`,
      );
    }
    const replacement = respell(newString);
    return {
      newContent: replaceAll
        ? content.split(needle).join(replacement)
        : content.slice(0, found[0]!) + replacement + content.slice(found[0]! + needle.length),
      relaxed: [],
      matchRepairs: [],
    };
  }

  const oldLines = wholeLines(oldString);
  const lines = fileLines(content);
  // The hunk matcher takes the first place that fits; an edit must have
  // exactly one, by the loosest comparison it is about to be matched with.
  const resembling = looseMatches(lines, oldLines);
  if (resembling > 1) {
    throw notUnique(path, resembling, " once differences in indentation are ignored");
  }
  const matchRepairs: string[] = [];
  try {
    // Also reaches the one relaxation `locateLines` does not try: a blank
    // line the file has and the text left out.
    const newContent = applyUpdateChunks(
      content,
      [{ oldLines, newLines: wholeLines(newString), endOfFile: false }],
      path,
      matchRepairs,
    );
    return {
      newContent,
      relaxed: [
        "old_string was matched as whole lines, ignoring differences in indentation or trailing spaces",
      ],
      matchRepairs,
    };
  } catch (error) {
    if (!(error instanceof ToolArgumentError) || error.code !== "INVALID_CONTEXT") throw error;
    throw new ToolArgumentError(
      "NO_MATCH",
      `old_string was not found in ${path}; no file was changed. ` +
        `${nearestRegion(lines, oldLines).trimEnd()}\n` +
        "Copy old_string from those current lines exactly as they are.",
    );
  }
}

export function editFileTool(
  workspaceRoot: string,
  options: FileEditToolOptions = {},
): ToolAdapter {
  const analyzer = options.analyzer ?? new TreeSitterAnalyzer();
  const validateSyntax = options.validateSyntax ?? true;
  return {
    spec: {
      name: "edit_file",
      description:
        "Replace one piece of text in an existing file. old_string is copied from the current file " +
        "and must match in one place only: add neighbouring lines to make it unique, or set replace_all.",
      parameters: {
        type: "object",
        required: ["path", "old_string", "new_string"],
        additionalProperties: false,
        properties: {
          path: { type: "string", description: "Workspace-relative file path" },
          old_string: { type: "string", description: "Current text to replace" },
          new_string: { type: "string", description: "Replacement text; empty deletes" },
          replace_all: { type: "boolean", description: "Replace every occurrence" },
        },
      },
      readonly: false,
    },

    execute: guardedExecute(async (args, context): Promise<RawExecution> => {
      throwIfCancelled(context?.signal, "the edit planning");
      const oldString = requireText(args, "old_string");
      const newString = requireText(args, "new_string");
      if (args.replace_all !== undefined && typeof args.replace_all !== "boolean") {
        throw new ToolArgumentError("INVALID_ARGS", 'argument "replace_all" must be a boolean');
      }
      if (oldString === "") {
        throw new ToolArgumentError(
          "INVALID_ARGS",
          "old_string is empty: edit_file replaces text that is already there. " +
            "Use write_file to create a file or to replace all of one.",
        );
      }
      if (oldString === newString) {
        throw new ToolArgumentError(
          "NO_CHANGE",
          "old_string and new_string are identical; no file was changed.",
        );
      }
      const file = await target(workspaceRoot, args);
      if (file.state.kind !== "file") {
        throw new ToolArgumentError(
          "ENOENT",
          `edit_file requires an existing file at "${file.path}"; create it with write_file.`,
        );
      }
      const { newContent, relaxed, matchRepairs } = replaceIn(
        file.state.content!,
        file.path,
        oldString,
        newString,
        args.replace_all === true,
      );
      if (newContent === file.state.content) {
        throw new ToolArgumentError(
          "NO_CHANGE",
          `the replacement leaves ${file.path} exactly as it is; no file was changed.`,
        );
      }
      return commitPlan(workspaceRoot, planFor(file, newContent, matchRepairs), {
        tool: "edit_file",
        analyzer,
        validateSyntax,
        requestRepairs: relaxed,
        ...(context?.signal ? { signal: context.signal } : {}),
      });
    }),

    verify: (_args, raw): Promise<Verification> => verifyPlan(workspaceRoot, raw, "edit_file"),
  };
}

/**
 * delete_file: the one thing neither of the two above can say.
 *
 * It arrived together with the removal of apply_patch. A patch was
 * until then the only way to remove a source file — run_command refuses to
 * (see powershellWrites.ts) — and 32 of the 604 patches in the local
 * transcripts did exactly that. It goes through the same journal, rollback
 * and Verify as a write.
 */
export function deleteFileTool(
  workspaceRoot: string,
  options: FileEditToolOptions = {},
): ToolAdapter {
  const analyzer = options.analyzer ?? new TreeSitterAnalyzer();
  const validateSyntax = options.validateSyntax ?? true;
  return {
    spec: {
      name: "delete_file",
      description:
        "Delete one existing file. To move or rename a file, write it at the new path with " +
        "write_file and then delete the old one.",
      parameters: {
        type: "object",
        required: ["path"],
        additionalProperties: false,
        properties: {
          path: { type: "string", description: "Workspace-relative file path" },
        },
      },
      readonly: false,
    },

    execute: guardedExecute(async (args, context): Promise<RawExecution> => {
      throwIfCancelled(context?.signal, "the delete planning");
      const file = await target(workspaceRoot, args);
      if (file.state.kind !== "file") {
        throw new ToolArgumentError(
          "ENOENT",
          `delete_file requires an existing file at "${file.path}"; nothing was deleted.`,
        );
      }
      const plan: PatchPlan = {
        mutations: [
          {
            operation: { type: "delete", path: file.path },
            sourcePath: file.path,
            sourceAbsolute: file.absolute,
            destinationPath: file.path,
            destinationAbsolute: file.absolute,
          },
        ],
        before: new Map([[file.path, { absolute: file.absolute, state: file.state }]]),
        repairs: [],
      };
      return commitPlan(workspaceRoot, plan, {
        tool: "delete_file",
        analyzer,
        validateSyntax,
        ...(context?.signal ? { signal: context.signal } : {}),
      });
    }),

    verify: (_args, raw): Promise<Verification> => verifyPlan(workspaceRoot, raw, "delete_file"),
  };
}
