/**
 * Test support: one change spanning several files, written as a diff.
 *
 * The file tools change one path per call, but the transaction behind them
 * (editing/transaction.ts) takes a plan of any size, and the detectors that
 * look at what a change left behind are easiest to exercise with a change
 * that removes a line here and adds a file there. This reads a small diff
 * notation into such a plan and commits it through the real transaction —
 * preflight, journal, detectors, Verify — so a detector test states its
 * before and after as text instead of building mutations by hand.
 *
 * Notation, one block per file:
 *   *** Add File: path          every following line is "+text"
 *   *** Delete File: path
 *   *** Update File: path       optionally followed by "*** Move to: path"
 *   @@ [context]                then " same", "-removed", "+added" lines
 * It is a fixture format, not a tool: nothing a model can call reads it.
 */

import { relative, resolve } from "node:path";
import type { RawExecution, ToolExecutionContext, Verification } from "@localharness/protocol";
import { TreeSitterAnalyzer } from "@localharness/syntax-tree";
import { guardedExecute, resolveRealWithinWorkspace, ToolArgumentError } from "../../src/common.js";
import { applyUpdateChunks, type UpdateChunk } from "../../src/editing/patch/hunks.js";
import {
  readState,
  type FileOperation,
  type PatchPlan,
  type PlannedMutation,
} from "../../src/editing/patch/plan.js";
import { commitPlan, verifyPlan } from "../../src/editing/transaction.js";

const FILE_MARKER = /^\*\*\* (Add|Update|Delete) File: (.+)$/;

/** Read the notation into operations. Throws on a line it does not know. */
export function readDiff(text: string): FileOperation[] {
  const operations: FileOperation[] = [];
  let chunk: UpdateChunk | undefined;
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  for (const line of lines) {
    const marker = line.match(FILE_MARKER);
    if (marker) {
      chunk = undefined;
      const path = marker[2]!.trim();
      if (marker[1] === "Add") operations.push({ type: "add", path, content: "" });
      else if (marker[1] === "Delete") operations.push({ type: "delete", path });
      else operations.push({ type: "update", path, chunks: [] });
      continue;
    }
    const current = operations.at(-1);
    if (!current) throw new Error(`diff line before any file: ${JSON.stringify(line)}`);
    if (current.type === "add") {
      if (!line.startsWith("+")) throw new Error(`Add File lines start with "+": ${JSON.stringify(line)}`);
      current.content += `${line.slice(1)}\n`;
      continue;
    }
    if (current.type === "delete") throw new Error(`Delete File takes no lines: ${JSON.stringify(line)}`);
    if (line.startsWith("*** Move to: ")) {
      current.moveTo = line.slice("*** Move to: ".length).trim();
      continue;
    }
    if (line === "") continue;
    if (line === "@@" || line.startsWith("@@ ")) {
      const context = line.length > 2 ? line.slice(3) : undefined;
      chunk = { ...(context ? { context } : {}), oldLines: [], newLines: [], endOfFile: false };
      current.chunks.push(chunk);
      continue;
    }
    if (line === "*** End of File") {
      if (chunk) chunk.endOfFile = true;
      continue;
    }
    if (!chunk) {
      chunk = { oldLines: [], newLines: [], endOfFile: false };
      current.chunks.push(chunk);
    }
    const sign = line[0];
    const body = sign === " " || sign === "+" || sign === "-" ? line.slice(1) : line;
    if (sign !== "+") chunk.oldLines.push(body);
    if (sign !== "-") chunk.newLines.push(body);
  }
  return operations;
}

/** Turn operations into a plan against the files as they are now. */
export async function planDiff(workspaceRoot: string, text: string): Promise<PatchPlan> {
  const mutations: PlannedMutation[] = [];
  const before: PatchPlan["before"] = new Map();
  const repairs: string[] = [];
  const locate = async (path: string) => {
    const absolute = await resolveRealWithinWorkspace(workspaceRoot, path);
    const state = await readState(absolute);
    before.set(path, { absolute, state });
    return { path: relative(resolve(workspaceRoot), absolute).replaceAll("\\", "/"), absolute, state };
  };
  for (const operation of readDiff(text)) {
    const source = await locate(operation.path);
    const destination =
      operation.type === "update" && operation.moveTo ? await locate(operation.moveTo) : source;
    const common = {
      operation,
      sourcePath: operation.path,
      sourceAbsolute: source.absolute,
      destinationPath: operation.type === "update" && operation.moveTo ? operation.moveTo : operation.path,
      destinationAbsolute: destination.absolute,
    };
    if (operation.type === "add") {
      if (source.state.kind !== "missing") {
        throw new ToolArgumentError("EEXIST", `"${operation.path}" already exists`);
      }
      mutations.push({ ...common, newContent: operation.content });
      continue;
    }
    if (source.state.kind !== "file") {
      throw new ToolArgumentError("ENOENT", `"${operation.path}" is not an existing file`);
    }
    if (operation.type === "delete") {
      mutations.push(common);
      continue;
    }
    mutations.push({
      ...common,
      newContent:
        operation.chunks.length === 0
          ? source.state.content!
          : applyUpdateChunks(source.state.content!, operation.chunks, operation.path, repairs),
    });
  }
  return { mutations, before, repairs };
}

export interface DiffChangeOptions {
  analyzer?: TreeSitterAnalyzer;
  validateSyntax?: boolean;
}

/** The two calls a test makes on a tool, for a change written as a diff. */
export function diffChange(workspaceRoot: string, options: DiffChangeOptions = {}) {
  const analyzer = options.analyzer ?? new TreeSitterAnalyzer();
  return {
    execute: guardedExecute(
      async (args: Record<string, unknown>, context?: ToolExecutionContext): Promise<RawExecution> =>
        commitPlan(workspaceRoot, await planDiff(workspaceRoot, String(args.patch)), {
          tool: "edit_file",
          analyzer,
          validateSyntax: options.validateSyntax ?? true,
          ...(context?.signal ? { signal: context.signal } : {}),
        }),
    ),
    verify: (_args: Record<string, unknown>, raw: RawExecution): Promise<Verification> =>
      verifyPlan(workspaceRoot, raw, "edit_file"),
  };
}
