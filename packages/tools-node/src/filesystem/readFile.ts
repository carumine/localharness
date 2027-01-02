/**
 * readFile — readonly tool. The file content is returned to the model via an
 * observation; the postcondition is simply that the path is a readable file.
 *
 * Bounded like every other tool result: files beyond a hard byte cap are
 * refused (they would flood host memory), binary files are refused (UTF-8
 * garbage wastes the model's context), and very long text is truncated with
 * an explicit marker carrying the full length and digest — a truncated read
 * must never be mistaken for the whole file.
 *
 * The first identical re-read returns a pointer instead of the bytes; the next
 * identical re-read returns the bytes again, and the cycle repeats. The pointer
 * saves context once, while the alternating full copy gives a model that asks
 * for the same read again a way to recover the text. In one benchmark run the
 * pricelist task solved the code correctly and was still scored a failure: it
 * hit context_exhausted at 96% utilization having spent 542k prompt tokens,
 * while the tools had returned only ~14k tokens of distinct data. The gap was
 * re-reading — one 38 KB Java file served five times, re-injected whole on every
 * request and then re-sent with the whole conversation on every generation.
 *
 * Suppressing a repeat is sound only while the earlier observation is still in
 * the model's window. A context handoff can replace the conversation and call
 * forgetConversation(), which clears these copies; hosts that evict history
 * without that hook must disable pointerOnRepeat. The pointer states the digest
 * so the model can confirm the earlier copy is still current, and a changed file
 * always serves its new bytes in full or as changed lines.
 */

import { readFile, stat } from "node:fs/promises";
import { TURN_GUARDS } from "@localharness/core";
import type { RawExecution, ToolAdapter, Verification } from "@localharness/protocol";
import {
  guardedExecute,
  observe,
  requireString,
  resolveRealWithinWorkspace,
  sha256,
  statKind,
  ToolArgumentError,
} from "../common.js";
import { diffHunks } from "../editing/patch/lineDiff.js";

/** Hard cap on bytes loaded into memory for one read. */
const MAX_FILE_BYTES = 4 * 1024 * 1024;
/** Chars actually shown to the model; aligned with the shared turn guard. */
const MAX_CONTENT_CHARS = TURN_GUARDS.maxReadFileChars;
/** Window scanned for NUL bytes to detect binary content. */
const BINARY_PROBE_BYTES = 8_192;
/** Large enough to inspect ordinary source files without pagination loops. */
const MAX_LINE_RANGE = 2_000;

export interface ReadFileOptions {
  /** Maximum text characters returned in one observation, or a live limit. */
  maxContentChars?: number | (() => number | undefined);
  /** Best-effort host hook after a successful UTF-8 read (absolute path). */
  onReadFile?: (absolutePath: string) => void;
  /**
   * Return a pointer on the first unchanged repeat of the same path and range,
   * then alternate it with a full copy. Defaults to enabled; hosts that evict
   * or rewrite conversation history must disable it, because the pointer is
   * only truthful while the earlier observation is still in the model's window.
   */
  pointerOnRepeat?: boolean;
}

/** What a previous read of one path+range actually put in front of the model. */
interface ServedRead {
  sha256: string;
  truncated: boolean;
  /** Whether the last response was a pointer, so the next one serves the text. */
  lastWasPointer: boolean;
  /**
   * The exact text shown, kept only when it was complete: a later read of the
   * same path+range can then send just what changed since this copy.
   */
  text?: string;
  /** 1-based number of the first line of `text` in the file. */
  firstLine: number;
}

/**
 * A changed-lines answer is sent only while it is clearly smaller than the
 * text it stands in for; above this share of the full selection the whole
 * text is simpler to use and costs about the same.
 */
const MAX_CHANGE_SHARE = 0.5;
/** Unchanged lines shown around each change of a changed-lines answer. */
const CHANGE_CONTEXT_LINES = 2;

/**
 * Build a UTF-8 reader confined to one workspace. Content is returned as an
 * observation, while verification separately confirms that the path still
 * denotes a file after the asynchronous read completed.
 */
export function readFileTool(
  workspaceRoot: string,
  options: ReadFileOptions = {},
): ToolAdapter {
  const maxContentChars = options.maxContentChars;
  const pointerOnRepeat = options.pointerOnRepeat ?? true;
  // Scoped to this adapter instance, which the host builds alongside the
  // conversation it serves: the memory can never outlive the transcript whose
  // earlier observation the pointer refers to.
  const served = new Map<string, ServedRead>();
  return {
    spec: {
      name: "read_file",
      description:
        "Read a UTF-8 text file. The path is relative to the workspace root. " +
        `Optional start_line/end_line (1-based, max ${MAX_LINE_RANGE} lines) return a focused exact region; either bound may be omitted. ` +
        `Binary files and files over ${MAX_FILE_BYTES} bytes are refused; ` +
        "very long text is truncated with an explicit marker (use search_text " +
        "or get_syntax_symbols to locate a region instead of re-reading). " +
        "Re-reading an unchanged path returns a digest pointer rather than the " +
        "text, and re-reading one that changed a little returns only its changed lines, " +
        "because the earlier copy is still in this conversation. " +
        "Do not read a complete file merely to confirm a successful hash-verified mutation; " +
        "use a focused line range, search, diagnostics, or tests if more evidence is needed.",
      parameters: {
        type: "object",
        required: ["path"],
        properties: {
          path: { type: "string", description: "Workspace-relative file path" },
          start_line: {
            type: "integer",
            description: "Optional first line of a focused read (1-based)",
          },
          end_line: {
            type: "integer",
            description: "Optional last line of a focused read, inclusive",
          },
        },
      },
      readonly: true,
    },

    /** Read the requested path without converting errors into invented content. */
    execute: guardedExecute(async (args): Promise<RawExecution> => {
      const absolute = await resolveRealWithinWorkspace(
        workspaceRoot,
        requireString(args, "path"),
      );
      const info = await stat(absolute);
      if (info.size > MAX_FILE_BYTES) {
        const message = `file is ${info.size} bytes (max ${MAX_FILE_BYTES}); use search_text or get_syntax_symbols to inspect it instead`;
        return {
          observations: [observe("system", message)],
          changedPaths: [],
          error: {
            code: "FILE_TOO_LARGE",
            message,
            details: { sizeBytes: info.size, maxBytes: MAX_FILE_BYTES },
          },
        };
      }
      const buffer = await readFile(absolute);
      if (buffer.subarray(0, BINARY_PROBE_BYTES).includes(0)) {
        const message = `file looks binary (NUL byte in the first ${BINARY_PROBE_BYTES} bytes); read_file only serves UTF-8 text`;
        return {
          observations: [observe("system", message)],
          changedPaths: [],
          error: { code: "BINARY_FILE", message },
        };
      }
      const content = buffer.toString("utf8");
      // Warming is an optimization only: a host callback must never turn a
      // successful read into a failed tool observation. It is called only on
      // the successful return paths below, after argument validation.
      const warm = (): void => {
        try {
          options.onReadFile?.(absolute);
        } catch {
          // Ignore host lifecycle errors, just as the LSP warm-up itself does.
        }
      };
      const observedSha256 = sha256(content);
      const range = requestedLineRange(args, content);
      const selected = range?.text ?? content;
      // Read the live limit at execution time: a startup probe can replace the
      // window after this adapter was composed.
      const limit =
        typeof maxContentChars === "function"
          ? (maxContentChars() ?? MAX_CONTENT_CHARS)
          : (maxContentChars ?? MAX_CONTENT_CHARS);
      const truncated = selected.length > limit;

      // Same path, same range, same bytes: alternate the pointer and the text.
      const key = `${requireString(args, "path")}\u0000${range ? `${range.start}-${range.end}` : "full"}`;
      const previous = served.get(key);
      if (
        pointerOnRepeat &&
        previous &&
        previous.sha256 === observedSha256 &&
        !previous.lastWasPointer
      ) {
        served.set(key, { ...previous, lastWasPointer: true });
        warm();
        return {
          observations: [observe("system", repeatPointer(args.path, range, previous))],
          changedPaths: [],
          verificationHint: { observedSha256 },
        };
      }
      const firstLine = range?.start ?? 1;
      // Same path and range, different bytes, and the earlier complete copy is
      // available: send what changed rather than all of it.
      if (
        pointerOnRepeat &&
        previous &&
        previous.text !== undefined &&
        previous.sha256 !== observedSha256 &&
        !truncated
      ) {
        const changes = changedSince(
          previous.text,
          selected,
          firstLine,
          Math.floor(selected.length * MAX_CHANGE_SHARE),
        );
        if (changes !== undefined) {
          served.set(key, {
            sha256: observedSha256,
            truncated,
            lastWasPointer: false,
            text: selected,
            firstLine,
          });
          warm();
          return {
            observations: [
              observe(
                "system",
                changedPreamble(args.path, range, previous.sha256, observedSha256, changes.hunks),
              ),
              ...(changes.body === "" ? [] : [observe("stdout", changes.body)]),
            ],
            changedPaths: [],
            verificationHint: { observedSha256 },
          };
        }
      }
      served.set(key, {
        sha256: observedSha256,
        truncated,
        lastWasPointer: false,
        ...(truncated ? {} : { text: selected }),
        firstLine,
      });

      const shown = truncated
        ? range
          ? `${selected.slice(0, limit)}\n[... read_file truncated: first ${limit} of ${selected.length} selected chars; full-file sha256=${observedSha256}]`
          : `${content.slice(0, limit)}\n[... read_file truncated: first ${limit} of ${content.length} chars; full sha256=${observedSha256}]`
        : selected;
      warm();
      return {
        observations: [
          ...(range
            ? [
                observe(
                  "system" as const,
                  `exact lines ${range.start}-${range.end} of ${range.totalLines} from ${args.path}; sha256=${observedSha256}`,
                ),
              ]
            : []),
          observe("stdout", shown),
        ],
        changedPaths: [],
        verificationHint: { observedSha256 },
      };
    }),

    /**
     * The conversation was replaced (a context handoff): the copies the
     * pointers and changed-lines answers rely on are no longer in the window.
     */
    forgetConversation(): void {
      served.clear();
    },

    /** Confirm the readonly operation targeted a real file. */
    async verify(args, raw): Promise<Verification> {
      // Confirm that the complete bytes observed by execute are still current.
      const absolute = await resolveRealWithinWorkspace(
        workspaceRoot,
        requireString(args, "path"),
      );
      const kind = await statKind(absolute);
      if (kind !== "file") {
        return {
          status: "failure",
          details: `expected a file at ${args.path}, found: ${kind}`,
        };
      }
      const actualSha256 = sha256(await readFile(absolute));
      const observedSha256 = raw.verificationHint?.observedSha256;
      return actualSha256 === observedSha256
        ? {
            status: "success",
            details:
              `file content still matches the observed read hash ` +
              `(sha256=${actualSha256})`,
            evidence: `sha256=${actualSha256}`,
          }
        : {
            status: "failure",
            details: `file changed while read_file was being verified: ${args.path}`,
            evidence: `observed=${observedSha256} actual=${actualSha256}`,
          };
    },
  };
}

interface LineRange {
  start: number;
  end: number;
  totalLines: number;
  text: string;
}

/**
 * Say plainly that nothing changed and point at what to do instead. A model
 * that re-reads is usually looking for one region, so the useful answer is the
 * narrower tool, not the same 38 KB again.
 */
function repeatPointer(
  path: unknown,
  range: LineRange | undefined,
  previous: ServedRead,
): string {
  const what = range ? `lines ${range.start}-${range.end} of ${path}` : `${path}`;
  const caveat = previous.truncated
    ? " That copy was truncated, so it was never the complete text: request a specific line range to see the rest."
    : "";
  return (
    `${what} is byte-identical to the copy already returned earlier in this ` +
    `conversation (sha256=${previous.sha256}); that observation is still ` +
    `current and the content is not repeated here.` +
    `${caveat} To see a different part use start_line/end_line, or search_text ` +
    `to locate one. To get the content again, request the same read again.`
  );
}

/**
 * The lines that differ between the copy served earlier and the text now,
 * rendered with their current line numbers, or undefined when the change is
 * too large (or too expensive to compute) to be worth sending instead of the
 * text itself.
 *
 * Why this is sound here, and only here: the adapter retains the earlier
 * complete copy for the comparison, and forgetConversation() clears it when a
 * context handoff replaces the conversation. The model then holds the old text
 * plus the exact difference, and every line it may anchor a patch on is
 * observed, never remembered. After an edit, a whole-file re-read cost the
 * whole file again: a 38 KB source re-read after a two-line patch was ten
 * thousand tokens for two lines of news.
 */
function changedSince(
  before: string,
  after: string,
  firstLine: number,
  budget: number,
): { body: string; hunks: number } | undefined {
  const hunks = diffHunks(splitLines(before), splitLines(after), CHANGE_CONTEXT_LINES);
  if (hunks === undefined) return undefined;
  const rendered: string[] = [];
  for (const hunk of hunks) {
    const start = firstLine + hunk.afterStart;
    const end = start + hunk.afterLength - 1;
    rendered.push(
      hunk.afterLength === 0
        ? `@@ lines removed after line ${start - 1} @@`
        : `@@ now lines ${start}-${end} @@`,
    );
    let number = start;
    for (const line of hunk.lines) {
      const text = line.slice(1);
      if (line[0] === "-") {
        rendered.push(`-\t${text}`);
      } else {
        rendered.push(`${line[0] === "+" ? "+" : " "}${number}\t${text}`);
        number += 1;
      }
    }
  }
  const body = rendered.join("\n");
  return body.length > budget ? undefined : { body, hunks: hunks.length };
}

function changedPreamble(
  path: unknown,
  range: LineRange | undefined,
  previousSha256: string,
  sha256: string,
  hunks: number,
): string {
  const what = range ? `lines ${range.start}-${range.end} of ${path}` : `${path}`;
  if (hunks === 0) {
    return (
      `${what} changed since the copy returned earlier in this conversation ` +
      `(sha256 ${previousSha256} -> ${sha256}), but only in its line terminators: ` +
      "every line reads exactly as in that copy."
    );
  }
  return (
    `${what} changed since the copy returned earlier in this conversation ` +
    `(sha256 ${previousSha256} -> ${sha256}). Only the ${hunks} changed region(s) follow, ` +
    'numbered as the lines are now: " " unchanged, "+" new or rewritten, "-" removed ' +
    "(no number, it is gone). Every line not shown is exactly as in that copy."
  );
}

/** Line texts without terminators, for comparing two versions. */
function splitLines(text: string): string[] {
  const lines = text.split(/\r\n|\r|\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function requestedLineRange(
  args: Record<string, unknown>,
  content: string,
): LineRange | undefined {
  const hasStart = args.start_line !== undefined;
  const hasEnd = args.end_line !== undefined;
  if (!hasStart && !hasEnd) return undefined;
  const requestedStart = args.start_line;
  const requestedEnd = args.end_line;
  if (
    (hasStart &&
      (typeof requestedStart !== "number" ||
        !Number.isInteger(requestedStart) ||
        requestedStart < 1)) ||
    (hasEnd &&
      (typeof requestedEnd !== "number" ||
        !Number.isInteger(requestedEnd) ||
        requestedEnd < 1))
  ) {
    throw new ToolArgumentError(
      "INVALID_ARGS",
      "start_line/end_line must be positive 1-based integers",
    );
  }
  const lines = linesWithEndings(content);
  let end = hasEnd
    ? (requestedEnd as number)
    : Math.min(lines.length, (requestedStart as number) + MAX_LINE_RANGE - 1);
  const start = hasStart
    ? (requestedStart as number)
    : Math.max(1, end - MAX_LINE_RANGE + 1);

  // Clamp an oversized end to EOF, but never reinterpret a start beyond EOF
  // as a request for the whole file: that would turn a narrow recovery read
  // into the exact context flood the range controls exist to prevent.
  if (start > lines.length) {
    throw new ToolArgumentError(
      "INVALID_ARGS",
      `requested start_line ${start}, but the file has ${lines.length} line(s)`,
    );
  }
  if (end > lines.length) {
    end = lines.length;
  }

  if (end < start) {
    throw new ToolArgumentError(
      "INVALID_ARGS",
      "end_line must be greater than or equal to start_line",
    );
  }
  if (end - start + 1 > MAX_LINE_RANGE) {
    throw new ToolArgumentError(
      "INVALID_ARGS",
      `a focused read may contain at most ${MAX_LINE_RANGE} lines`,
    );
  }
  return {
    start,
    end,
    totalLines: lines.length,
    text: lines.slice(start - 1, end).join(""),
  };
}

/** Split without normalizing or dropping CRLF/LF bytes. */
function linesWithEndings(content: string): string[] {
  if (content === "") return [""];
  const lines: string[] = [];
  let start = 0;
  for (let index = 0; index < content.length; index += 1) {
    const char = content[index];
    if (char !== "\r" && char !== "\n") continue;
    if (char === "\r" && content[index + 1] === "\n") index += 1;
    lines.push(content.slice(start, index + 1));
    start = index + 1;
  }
  if (start < content.length) lines.push(content.slice(start));
  return lines;
}
