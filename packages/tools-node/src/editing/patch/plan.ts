/**
 * What a file tool hands to the transaction: a complete, fully computed plan,
 * made before the first write. Every path it touches is read and hashed here,
 * so the adapter can re-check that nothing moved (optimistic concurrency) and
 * can restore the exact pre-call state if a commit fails halfway.
 */

import { readFile, stat } from "node:fs/promises";
import {
  sha256,
  statKind,
  ToolArgumentError,
} from "../../common.js";
import type { UpdateChunk } from "./hunks.js";

const MAX_PATCH_FILE_BYTES = 16 * 1024 * 1024;

/** The most text one call may carry: an edit is not a way to ship a megabyte. */
export const MAX_EDIT_BYTES = 1024 * 1024;

/** CR, CRLF and the Unicode line/paragraph separators. */
const LINE_BREAKS = /\r\n?|\u2028|\u2029/g;

/**
 * Map every line break a model or file might use onto "\n". Shared so request
 * text and file content are always split the same way.
 */
export function normalizeLineBreaks(text: string): string {
  return text.replace(LINE_BREAKS, "\n");
}

/** What happens to one path. A move is an update with a different destination. */
export type FileOperation =
  | { type: "add"; path: string; content: string }
  | { type: "delete"; path: string }
  | { type: "update"; path: string; moveTo?: string; chunks: UpdateChunk[] };

export interface FileState {
  kind: "file" | "missing";
  content?: string;
  sha256?: string;
  /** Permission bits restored when a later mutation forces rollback. */
  mode?: number;
}

/** Pre-call state of every path the plan touches, keyed by relative path. */
export type StateSnapshots = Map<string, { absolute: string; state: FileState }>;

export interface PlannedMutation {
  operation: FileOperation;
  sourcePath: string;
  sourceAbsolute: string;
  destinationPath: string;
  destinationAbsolute: string;
  newContent?: string;
}

/** The byte-level conventions a rewrite of an existing file carries over. */
export interface FileConventions {
  lineEnding: "\r\n" | "\n" | "\r";
  bom: boolean;
  finalNewline: boolean;
}

export interface ExpectedState {
  path: string;
  kind: "file" | "missing";
  sha256?: string;
}

export interface PatchPlan {
  mutations: PlannedMutation[];
  before: StateSnapshots;
  /** What the matcher had to relax to place a hunk; empty when nothing did. */
  repairs: string[];
}

/** The dominant line ending, BOM and final newline of existing text. */
export function fileConventions(content: string): FileConventions {
  const crlf = content.match(/\r\n/g)?.length ?? 0;
  const lf = (content.match(/\n/g)?.length ?? 0) - crlf;
  const cr = (content.match(/\r/g)?.length ?? 0) - crlf;
  const lineEnding = crlf >= lf && crlf >= cr && crlf > 0 ? "\r\n" : cr > lf ? "\r" : "\n";
  return {
    lineEnding,
    bom: content.startsWith("﻿"),
    // An empty file has no convention to keep; give the new one a newline.
    finalNewline: content === "" || /[\r\n]$/.test(content),
  };
}

/** New text ("\n"-separated) re-spelled with the conventions of the file it replaces. */
export function withConventions(text: string, conventions: FileConventions): string {
  let body = text.replace(/\r\n?/g, "\n");
  if (body.startsWith("﻿")) body = body.slice(1);
  if (!conventions.finalNewline) body = body.replace(/\n$/, "");
  if (conventions.lineEnding !== "\n") body = body.replace(/\n/g, conventions.lineEnding);
  return `${conventions.bom ? "﻿" : ""}${body}`;
}

export async function readState(absolute: string): Promise<FileState> {
  const kind = await statKind(absolute);
  if (kind === "missing") return { kind };
  // Shared by every file tool: the messages name none of them.
  if (kind !== "file") {
    throw new ToolArgumentError(
      "INVALID_PATH_KIND",
      `only files can be written or edited; found ${kind} at ${absolute}`,
    );
  }
  const info = await stat(absolute);
  if (info.size > MAX_PATCH_FILE_BYTES) {
    throw new ToolArgumentError(
      "FILE_TOO_LARGE",
      `file is ${info.size} bytes; the file tools read at most ${MAX_PATCH_FILE_BYTES} bytes`,
    );
  }
  const content = await readFile(absolute, "utf8");
  if (content.includes("\0")) {
    throw new ToolArgumentError(
      "BINARY_FILE",
      `refusing to change binary-looking file ${absolute}`,
    );
  }
  return { kind: "file", content, sha256: sha256(content), mode: info.mode & 0o777 };
}

/**
 * Optimistic concurrency check, run immediately before committing: no source or
 * destination may have changed since the plan was computed.
 */
export async function assertStatesCurrent(states: StateSnapshots): Promise<void> {
  for (const [path, snapshot] of states) {
    const current = await readState(snapshot.absolute);
    if (!sameState(current, snapshot.state)) {
      throw new ToolArgumentError(
        "PATCH_CONFLICT",
        `"${path}" changed while this edit was being prepared; re-read it and retry`,
      );
    }
  }
}

function sameState(left: FileState, right: FileState): boolean {
  return (
    left.kind === right.kind &&
    (left.kind === "missing" ||
      (left.sha256 === right.sha256 && left.mode === right.mode))
  );
}
