/**
 * rename_symbol — turn a host language-provider WorkspaceEdit into one
 * verified filesystem transaction. The bridge prepares only; this adapter
 * revalidates every clean-document hash before writing a byte, applies ranges
 * against the exact provider revision, and rolls back partial writes.
 */

import type {
  LspBridge,
  LspPosition,
  LspRenameArguments,
  LspRenameFileEdit,
  LspRenamePlan,
} from "@localharness/lsp-bridge";
import { RENAME_SYMBOL_TOOL } from "@localharness/lsp-bridge";
import type {
  RawExecution,
  ToolAdapter,
  Verification,
} from "@localharness/protocol";
import { writeFile } from "node:fs/promises";
import {
  observe,
  readUtf8FileBounded,
  requireString,
  resolveRealWithinWorkspace,
  resolveWritableWithinWorkspace,
  sha256,
  statKind,
  ToolArgumentError,
  toToolError,
} from "../common.js";
import type { EditSnapshotBefore } from "../editing/editReview.js";

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_FILES = 20;
const MAX_EDITS = 500;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BEFORE_BYTES = 32 * 1024 * 1024;
const MAX_NEW_TEXT_CHARS = 100_000;

interface PlannedFile {
  path: string;
  absolutePath: string;
  beforeContent: string;
  beforeSha256: string;
  afterContent: string;
  afterSha256: string;
}

interface OffsetEdit {
  start: number;
  end: number;
  newText: string;
}

export interface RenameSymbolToolOptions {
  timeoutMs?: number;
}

export function renameSymbolTool(
  workspaceRoot: string,
  bridge: LspBridge,
  options: RenameSymbolToolOptions = {},
): ToolAdapter {
  return {
    spec: RENAME_SYMBOL_TOOL,

    async execute(args): Promise<RawExecution> {
      try {
        if (!bridge.prepareRename) {
          throw new ToolArgumentError(
            "LSP_RENAME_UNAVAILABLE",
            "the active host bridge does not support symbol rename",
          );
        }
        const normalized = normalizeRenameArguments(args);
        await resolveRealWithinWorkspace(workspaceRoot, normalized.file);
        const result = await withTimeout(
          (signal) => bridge.prepareRename!(normalized, signal),
          options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        );
        if (!result.success) {
          return {
            observations: [observe("system", result.error.message)],
            changedPaths: [],
            error: result.error,
          };
        }
        const plan = validateRenamePlan(result.data);
        const files = await materializePlan(workspaceRoot, plan);

        const written: PlannedFile[] = [];
        try {
          for (const file of files) {
            await writeFile(file.absolutePath, file.afterContent, "utf8");
            written.push(file);
          }
        } catch (writeError) {
          let restored = 0;
          for (const file of written) {
            try {
              await writeFile(file.absolutePath, file.beforeContent, "utf8");
              restored += 1;
            } catch {
              // The truthful incomplete-rollback error below owns this case.
            }
          }
          const message =
            `rename write failed after ${written.length} file(s): ${String(writeError)}; ` +
            (restored === written.length
              ? "all written files were rolled back"
              : `ROLLBACK INCOMPLETE: ${restored}/${written.length} files restored`);
          return {
            observations: [observe("system", message)],
            changedPaths: [],
            error: {
              code:
                restored === written.length
                  ? "WRITE_FAILED"
                  : "ROLLBACK_INCOMPLETE",
              message,
            },
          };
        }

        const snapshots: EditSnapshotBefore[] = files.map((file) => ({
          path: file.path,
          absolutePath: file.absolutePath,
          beforeContent: file.beforeContent,
          beforeSha256: file.beforeSha256,
        }));
        return {
          observations: [
            observe(
              "system",
              `renamed symbol to ${JSON.stringify(normalized.new_name)} with ` +
                `${plan.totalEdits} provider edit(s) across ${files.length} file(s)`,
            ),
          ],
          changedPaths: files.map((file) => ({
            path: file.path,
            expectedKind: "file" as const,
            operation: "update" as const,
          })),
          verificationHint: {
            files: files.map((file) => ({
              path: file.path,
              expectedSha256: file.afterSha256,
            })),
            reviewSnapshots: snapshots,
          },
        };
      } catch (error) {
        const toolError = toToolError(error);
        return {
          observations: [observe("system", toolError.message)],
          changedPaths: [],
          error: toolError,
        };
      }
    },

    async verify(_args, raw): Promise<Verification> {
      const expected = raw.verificationHint?.files;
      if (!Array.isArray(expected) || expected.length === 0) {
        return { status: "failure", details: "no rename evidence to verify" };
      }
      for (const entry of expected) {
        const shaped = entry as {
          path?: unknown;
          expectedSha256?: unknown;
        };
        if (
          typeof shaped.path !== "string" ||
          typeof shaped.expectedSha256 !== "string"
        ) {
          return { status: "failure", details: "malformed rename evidence" };
        }
        const absolute = await resolveRealWithinWorkspace(
          workspaceRoot,
          shaped.path,
        );
        if ((await statKind(absolute)) !== "file") {
          return { status: "failure", details: `no file at ${shaped.path}` };
        }
        const current = await readUtf8FileBounded(absolute, MAX_FILE_BYTES);
        const actual = sha256(current);
        if (actual !== shaped.expectedSha256) {
          return {
            status: "failure",
            details: `post-rename content mismatch at ${shaped.path}`,
            evidence: `expected=${shaped.expectedSha256} actual=${actual}`,
          };
        }
      }
      return {
        status: "success",
        details: `all ${expected.length} renamed file(s) match their expected hash`,
      };
    },
  };
}

function normalizeRenameArguments(
  args: Record<string, unknown>,
): LspRenameArguments {
  const file = requireString(args, "file");
  const line = requireInteger(args, "line");
  const character = requireInteger(args, "character");
  const newName = requireString(args, "new_name");
  if (newName.length > 256 || /[\r\n]/.test(newName)) {
    throw new ToolArgumentError(
      "INVALID_ARGS",
      'argument "new_name" must be at most 256 characters on one line',
    );
  }
  return { file, line, character, new_name: newName };
}

function requireInteger(args: Record<string, unknown>, key: string): number {
  const value = args[key];
  if (!Number.isInteger(value) || (value as number) < 0) {
    throw new ToolArgumentError(
      "INVALID_ARGS",
      `argument "${key}" must be an integer >= 0`,
    );
  }
  return value as number;
}

function validateRenamePlan(value: LspRenamePlan): LspRenamePlan {
  const shaped = value as unknown as Record<string, unknown> | null;
  if (
    !shaped ||
    !Array.isArray(shaped.files) ||
    shaped.files.length === 0 ||
    shaped.files.length > MAX_FILES ||
    !Number.isInteger(shaped.totalEdits) ||
    (shaped.totalEdits as number) <= 0 ||
    (shaped.totalEdits as number) > MAX_EDITS
  ) {
    throw new ToolArgumentError(
      "LSP_PROTOCOL_ERROR",
      `rename plan must contain 1..${MAX_FILES} files and 1..${MAX_EDITS} edits`,
    );
  }
  const seen = new Set<string>();
  let counted = 0;
  for (const entry of shaped.files) {
    if (!isRenameFileEdit(entry)) {
      throw new ToolArgumentError(
        "LSP_PROTOCOL_ERROR",
        "rename plan contains a malformed file edit",
      );
    }
    if (seen.has(entry.file)) {
      throw new ToolArgumentError(
        "LSP_PROTOCOL_ERROR",
        `rename plan repeats file ${entry.file}`,
      );
    }
    seen.add(entry.file);
    counted += entry.edits.length;
  }
  if (counted !== shaped.totalEdits) {
    throw new ToolArgumentError(
      "LSP_PROTOCOL_ERROR",
      `rename plan reports ${String(shaped.totalEdits)} edits but carries ${counted}`,
    );
  }
  return value;
}

function isRenameFileEdit(value: unknown): value is LspRenameFileEdit {
  if (typeof value !== "object" || value === null) return false;
  const file = value as Record<string, unknown>;
  if (
    typeof file.file !== "string" ||
    file.file.length === 0 ||
    file.file.includes("\\") ||
    file.file.split("/").includes("..") ||
    /^[a-zA-Z]:/.test(file.file) ||
    file.file.startsWith("/") ||
    typeof file.beforeSha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(file.beforeSha256) ||
    !Number.isInteger(file.documentVersion) ||
    (file.documentVersion as number) < 0 ||
    !Array.isArray(file.edits) ||
    file.edits.length === 0
  ) {
    return false;
  }
  return file.edits.every((edit) => {
    if (typeof edit !== "object" || edit === null) return false;
    const shaped = edit as Record<string, unknown>;
    return (
      typeof shaped.newText === "string" &&
      shaped.newText.length <= MAX_NEW_TEXT_CHARS &&
      isRange(shaped.range)
    );
  });
}

function isRange(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const range = value as Record<string, unknown>;
  return isPosition(range.start) && isPosition(range.end);
}

function isPosition(value: unknown): value is LspPosition {
  if (typeof value !== "object" || value === null) return false;
  const position = value as Record<string, unknown>;
  return (
    Number.isInteger(position.line) &&
    (position.line as number) >= 0 &&
    Number.isInteger(position.character) &&
    (position.character as number) >= 0
  );
}

async function materializePlan(
  workspaceRoot: string,
  plan: LspRenamePlan,
): Promise<PlannedFile[]> {
  const files: PlannedFile[] = [];
  let totalBytes = 0;
  for (const file of plan.files) {
    // The language server chose these paths, not the user: each is about to
    // be written, so each gets the write rule, `.git` included.
    const absolutePath = await resolveWritableWithinWorkspace(
      workspaceRoot,
      file.file,
    );
    const beforeContent = await readUtf8FileBounded(
      absolutePath,
      MAX_FILE_BYTES,
    );
    totalBytes += Buffer.byteLength(beforeContent, "utf8");
    if (totalBytes > MAX_TOTAL_BEFORE_BYTES) {
      throw new ToolArgumentError(
        "LSP_RENAME_TOO_LARGE",
        `rename baseline exceeds ${MAX_TOTAL_BEFORE_BYTES} bytes`,
      );
    }
    const beforeSha256 = sha256(beforeContent);
    if (beforeSha256 !== file.beforeSha256) {
      throw new ToolArgumentError(
        "LSP_SOURCE_CHANGED",
        `${file.file} changed after the language provider prepared the rename; nothing was written`,
      );
    }
    const afterContent = applyRangeEdits(beforeContent, file);
    files.push({
      path: file.file,
      absolutePath,
      beforeContent,
      beforeSha256,
      afterContent,
      afterSha256: sha256(afterContent),
    });
  }
  return files;
}

function applyRangeEdits(text: string, file: LspRenameFileEdit): string {
  const starts = lineStarts(text);
  const edits: OffsetEdit[] = file.edits.map((edit) => ({
    start: positionOffset(text, starts, edit.range.start),
    end: positionOffset(text, starts, edit.range.end),
    newText: edit.newText,
  }));
  edits.sort((left, right) => left.start - right.start || left.end - right.end);
  let previousEnd = -1;
  for (const edit of edits) {
    if (edit.end <= edit.start) {
      throw new ToolArgumentError(
        "LSP_PROTOCOL_ERROR",
        `rename provider returned an empty or reversed range for ${file.file}`,
      );
    }
    if (edit.start < previousEnd) {
      throw new ToolArgumentError(
        "LSP_PROTOCOL_ERROR",
        `rename provider returned overlapping edits for ${file.file}`,
      );
    }
    previousEnd = edit.end;
  }
  let updated = text;
  for (let index = edits.length - 1; index >= 0; index -= 1) {
    const edit = edits[index]!;
    updated = `${updated.slice(0, edit.start)}${edit.newText}${updated.slice(edit.end)}`;
  }
  return updated;
}

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) starts.push(index + 1);
  }
  return starts;
}

function positionOffset(
  text: string,
  starts: readonly number[],
  position: LspPosition,
): number {
  const start = starts[position.line];
  if (start === undefined) {
    throw new ToolArgumentError(
      "LSP_PROTOCOL_ERROR",
      `rename position line ${position.line} is outside the provider document`,
    );
  }
  const next = starts[position.line + 1];
  let contentEnd = next === undefined ? text.length : next - 1;
  if (contentEnd > start && text.charCodeAt(contentEnd - 1) === 13) {
    contentEnd -= 1;
  }
  if (position.character > contentEnd - start) {
    throw new ToolArgumentError(
      "LSP_PROTOCOL_ERROR",
      `rename position character ${position.character} is outside line ${position.line}`,
    );
  }
  return start + position.character;
}

async function withTimeout<T>(
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      const error = new ToolArgumentError(
        "LSP_TIMEOUT",
        `LSP operation rename_symbol exceeded ${timeoutMs}ms`,
      );
      reject(error);
    }, timeoutMs);
  });
  const pending = run(controller.signal);
  pending.catch(() => {});
  try {
    return await Promise.race([pending, deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
