/**
 * codebase_search: a conceptual question over the whole workspace, answered
 * by the code index (codeIndex.ts). Read-only. The results are pointers —
 * file, lines, a preview — and `verify` checks that the files pointed at are
 * the files that were indexed (same hash now); whether the code does what the
 * model hopes is for `read_file` to show.
 */

import { join } from "node:path";
import type { RawExecution, ToolAdapter, Verification } from "@localharness/protocol";
import { guardedExecute, observe, requireString, ToolArgumentError } from "../common.js";
import { hashFile, type CodeIndex } from "./codeIndex.js";

const MAX_QUERY_CHARS = 300;
const MAX_RESULTS = 10;

export interface CodebaseSearchToolOptions {
  /** Refresh the index before searching (default true): a few ms when nothing changed. */
  refresh?: boolean;
}

export function codebaseSearchTool(workspaceRoot: string, index: CodeIndex, options: CodebaseSearchToolOptions = {}): ToolAdapter {
  return {
    spec: {
      name: "codebase_search",
      description:
        "Find WHERE in this repository something is done, from a description rather than exact words: " +
        "\"where are tool calls admitted by policy\", \"the code that writes the transcript\". It searches an " +
        "index of the whole workspace (full text over identifiers, and by meaning when embeddings are " +
        "configured) and returns the best chunk per file with its lines. Use search_text when you know the " +
        "exact text; use this when you do not. Results are pointers: read the file before relying on it.",
      parameters: {
        type: "object",
        required: ["query"],
        properties: {
          query: { type: "string", description: "What you are looking for, in a few words or a sentence." },
          limit: { type: "integer", minimum: 1, maximum: MAX_RESULTS, description: "How many files (default 5)." },
        },
        additionalProperties: false,
      },
      readonly: true,
    },
    execute: guardedExecute(async (args, context): Promise<RawExecution> => {
      const query = requireString(args, "query").trim();
      if (query === "") throw new ToolArgumentError("INVALID_ARGS", "query must not be empty");
      if (query.length > MAX_QUERY_CHARS) throw new ToolArgumentError("INVALID_ARGS", `query is limited to ${MAX_QUERY_CHARS} characters`);
      const limit = Math.min(Math.max(Number(args.limit) || 5, 1), MAX_RESULTS);
      let refreshed = "";
      if (options.refresh !== false) {
        const report = await index.refresh({ ...(context?.signal ? { signal: context.signal } : {}) });
        if (report.filesIndexed > 0 || report.filesRemoved > 0) {
          refreshed = ` (index refreshed: ${report.filesIndexed} files re-read, ${report.filesRemoved} removed, ${report.elapsedMs} ms)`;
        }
      }
      const result = await index.search(query, limit);
      const hits = result.hits.map((hit) => ({ ...hit, fileHash: index.fileHash(hit.path) ?? "" }));
      const stats = index.stats();
      const header =
        `${hits.length} result${hits.length === 1 ? "" : "s"} from the code index ` +
        `(${stats.files} files, ${stats.chunks} chunks, ${result.engine})${refreshed}.` +
        (result.note ? ` ${result.note}.` : "") +
        " Pointers, not facts: read_file before you rely on a result.";
      const body = hits
        .map((hit, i) => `${i + 1}. ${hit.path}:${hit.startLine}-${hit.endLine}\n${indent(hit.preview)}`)
        .join("\n\n");
      return {
        observations: [observe("stdout", hits.length === 0 ? `${header}\n(no match)` : `${header}\n\n${body}`)],
        changedPaths: [],
        verificationHint: { searched: true, files: hits.map((hit) => ({ path: hit.path, hash: hit.fileHash })) },
      };
    }),
    async verify(_args, raw): Promise<Verification> {
      const hint = raw.verificationHint as { searched?: boolean; files?: { path: string; hash: string }[] } | undefined;
      if (hint?.searched !== true) return { status: "failure", details: "no search completed" };
      const changed: string[] = [];
      for (const file of hint.files ?? []) {
        const now = await hashFile(join(workspaceRoot, file.path));
        if (now !== file.hash) changed.push(file.path);
      }
      return changed.length === 0
        ? { status: "success", details: `index read; the ${hint.files?.length ?? 0} files pointed at are unchanged since they were indexed` }
        : { status: "failure", details: `index read, but these files changed since they were indexed: ${changed.join(", ")}` };
    },
  };
}

function indent(text: string): string {
  return text
    .split("\n")
    .map((line) => `    ${line}`)
    .join("\n");
}
