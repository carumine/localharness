/**
 * memory_save, memory_search and memory_forget: the model's hands on the
 * memory store.
 *
 * The founding rule holds here as everywhere: `execute` reports, `verify`
 * looks again. A save is verified by reading the record back and comparing
 * its text, a forget by finding nothing under that name. A search changes
 * nothing, and is verified as the store having answered — what it found is
 * what earlier sessions wrote, which the host can vouch for as stored, not
 * as true.
 */

import { createHash } from "node:crypto";
import type { RawExecution, ToolAdapter, Verification } from "@localharness/protocol";
import { guardedExecute, observe, requireString, ToolArgumentError } from "../common.js";
import { codebaseSearchTool } from "./codeIndexTool.js";
import type { SessionMemory } from "./memory.js";
import {
  MAX_MEMORY_BODY_CHARS,
  MAX_MEMORY_DESCRIPTION_CHARS,
  memoryName,
  type MemoryKind,
  type MemoryRecord,
} from "./store.js";

/** The kinds the model may save; "session" is the host's journal. */
const SAVED_KINDS = ["user", "feedback", "project", "reference"] as const;
const MAX_RESULTS = 10;
/** Characters of one record's text shown in a search result. */
const MAX_RESULT_BODY_CHARS = 2_000;

function digest(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function nameArgument(args: Record<string, unknown>): string {
  const name = memoryName(requireString(args, "name"));
  if (name === "") {
    throw new ToolArgumentError("INVALID_ARGS", "name must contain letters or digits");
  }
  return name;
}

function globalArgument(args: Record<string, unknown>, kind?: MemoryKind): boolean {
  const scope = args.scope;
  if (scope === undefined) return kind === "user";
  if (scope !== "workspace" && scope !== "global") {
    throw new ToolArgumentError("INVALID_ARGS", 'scope must be "workspace" or "global"');
  }
  return scope === "global";
}

function render(record: MemoryRecord): string {
  const body =
    record.body.length > MAX_RESULT_BODY_CHARS
      ? `${record.body.slice(0, MAX_RESULT_BODY_CHARS)}\n[... ${record.body.length - MAX_RESULT_BODY_CHARS} more characters]`
      : record.body;
  return [
    `## ${record.name} [${record.kind}, ${record.workspace === undefined ? "global" : "this workspace"}, updated ${record.updatedAt.slice(0, 10)}]`,
    record.description,
    "",
    body,
  ].join("\n");
}

export interface MemoryToolOptions {
  /**
   * Asked before a save or a forget: a message refuses the write. The hosts
   * refuse while the chat is not recorded; search and the code index stay.
   */
  writeRefusal?: () => string | undefined;
}

export function createMemoryTools(memory: SessionMemory, options: MemoryToolOptions = {}): ToolAdapter[] {
  return [
    memorySaveTool(memory, options),
    memorySearchTool(memory),
    memoryForgetTool(memory, options),
    // The code index rides with the memory (memory.codeIndex): one more way to
    // find things, offered only when the profile asked for it.
    ...(memory.codeIndex ? [codebaseSearchTool(memory.codeIndex.workspaceRoot, memory.codeIndex)] : []),
  ];
}

/** The refusal of a write while the chat is not recorded, as a tool result. */
function refusedWrite(options: MemoryToolOptions): RawExecution | undefined {
  const message = options.writeRefusal?.();
  if (message === undefined) return undefined;
  return {
    observations: [observe("system", message)],
    changedPaths: [],
    error: { code: "NOT_RECORDING", message },
  };
}

function memorySaveTool(memory: SessionMemory, options: MemoryToolOptions): ToolAdapter {
  return {
    spec: {
      name: "memory_save",
      description:
        "Save a memory that later sessions start with: it appears in their memory index and " +
        "memory_search finds it. Saving under an existing name replaces that memory, so update " +
        "rather than duplicate. kind: user (who the user is, their role and preferences), " +
        "feedback (how the user wants you to work, with the reason), project (decisions, goals and " +
        "constraints not recorded in the code), reference (where to find things outside the " +
        "workspace). scope: workspace (default) or global (every workspace; default for kind user). " +
        "Never save secrets or credentials.",
      parameters: {
        type: "object",
        required: ["name", "kind", "description", "content"],
        properties: {
          name: { type: "string", description: "Short kebab-case name, e.g. prefers-italian-commit-messages" },
          kind: { type: "string", enum: [...SAVED_KINDS] },
          description: {
            type: "string",
            description: `One line that says what the memory is about (max ${MAX_MEMORY_DESCRIPTION_CHARS} characters)`,
          },
          content: {
            type: "string",
            description: `The memory itself; for feedback and project, add why and how to apply it (max ${MAX_MEMORY_BODY_CHARS} characters)`,
          },
          scope: { type: "string", enum: ["workspace", "global"] },
        },
      },
      readonly: false,
      category: "memory",
    },
    execute: guardedExecute(async (args): Promise<RawExecution> => {
      const refused = refusedWrite(options);
      if (refused) return refused;
      const name = nameArgument(args);
      const kind = requireString(args, "kind") as MemoryKind;
      if (!(SAVED_KINDS as readonly string[]).includes(kind)) {
        throw new ToolArgumentError("INVALID_ARGS", `kind must be one of: ${SAVED_KINDS.join(", ")}`);
      }
      const description = requireString(args, "description").replace(/\s+/gu, " ").trim();
      const body = requireString(args, "content").trim();
      if (description === "" || body === "") {
        throw new ToolArgumentError("INVALID_ARGS", "description and content must not be empty");
      }
      if (description.length > MAX_MEMORY_DESCRIPTION_CHARS || body.length > MAX_MEMORY_BODY_CHARS) {
        throw new ToolArgumentError(
          "TOO_LONG",
          `description is limited to ${MAX_MEMORY_DESCRIPTION_CHARS} characters and content to ${MAX_MEMORY_BODY_CHARS}`,
        );
      }
      const global = globalArgument(args, kind);
      const saved = await memory.save({ name, kind, description, body, global });
      return {
        observations: [
          observe(
            "stdout",
            `${saved.created ? "saved" : "updated"} memory "${name}" (${kind}, ${global ? "global" : "this workspace"})`,
          ),
          ...(saved.note ? [observe("notice", saved.note)] : []),
        ],
        changedPaths: [],
        verificationHint: { name, global, sha256: digest(body) },
      };
    }),
    async verify(_args, raw): Promise<Verification> {
      const hint = raw.verificationHint as { name?: string; global?: boolean; sha256?: string } | undefined;
      if (!hint?.name) return { status: "failure", details: "nothing was saved" };
      const record = await memory.find(hint.name, hint.global === true);
      return record && digest(record.body) === hint.sha256
        ? { status: "success", details: `memory "${hint.name}" read back from the store with the saved text` }
        : { status: "failure", details: `memory "${hint.name}" is not in the store as saved` };
    },
  };
}

function memorySearchTool(memory: SessionMemory): ToolAdapter {
  return {
    spec: {
      name: "memory_search",
      description:
        "Search the memory of earlier sessions — saved memories and the journal of summaries " +
        "written when a conversation was compacted — for this workspace and the global ones. " +
        "Use it when the user refers to earlier work or a decision you do not see, or before " +
        "saving, to update an existing memory instead of adding a duplicate.",
      parameters: {
        type: "object",
        required: ["query"],
        properties: {
          query: { type: "string", description: "Words or a question to look for" },
          limit: { type: "integer", description: `How many results, 1-${MAX_RESULTS} (default 5)` },
        },
      },
      readonly: true,
      category: "memory",
    },
    execute: guardedExecute(async (args): Promise<RawExecution> => {
      const query = requireString(args, "query").trim();
      if (query === "") throw new ToolArgumentError("INVALID_ARGS", "query must not be empty");
      const limit =
        typeof args.limit === "number" && Number.isInteger(args.limit)
          ? Math.min(MAX_RESULTS, Math.max(1, args.limit))
          : 5;
      const result = await memory.search(query, limit);
      const header =
        result.records.length === 0
          ? `no memory matches "${query}"`
          : `${result.records.length} memories (${result.engine === "hybrid" ? "semantic and full-text" : "full-text"} search). ` +
            "Written in earlier sessions: check them against the workspace before relying on them.";
      return {
        observations: [
          observe("system", header),
          ...(result.note ? [observe("notice", result.note)] : []),
          ...(result.records.length > 0
            ? [observe("stdout", result.records.map(render).join("\n\n"))]
            : []),
        ],
        changedPaths: [],
      };
    }),
    async verify(): Promise<Verification> {
      return { status: "success", details: "the memory store answered the search" };
    },
  };
}

function memoryForgetTool(memory: SessionMemory, options: MemoryToolOptions): ToolAdapter {
  return {
    spec: {
      name: "memory_forget",
      description:
        "Remove a memory that turned out to be wrong or no longer applies, by its name. " +
        "scope: workspace (default) or global.",
      parameters: {
        type: "object",
        required: ["name"],
        properties: {
          name: { type: "string" },
          scope: { type: "string", enum: ["workspace", "global"] },
        },
      },
      readonly: false,
      category: "memory",
    },
    execute: guardedExecute(async (args): Promise<RawExecution> => {
      const refused = refusedWrite(options);
      if (refused) return refused;
      const name = nameArgument(args);
      const global = globalArgument(args);
      if (!(await memory.forget(name, global))) {
        const message = `no memory named "${name}" in the ${global ? "global" : "workspace"} scope`;
        return {
          observations: [observe("system", message)],
          changedPaths: [],
          error: { code: "NOT_FOUND", message },
        };
      }
      return {
        observations: [observe("stdout", `forgot memory "${name}"`)],
        changedPaths: [],
        verificationHint: { name, global },
      };
    }),
    async verify(_args, raw): Promise<Verification> {
      const hint = raw.verificationHint as { name?: string; global?: boolean } | undefined;
      if (!hint?.name) return { status: "failure", details: "nothing was forgotten" };
      return (await memory.find(hint.name, hint.global === true)) !== undefined
        ? { status: "failure", details: `memory "${hint.name}" is still in the store` }
        : { status: "success", details: `memory "${hint.name}" is no longer in the store` };
    },
  };
}
