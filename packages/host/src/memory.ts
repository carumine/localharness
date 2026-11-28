/**
 * Memory across sessions and the system prompt that carries it (with the
 * artifacts rules when the profile enables them), wired the same way in every
 * host.
 *
 * Two things a host would otherwise repeat. Opening the store follows the
 * active profile — a switch to a profile with another store, or none, has to
 * close one and open the other — and a store that cannot open must cost the
 * session its memory, never the session itself. And the system prompt has to
 * be composable again: at every handoff or compaction the orchestrator asks
 * for it, so the project's instructions and the memory saved during the
 * session reach the fresh context, as Claude Code reloads CLAUDE.md and its
 * memory after /compact.
 */

import type { LocalHarnessConfig, OrchestratorOptions } from "@localharness/core";
import {
  artifactsPromptBlock,
  browserPromptBlock,
  secretNamesSync,
  composeCodingSystemPrompt,
  memoryDatabasePath,
  SessionMemory,
  type MemoryOpenOptions,
  type ProjectInstructions,
  type WorkspaceExecutionContext,
} from "@localharness/tools-node";

export interface OpenedMemory {
  /** Absent when the profile has no memory, or it could not be opened. */
  memory?: SessionMemory;
  /** Why a profile that asked for memory runs without it. */
  problem?: string;
}

/** The store of the active profile, reopened only when the profile's store changes. */
export class HostMemory {
  private current: { path: string; workspaceRoot: string; memory: SessionMemory } | undefined;

  /**
   * @param options `keys` when storage is encrypted (the store and the code
   * index are then encrypted at rest); `ephemeral` when chats are not recorded
   * and not encrypted (no store file is created, the index stays in memory).
   */
  async open(
    config: LocalHarnessConfig,
    workspaceRoot: string,
    env: NodeJS.ProcessEnv = process.env,
    options: MemoryOpenOptions = {},
  ): Promise<OpenedMemory> {
    if (!config.memory) {
      this.close();
      return {};
    }
    if (config.storage?.encryption === "required" && !options.keys) {
      // Never a plain store under a profile that requires encryption.
      this.close();
      return { problem: "memory unavailable: storage encryption is required and the key is not unlocked" };
    }
    const base = memoryDatabasePath(config.memory, env);
    const path = `${base}${options.keys ? ".enc" : ""}${options.ephemeral ? "#ephemeral" : ""}`;
    if (this.current?.path === path && this.current.workspaceRoot === workspaceRoot) {
      return { memory: this.current.memory };
    }
    this.close();
    try {
      const memory = await SessionMemory.open(config.memory, workspaceRoot, env, options);
      this.current = { path, workspaceRoot, memory };
      return { memory };
    } catch (error) {
      return { problem: `memory unavailable: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  close(): void {
    try {
      this.current?.memory.close();
    } catch {
      // Already closed: nothing left to release.
    }
    this.current = undefined;
  }
}

/**
 * How the session's memory meets the disk, from its storage: encrypted with
 * the unlocked keys, or — when chats are not recorded and nothing is
 * encrypted — without creating a store file and with the code index in memory.
 */
export function memoryOpenOptions(
  storage: { encrypted: boolean; recording: { mode: string } },
  keys: MemoryOpenOptions["keys"],
): MemoryOpenOptions {
  if (keys) return { keys };
  return storage.recording.mode === "on" ? {} : { ephemeral: true };
}

export interface SessionPromptInput {
  config: LocalHarnessConfig;
  context: WorkspaceExecutionContext;
  /** LOCALHARNESS.md as loaded when the session started. */
  instructions?: ProjectInstructions;
  /** How to read it again at a compaction; absent, the startup copy is kept. */
  loadInstructions?: () => Promise<ProjectInstructions | undefined>;
  memory?: SessionMemory;
  /**
   * Whether the chat is recorded. A compaction summary reaches the memory's
   * journal only while it is; absent means recorded.
   */
  recording?: () => boolean;
  /**
   * The shared work history's startup block (`history.inject`), placed
   * after the memory index. Fetched once by the host; kept at a compaction.
   */
  historyBlock?: string;
  /** Called with every compaction or handoff summary (the shared history's entries). */
  onSummary?: (summary: string) => Promise<unknown>;
  /**
   * Whether this chat offers the browser tools (the host has a session
   * manager for the profile). The browser block goes in only then, so the
   * prompt never names tools the catalogue does not have.
   */
  browserTools?: boolean;
}

/**
 * The system prompt options of one orchestrator: the prompt itself, its
 * block sizes, and the two hooks a handoff or compaction calls — compose the
 * prompt again, and keep the summary in the memory's journal.
 */
/** The opt-in tool blocks, joined; undefined when there are none. */
export function optInBlocks(...blocks: Array<string | undefined>): string | undefined {
  const present = blocks.filter((block): block is string => block !== undefined && block.trim() !== "");
  return present.length === 0 ? undefined : present.join("\n\n");
}

export function sessionPromptOptions(
  input: SessionPromptInput,
): Pick<
  OrchestratorOptions,
  "systemMessage" | "systemPromptSourceBytes" | "refreshSystemPrompt" | "onContextSummary"
> {
  const { config, context, memory } = input;
  const memoryBlock = () => {
    const blocks = [
      memory && config.memory ? memory.promptBlock(config.memory.maxIndexChars) : undefined,
      input.historyBlock,
    ].filter((block): block is string => block !== undefined && block.trim() !== "");
    return blocks.length > 0 ? blocks.join("\n\n") : undefined;
  };
  // Only with artifacts enabled, like the artifact_publish tool itself; the
  // browser block only where the browser tools are offered. Both are the
  // profile's opt-in tool rules and share the slot after the memory.
  const artifactsBlock = optInBlocks(
    artifactsPromptBlock(config.artifacts),
    input.browserTools ? browserPromptBlock(config.browser, secretNamesSync(config.browser?.secretsFile)) : undefined,
  );
  const initial = composeCodingSystemPrompt(
    config.systemMessage,
    context,
    input.instructions,
    memoryBlock(),
    artifactsBlock,
  );
  return {
    systemMessage: initial.message,
    systemPromptSourceBytes: initial.sourceBytes,
    refreshSystemPrompt: async () => {
      const instructions = input.loadInstructions
        ? await input.loadInstructions()
        : input.instructions;
      // The index may have changed since the session started (this session's
      // saves, or another app's on this machine): read it again before composing.
      await memory?.refreshIndex().catch(() => undefined);
      const composed = composeCodingSystemPrompt(
        config.systemMessage,
        context,
        instructions,
        memoryBlock(),
        artifactsBlock,
      );
      return { message: composed.message, sourceBytes: composed.sourceBytes };
    },
    ...(memory || input.onSummary
      ? {
          onContextSummary: async (summary: string) => {
            if (input.onSummary) await input.onSummary(summary).catch(() => undefined);
            if (!memory) return;
            if (input.recording && !input.recording()) return;
            await memory.journal(summary);
          },
        }
      : {}),
  };
}
