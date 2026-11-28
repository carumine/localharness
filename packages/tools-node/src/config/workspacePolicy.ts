/**
 * Workspace Policy-as-Code. A localharness.policy.yaml can only make the host's
 * global tool policy stricter: a workspace denial wins, while an abstention
 * falls through to the configured allow/ask/deny decision.
 */

import { readFile, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import type { PolicyFn } from "@localharness/core";
import type {
  PolicyDecision,
  ToolCallRequest,
  ToolSpec,
} from "@localharness/protocol";
import { parse as parseYaml } from "yaml";
import {
  readUtf8FileBounded,
  resolveRealWithinWorkspace,
  resolveWithinWorkspace,
  statKind,
} from "../common.js";

export const WORKSPACE_POLICY_FILENAME = "localharness.policy.yaml";
const MAX_POLICY_BYTES = 64 * 1024;
const MAX_INSPECTED_FILE_BYTES = 2 * 1024 * 1024;
const MAX_RULES = 100;
const MAX_VALUES_PER_RULE = 50;
const STRUCTURED_FILE_TOOLS = new Set([
  "delete_file",
  "edit_file",
  "write_file",
]);

export class WorkspacePolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkspacePolicyError";
  }
}

interface CompiledRule {
  id: string;
  reason: string;
  paths?: RegExp[];
  contentContains?: string[];
}

interface FileCandidate {
  path: string;
  existingPath?: string;
  proposedContent?: string;
  inspectContent: boolean;
}

export interface WorkspacePolicy {
  readonly path: string;
  readonly ruleCount: number;
  readonly unstructuredTools: "deny" | "inherit";
  /**
   * Chat recording this workspace allows at most: `off` forbids writing its
   * chats, `ask` makes the host ask. Absent leaves the profile's choice. Like
   * the rules, it can only tighten.
   */
  readonly recording?: "off" | "ask";
  /** Return a denial, or abstain so the global host policy decides. */
  evaluate(
    request: ToolCallRequest,
    spec: ToolSpec | undefined,
  ): Promise<PolicyDecision | undefined>;
}

/**
 * Load the exact policy file at the workspace root. Absence disables this
 * layer; unreadable, oversized, malformed or invalid policy files stop host
 * startup so a typo can never silently weaken the requested restrictions.
 */
export async function loadWorkspacePolicy(
  workspaceRoot: string,
): Promise<WorkspacePolicy | undefined> {
  const policyPath = resolveWithinWorkspace(workspaceRoot, WORKSPACE_POLICY_FILENAME);
  let text: string;
  try {
    const physicalPath = await resolveRealWithinWorkspace(
      workspaceRoot,
      WORKSPACE_POLICY_FILENAME,
    );
    const info = await stat(physicalPath);
    if (!info.isFile()) {
      throw new WorkspacePolicyError(`${policyPath}: policy is not a regular file`);
    }
    if (info.size > MAX_POLICY_BYTES) {
      throw new WorkspacePolicyError(
        `${policyPath}: policy exceeds ${MAX_POLICY_BYTES} bytes`,
      );
    }
    text = await readFile(physicalPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    if (error instanceof WorkspacePolicyError) throw error;
    throw new WorkspacePolicyError(`${policyPath}: cannot read policy: ${String(error)}`);
  }
  return compilePolicy(text, policyPath, workspaceRoot);
}

/** Workspace restrictions run first and can never be overridden by fallback. */
export function withWorkspacePolicy(
  fallback: PolicyFn,
  workspacePolicy: WorkspacePolicy | undefined,
): PolicyFn {
  if (!workspacePolicy) return fallback;
  return async (request, spec) =>
    (await workspacePolicy.evaluate(request, spec)) ?? fallback(request, spec);
}

function compilePolicy(
  text: string,
  sourceName: string,
  workspaceRoot: string,
): WorkspacePolicy {
  if (text.includes("\0")) {
    throw new WorkspacePolicyError(`${sourceName}: policy contains NUL bytes`);
  }
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (error) {
    throw new WorkspacePolicyError(`${sourceName}: invalid YAML: ${String(error)}`);
  }
  const root = requireRecord(raw, sourceName);
  requireKnownKeys(root, ["version", "rules", "unstructuredTools", "recording"], sourceName);
  if (root.version !== 1) {
    throw new WorkspacePolicyError(`${sourceName}: "version" must be 1`);
  }
  if (!Array.isArray(root.rules) || root.rules.length > MAX_RULES) {
    throw new WorkspacePolicyError(
      `${sourceName}: "rules" must be an array with at most ${MAX_RULES} entries`,
    );
  }
  const unstructured = root.unstructuredTools ?? "deny";
  if (unstructured !== "deny" && unstructured !== "inherit") {
    throw new WorkspacePolicyError(
      `${sourceName}: "unstructuredTools" must be "deny" or "inherit"`,
    );
  }
  const recording = root.recording;
  if (recording !== undefined && recording !== "off" && recording !== "ask") {
    throw new WorkspacePolicyError(
      `${sourceName}: "recording" must be "off" or "ask" (a workspace can only restrict recording)`,
    );
  }
  const ids = new Set<string>();
  const rules = root.rules.map((entry, index) => {
    const where = `${sourceName}: rules[${index}]`;
    const rule = requireRecord(entry, where);
    requireKnownKeys(rule, ["id", "paths", "contentContains", "reason"], where);
    const id = requireBoundedString(rule.id, `${where}.id`, 80);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id)) {
      throw new WorkspacePolicyError(`${where}.id has invalid characters`);
    }
    if (ids.has(id)) throw new WorkspacePolicyError(`${where}.id is duplicated: ${id}`);
    ids.add(id);
    const paths = optionalStringArray(rule.paths, `${where}.paths`, true)?.map(
      (pattern) => compilePathPattern(pattern, `${where}.paths`),
    );
    const contentContains = optionalStringArray(
      rule.contentContains,
      `${where}.contentContains`,
      false,
    );
    if (!paths && !contentContains) {
      throw new WorkspacePolicyError(
        `${where} needs "paths" and/or "contentContains"`,
      );
    }
    const reason =
      rule.reason === undefined
        ? `workspace policy rule ${id}`
        : requireBoundedString(rule.reason, `${where}.reason`, 300);
    return { id, reason, paths, contentContains } satisfies CompiledRule;
  });

  return {
    path: sourceName,
    ruleCount: rules.length,
    unstructuredTools: unstructured,
    ...(recording === undefined ? {} : { recording }),
    async evaluate(request, spec) {
      // The readonly fast-path answers one question only: can this call
      // violate a path or content rule? A tool that cannot touch the
      // workspace cannot. But "readonly" describes the WORKSPACE, and MCP
      // and network tools act outside it — an external server, a remote
      // origin. Letting their own readonly claim skip this evaluation would
      // silently void `unstructuredTools: deny` for exactly the tools a
      // locked-down workspace most wants denied, so the exemption is
      // withheld here structurally rather than left to each adapter to
      // remember.
      const escapesWorkspace =
        spec?.category === "mcp" || spec?.category === "network" || spec?.category === "browser";
      if (spec?.readonly && !escapesWorkspace) return undefined;
      if (!STRUCTURED_FILE_TOOLS.has(request.name)) {
        return unstructured === "deny"
          ? deny(
              `workspace policy: ${request.name} has effects that cannot be statically inspected`,
            )
          : undefined;
      }
      let candidates: FileCandidate[];
      try {
        candidates = await extractCandidates(workspaceRoot, request);
      } catch (error) {
        return deny(`workspace policy could not validate ${request.name}: ${String(error)}`);
      }
      for (const candidate of candidates) {
        if (isPolicyFile(candidate.path)) {
          return deny(`workspace policy file ${WORKSPACE_POLICY_FILENAME} is protected`);
        }
        for (const rule of rules) {
          const pathMatches =
            !rule.paths || rule.paths.some((pattern) => pattern.test(candidate.path));
          if (!pathMatches) continue;
          if (!rule.contentContains) return deny(rule.reason);
          let contents: string[];
          try {
            contents = await candidateContents(workspaceRoot, candidate);
          } catch (error) {
            return deny(
              `workspace policy cannot safely inspect ${candidate.path}: ${String(error)}`,
            );
          }
          if (
            contents.some((content) =>
              rule.contentContains!.some((marker) => content.includes(marker)),
            )
          ) {
            return deny(rule.reason);
          }
        }
      }
      return undefined;
    },
  };
}

function deny(reason: string): PolicyDecision {
  return { ruling: "denied", reason };
}

function requireRecord(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new WorkspacePolicyError(`${where}: expected a mapping`);
  }
  return value as Record<string, unknown>;
}

function requireKnownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  where: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new WorkspacePolicyError(`${where}: unknown key "${key}"`);
    }
  }
}

function requireBoundedString(value: unknown, where: string, max: number): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > max) {
    throw new WorkspacePolicyError(
      `${where} must be a non-empty string of at most ${max} characters`,
    );
  }
  return value;
}

function optionalStringArray(
  value: unknown,
  where: string,
  pathValues: boolean,
): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_VALUES_PER_RULE) {
    throw new WorkspacePolicyError(
      `${where} must be an array of 1..${MAX_VALUES_PER_RULE} strings`,
    );
  }
  const values = value.map((entry, index) =>
    requireBoundedString(entry, `${where}[${index}]`, pathValues ? 256 : 1_024),
  );
  if (new Set(values).size !== values.length) {
    throw new WorkspacePolicyError(`${where} contains duplicate values`);
  }
  return values;
}

/** Compile a small, root-anchored glob language: *, ** and ?. */
function compilePathPattern(input: string, where: string): RegExp {
  let pattern = input.startsWith("/") ? input.slice(1) : input;
  if (
    pattern === "" ||
    pattern.includes("\\") ||
    pattern.includes("\0") ||
    pattern.split("/").includes("..") ||
    isAbsolute(pattern)
  ) {
    throw new WorkspacePolicyError(`${where}: unsafe path pattern "${input}"`);
  }
  pattern = pattern.replace(/^\.\//, "").replace(/\/{2,}/g, "/");
  let source = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!;
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        index += 1;
        if (pattern[index + 1] === "/") {
          index += 1;
          source += "(?:.*/)?";
        } else {
          source += ".*";
        }
      } else {
        source += "[^/]*";
      }
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
    }
  }
  return new RegExp(`${source}$`);
}

async function extractCandidates(
  workspaceRoot: string,
  request: ToolCallRequest,
): Promise<FileCandidate[]> {
  const args = request.arguments;
  const candidate = async (
    value: unknown,
    options: Omit<FileCandidate, "path">,
  ): Promise<FileCandidate> => {
    if (typeof value !== "string" || value.trim() === "") {
      throw new WorkspacePolicyError("file path must be a non-empty string");
    }
    await resolveRealWithinWorkspace(workspaceRoot, value);
    const absolute = resolveWithinWorkspace(workspaceRoot, value);
    const normalized = relative(resolve(workspaceRoot), absolute).replaceAll("\\", "/");
    return { path: normalized === "" ? "." : normalized, ...options };
  };
  switch (request.name) {
    // One path each. What is there now is inspected as well as what is
    // proposed: a rule that protects files carrying a marker must hold
    // against a rewrite that would remove the marker along with the file.
    case "write_file":
      return [
        await candidate(args.path, {
          existingPath: requireArgumentString(args.path, "path"),
          proposedContent: requireArgumentString(args.content, "content"),
          inspectContent: true,
        }),
      ];
    case "edit_file":
      return [
        await candidate(args.path, {
          existingPath: requireArgumentString(args.path, "path"),
          proposedContent: requireArgumentString(args.new_string, "new_string"),
          inspectContent: true,
        }),
      ];
    case "delete_file":
      return [
        await candidate(args.path, {
          existingPath: requireArgumentString(args.path, "path"),
          inspectContent: true,
        }),
      ];
    default:
      throw new WorkspacePolicyError("unsupported structured tool");
  }
}

function requireArgumentString(value: unknown, name: string): string {
  if (typeof value !== "string") {
    throw new WorkspacePolicyError(`argument "${name}" must be a string`);
  }
  return value;
}

async function candidateContents(
  workspaceRoot: string,
  candidate: FileCandidate,
): Promise<string[]> {
  const contents: string[] = [];
  if (candidate.inspectContent && candidate.existingPath) {
    const absolute = await resolveRealWithinWorkspace(
      workspaceRoot,
      candidate.existingPath,
    );
    const kind = await statKind(absolute);
    if (kind === "file") {
      const existing = await readUtf8FileBounded(absolute, MAX_INSPECTED_FILE_BYTES);
      if (existing.includes("\0")) throw new WorkspacePolicyError("file is binary-looking");
      contents.push(existing);
    } else if (kind !== "missing") {
      throw new WorkspacePolicyError(`expected a file, found ${kind}`);
    }
  }
  if (candidate.proposedContent !== undefined) contents.push(candidate.proposedContent);
  return contents;
}

function isPolicyFile(path: string): boolean {
  return process.platform === "win32"
    ? path.toLowerCase() === WORKSPACE_POLICY_FILENAME.toLowerCase()
    : path === WORKSPACE_POLICY_FILENAME;
}
