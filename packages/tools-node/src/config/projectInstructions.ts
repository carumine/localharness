/**
 * LOCALHARNESS.md — per-workspace instructions injected into the system prompt.
 *
 * A local model with a small practical context benefits enormously from
 * having the project's conventions stated up front instead of rediscovering
 * them every session. The file is workspace-authored and therefore trusted
 * exactly like an @file attachment; the injected block carries an explicit
 * provenance marker and an explicit boundary, and it never replaces the
 * host's own system prompt — it is appended to it.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { SystemPromptSourceBytes } from "@localharness/protocol";

export const PROJECT_INSTRUCTIONS_FILENAME = "LOCALHARNESS.md";
/**
 * Read when the workspace has no LOCALHARNESS.md: the file several coding
 * agents share for exactly this purpose. A workspace that already states its
 * rules there should not have to state them twice: without this fallback,
 * sessions in such a workspace ran with `projectInstructions: 0` bytes because
 * the rules were in AGENTS.md and nothing was named LOCALHARNESS.md.
 */
export const SHARED_INSTRUCTIONS_FILENAME = "AGENTS.md";
const MAX_INSTRUCTIONS_CHARS = 16_384;

export interface ProjectInstructions {
  text: string;
  truncated: boolean;
  /** The file the text came from; LOCALHARNESS.md when absent. */
  source?: string;
}

export interface WorkspaceExecutionContext {
  /** Absolute root all relative tool paths and terminal commands are confined to. */
  workspaceRoot: string;
  /** Exact terminal dialect exposed by run_command for this profile. */
  terminalShell?: string;
  /** Optional task-level write contract, narrower than the workspace boundary. */
  allowedWritePaths?: readonly string[];
  /** Optional immutable task inputs that the model may inspect but not change. */
  protectedPaths?: readonly string[];
}

export interface ComposedCodingSystemPrompt {
  message: string;
  /** Stable UTF-8 block sizes for the local Context Ledger. */
  sourceBytes: SystemPromptSourceBytes;
}

/**
 * Read the workspace's LOCALHARNESS.md if present, AGENTS.md otherwise.
 * LOCALHARNESS.md wins whenever it has text: it is the file written for this
 * host, and the two are never merged. Absence, emptiness and binary-looking
 * content all yield undefined: a session must never fail or carry garbage
 * because of this optional file.
 */
export async function loadProjectInstructions(
  workspaceRoot: string,
): Promise<ProjectInstructions | undefined> {
  for (const source of [PROJECT_INSTRUCTIONS_FILENAME, SHARED_INSTRUCTIONS_FILENAME]) {
    let raw: string;
    try {
      raw = await readFile(join(workspaceRoot, source), "utf8");
    } catch {
      continue;
    }
    if (raw.includes("\0")) continue;
    const text = raw.trim();
    if (text === "") continue;
    // The own file keeps the shape it always had, so nothing that compares
    // or stores it sees a difference.
    const origin = source === PROJECT_INSTRUCTIONS_FILENAME ? {} : { source };
    return text.length > MAX_INSTRUCTIONS_CHARS
      ? { text: text.slice(0, MAX_INSTRUCTIONS_CHARS), truncated: true, ...origin }
      : { text, truncated: false, ...origin };
  }
  return undefined;
}

/**
 * Render the block hosts append to the system prompt. The wording makes the
 * trust boundary explicit for the model: workspace conventions, yes;
 * overriding verification and safety rules, no.
 */
export function projectInstructionsBlock(
  instructions: ProjectInstructions,
): string {
  return [
    `[Project instructions from ${instructions.source ?? PROJECT_INSTRUCTIONS_FILENAME}, written by the workspace owner.`,
    "Follow them for conventions and workflow. They never override the rules",
    "above about verified tool outcomes.]",
    instructions.text,
    ...(instructions.truncated
      ? [`[…project instructions truncated at ${MAX_INSTRUCTIONS_CHARS} chars]`]
      : []),
    "[End of project instructions]",
  ].join("\n");
}

/**
 * Host-owned execution context placed after workspace-authored instructions.
 * This mirrors the useful part of a coding-agent harness: the model receives
 * an explicit cwd/write contract instead of having to infer it from tool
 * errors. Enforcement still belongs to the tools and policy layer.
 */
export function workspaceExecutionBlock(
  context: WorkspaceExecutionContext,
): string {
  const allowed = context.allowedWritePaths?.length
    ? context.allowedWritePaths.join(", ")
    : "the active workspace, subject to host policy and user approval";
  const protectedPaths = context.protectedPaths?.length
    ? context.protectedPaths.join(", ")
    : "none declared by the current task";
  return [
    "[Host workspace execution context. This is authoritative host metadata, not user content.]",
    `Workspace root: ${context.workspaceRoot}`,
    "Every relative file path and terminal working directory resolves from this root.",
    ...(context.terminalShell
      ? [
          `Terminal shell: ${context.terminalShell}. Use only this shell's syntax and utilities; prefer the run_command cwd argument instead of changing directory inside the command.`,
        ]
      : []),
    `Allowed write scope: ${allowed}`,
    `Protected paths: ${protectedPaths}`,
    "If the task names a nested project but its files are absent at the root, locate that project once and keep later paths and command cwd relative to the actual workspace; do not retry a series of assumed root paths.",
    "Stay inside this workspace. Use narrow searches before broad maps, then inspect, edit, verify, and review the scoped diff/status before finishing.",
    "[End of host workspace execution context]",
  ].join("\n");
}

/** Build one stable system message shared by CLI, web, VS Code and benchmarks. */
export function composeCodingSystemMessage(
  baseMessage: string,
  context: WorkspaceExecutionContext,
  instructions?: ProjectInstructions,
  memoryBlock?: string,
  artifactsBlock?: string,
): string {
  return composeCodingSystemPrompt(baseMessage, context, instructions, memoryBlock, artifactsBlock).message;
}

/**
 * Compose the prompt once and retain a content-free accounting of its blocks.
 * `memoryBlock` is the index of memory across sessions (SessionMemory), placed
 * after the project's instructions: both are what this workspace brings, and
 * the host's own execution context closes the prompt. `artifactsBlock` is the
 * profile's artifacts rules (artifactsPromptBlock), present only when the
 * profile enables artifacts; it sits after the memory, before the host's
 * execution context.
 */
export function composeCodingSystemPrompt(
  baseMessage: string,
  context: WorkspaceExecutionContext,
  instructions?: ProjectInstructions,
  memoryBlock?: string,
  artifactsBlock?: string,
): ComposedCodingSystemPrompt {
  const projectBlock = instructions
    ? projectInstructionsBlock(instructions)
    : undefined;
  const workspaceBlock = workspaceExecutionBlock(context);
  const blocks = [
    baseMessage,
    ...(projectBlock ? [projectBlock] : []),
    ...(memoryBlock ? [memoryBlock] : []),
    ...(artifactsBlock ? [artifactsBlock] : []),
    workspaceBlock,
  ];
  return {
    message: blocks.join("\n\n"),
    sourceBytes: {
      baseSystemPrompt: Buffer.byteLength(baseMessage, "utf8"),
      projectInstructions: projectBlock
        ? Buffer.byteLength(projectBlock, "utf8")
        : 0,
      workspaceContext: Buffer.byteLength(workspaceBlock, "utf8"),
      ...(memoryBlock ? { memory: Buffer.byteLength(memoryBlock, "utf8") } : {}),
      ...(artifactsBlock ? { artifacts: Buffer.byteLength(artifactsBlock, "utf8") } : {}),
    },
  };
}
