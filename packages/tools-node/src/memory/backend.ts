/**
 * Where a memory lives: the seam between a session and its store.
 *
 * `LocalMemoryBackend` is the SQLite file on this machine (store.ts). Search
 * is always full text; each device keeps its own memory. The seam is
 * asynchronous so the session (memory.ts) does not depend on how the store
 * answers, and so tests can stand in for it.
 */

import {
  type MemoryInput,
  type MemoryKind,
  type MemoryRecord,
  type MemoryStore,
} from "./store.js";

export interface MemorySearchResult {
  records: MemoryRecord[];
  /** The ranking engine; memory search currently uses SQLite full text. */
  engine: "fulltext";
}

export interface MemoryBackend {
  /** Where the memory is, for banners and diagnostics: a path or a URL, never a secret. */
  readonly location: string;
  save(input: MemoryInput): Promise<{ record: MemoryRecord; created: boolean }>;
  /** Exact scope when `exact`; otherwise the workspace's own before the global one. */
  find(name: string, workspace: string | undefined, exact: boolean): Promise<MemoryRecord | undefined>;
  forget(name: string, workspace: string | undefined): Promise<boolean>;
  /** The workspace's memories and the global ones, most recently updated first. */
  list(workspace: string, options?: { kinds?: readonly MemoryKind[]; limit?: number }): Promise<MemoryRecord[]>;
  search(query: string, workspace: string, limit: number): Promise<MemorySearchResult>;
  close(): void;
}

/** Records fetched before the requested result limit is applied. */
const CANDIDATES = 20;

export class LocalMemoryBackend implements MemoryBackend {
  constructor(
    readonly store: MemoryStore,
    readonly location: string,
  ) {}

  async save(input: MemoryInput): Promise<{ record: MemoryRecord; created: boolean }> {
    return this.store.save(input);
  }

  async find(name: string, workspace: string | undefined, exact: boolean): Promise<MemoryRecord | undefined> {
    return this.store.find(name, workspace, exact);
  }

  async forget(name: string, workspace: string | undefined): Promise<boolean> {
    return this.store.forget(name, workspace);
  }

  async list(workspace: string, options: { kinds?: readonly MemoryKind[]; limit?: number } = {}): Promise<MemoryRecord[]> {
    return this.store.list(workspace, options);
  }

  async search(query: string, workspace: string, limit: number): Promise<MemorySearchResult> {
    const text = this.store.searchText(query, workspace, CANDIDATES);
    return { records: text.slice(0, limit), engine: "fulltext" };
  }

  close(): void {
    this.store.close();
  }
}
