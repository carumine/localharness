/**
 * Memory across sessions, as one session sees it: a backend narrowed to a
 * workspace, and the three things a session does with it — show an index in
 * the system prompt, answer searches, and keep a journal of the summaries its
 * compactions wrote.
 *
 * The idea is Claude Code's memory files: a short index always in view, the
 * details fetched when they matter, and the model itself deciding what is
 * worth keeping. The index is what survives a compaction, because the system
 * prompt is composed again at every one. Memories are meant to describe the
 * current state of things — saving under the same name replaces — and the
 * index says so to the model.
 *
 * The backend (backend.ts) is the SQLite file of this machine: each device
 * keeps its own memory. The index is a snapshot refreshed after every change,
 * so composing the prompt stays synchronous while the backend is async.
 */

import { dirname, join } from "node:path";
import type { MemoryConfig } from "@localharness/core";
import { globalConfigPath } from "../config/globalConfig.js";
import { LocalMemoryBackend, type MemoryBackend, type MemorySearchResult } from "./backend.js";
import { CodeIndex, codeIndexPath } from "./codeIndex.js";
import { httpEmbedder, type Embedder } from "./embeddings.js";
import type { StorageKeys } from "../storage/keyring.js";
import {
  MAX_MEMORY_BODY_CHARS,
  MemoryStore,
  memoryName,
  workspaceKey,
  type MemoryInput,
  type MemoryKind,
  type MemoryRecord,
} from "./store.js";

export type { MemorySearchResult } from "./backend.js";

/** Where a profile's store lives: its own path, or beside the global config. */
export function memoryDatabasePath(config: MemoryConfig, env: NodeJS.ProcessEnv = process.env): string {
  return config.path ?? join(dirname(globalConfigPath(env)), "memory.db");
}

/** Open the profile's store on this machine. Throws MemoryUnavailableError. */
/**
 * How a session's memory meets the disk: `keys` encrypts the store and the
 * code index at rest; `ephemeral` (a chat that is not recorded, without
 * encryption) creates no store file and keeps the code index in memory.
 */
export interface MemoryOpenOptions {
  keys?: StorageKeys;
  ephemeral?: boolean;
}

export async function openMemoryBackend(
  config: MemoryConfig,
  env: NodeJS.ProcessEnv = process.env,
  options: MemoryOpenOptions = {},
): Promise<MemoryBackend> {
  const path = memoryDatabasePath(config, env);
  const store = await MemoryStore.open(path, options);
  return new LocalMemoryBackend(
    store,
    MemoryStore.fileFor(path, options),
    config.embeddings ? httpEmbedder(config.embeddings, env) : undefined,
  );
}

/** The order the index lists kinds in: how to work first, then what is known. */
const INDEX_ORDER: readonly MemoryKind[] = ["user", "feedback", "project", "reference"];
const INDEX_LIMIT = 500;

export class SessionMemory {
  private readonly backend: MemoryBackend;
  private readonly workspace: string;
  private index: MemoryRecord[] = [];
  /** The workspace's code index, when the profile asks for one (`memory.codeIndex`). */
  codeIndex?: CodeIndex;

  /**
   * A backend, or — for the local case and the tests — a store with its
   * optional embedder. `workspaceRoot` is the workspace path, the scope of
   * workspace memories.
   */
  constructor(backendOrStore: MemoryBackend | MemoryStore, workspaceRoot: string, embedder?: Embedder) {
    this.backend =
      backendOrStore instanceof MemoryStore
        ? new LocalMemoryBackend(backendOrStore, "(store)", embedder)
        : backendOrStore;
    this.workspace = workspaceKey(workspaceRoot);
  }

  /** Open the profile's memory for one workspace; throws MemoryUnavailableError. */
  static async open(
    config: MemoryConfig,
    workspaceRoot: string,
    env: NodeJS.ProcessEnv = process.env,
    options: MemoryOpenOptions = {},
  ): Promise<SessionMemory> {
    const backend = await openMemoryBackend(config, env, options);
    const memory = new SessionMemory(backend, workspaceRoot);
    await memory.refreshIndex();
    if (config.codeIndex) {
      // Beside the memory file, one database per workspace.
      memory.codeIndex = await CodeIndex.open(
        codeIndexPath(dirname(memoryDatabasePath(config, env)), workspaceKey(workspaceRoot)),
        workspaceRoot,
        config.embeddings ? httpEmbedder(config.embeddings, env) : undefined,
        options.keys ? { keys: options.keys } : options.ephemeral ? { inMemory: true } : {},
      );
    }
    return memory;
  }

  get semantic(): boolean {
    return this.backend.semantic;
  }

  get location(): string {
    return this.backend.location;
  }

  /** Save one memory; `global` stores it for every workspace. */
  async save(
    input: Omit<MemoryInput, "workspace"> & { global?: boolean },
  ): Promise<{ record: MemoryRecord; created: boolean; note?: string }> {
    const saved = await this.backend.save({
      name: input.name,
      kind: input.kind,
      description: input.description,
      body: input.body,
      ...(input.global ? {} : { workspace: this.workspace }),
    });
    if (input.kind !== "session") await this.refreshIndex();
    return saved;
  }

  /** By name: the workspace's own before a global one, or exactly in one scope. */
  async find(name: string, global?: boolean): Promise<MemoryRecord | undefined> {
    if (global === undefined) return this.backend.find(name, this.workspace, false);
    return this.backend.find(name, global ? undefined : this.workspace, true);
  }

  /** Forget a memory of this workspace, or the global one of that name. */
  async forget(name: string, global = false): Promise<boolean> {
    const forgotten = await this.backend.forget(name, global ? undefined : this.workspace);
    if (forgotten) await this.refreshIndex();
    return forgotten;
  }

  /** Search the workspace's memories and the global ones (see backend.ts). */
  async search(query: string, limit = 5): Promise<MemorySearchResult> {
    return this.backend.search(query, this.workspace, limit);
  }

  /** Read the index again from the backend; the prompt block renders this snapshot. */
  async refreshIndex(): Promise<void> {
    const records = await this.backend.list(this.workspace, { kinds: INDEX_ORDER, limit: INDEX_LIMIT });
    this.index = records.sort((a, b) => INDEX_ORDER.indexOf(a.kind) - INDEX_ORDER.indexOf(b.kind));
  }

  /**
   * The block placed in the system prompt: what memory is, how to use it,
   * and an index of what is in it, bounded by `maxChars`. Journal entries are
   * never listed — there are many and they are found by search.
   */
  promptBlock(maxChars: number): string {
    const records = this.index;
    const lines: string[] = [];
    let used = 0;
    for (const record of records) {
      const line = `- [${record.kind}${record.workspace === undefined ? ", global" : ""}] ${record.name}: ${record.description}`;
      if (used + line.length + 1 > maxChars) break;
      lines.push(line);
      used += line.length + 1;
    }
    const unlisted = records.length - lines.length;
    return [
      "[Memory from earlier sessions, kept by LocalHarness. It is what you or the user chose to",
      "remember; it can be out of date, so check a remembered fact against the workspace before",
      "relying on it, and correct or forget a memory that turned out wrong. Memories describe the",
      "CURRENT state of things, not a history: when a fact changes, memory_save it again under the",
      "same name (that replaces it) instead of adding a new one. memory_search finds the details",
      "and the journal of earlier sessions; memory_save keeps what will matter in a later session:",
      "who the user is and how they want to work, decisions and their reasons, the state of the",
      "projects and machines the user works on, facts not written anywhere in the repository. Do",
      "not save what the code or the git history already records, or what matters only for this",
      "conversation.]",
      lines.length > 0 ? lines.join("\n") : "(nothing saved yet)",
      ...(unlisted > 0 ? [`(${unlisted} more not listed: memory_search finds them)`] : []),
      "[End of memory]",
    ].join("\n");
  }

  /**
   * Keep the summary a compaction or handoff wrote, as a journal entry of
   * this workspace: the long-term record of a session that is otherwise only
   * in its transcript.
   */
  async journal(summary: string, when = new Date()): Promise<MemoryRecord | undefined> {
    const body = summary.trim();
    if (body === "") return undefined;
    const goal = /(?:^|\n)[ \t#>*_-]*(?:Goal|Obiettivo)[ \t*_]*:\s*(.+)/iu.exec(body)?.[1];
    const stamp = when.toISOString();
    const saved = await this.save({
      name: memoryName(`session-${stamp}`),
      kind: "session",
      description: clip((goal ?? body.split("\n")[0] ?? "").trim(), 200) || `session of ${stamp}`,
      body: clip(body, MAX_MEMORY_BODY_CHARS),
    });
    return saved.record;
  }

  close(): void {
    this.codeIndex?.close();
    this.backend.close();
  }
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
