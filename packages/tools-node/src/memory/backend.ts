/**
 * Where a memory lives: the seam between a session and its store.
 *
 * `LocalMemoryBackend` is the SQLite file on this machine (store.ts) plus the
 * optional embedder: full-text always, semantic ranking fused in when an
 * embedding endpoint is configured. Each device keeps its own memory; the
 * seam is asynchronous so the session (memory.ts) does not depend on how the
 * store answers, and so tests can stand in for it.
 */

import { createHash } from "node:crypto";
import { dot, type Embedder } from "./embeddings.js";
import {
  MemoryUnavailableError,
  type MemoryInput,
  type MemoryKind,
  type MemoryRecord,
  type MemoryStore,
} from "./store.js";

export interface MemorySearchResult {
  records: MemoryRecord[];
  /** "fulltext" with no embedder or when it failed; "hybrid" otherwise. */
  engine: "fulltext" | "hybrid";
  /** Why a configured embedder was not used, when it was not. */
  note?: string;
}

export interface MemoryBackend {
  /** Whether searches rank semantically too. */
  readonly semantic: boolean;
  /** Where the memory is, for banners and diagnostics: a path or a URL, never a secret. */
  readonly location: string;
  save(input: MemoryInput): Promise<{ record: MemoryRecord; created: boolean; note?: string }>;
  /** Exact scope when `exact`; otherwise the workspace's own before the global one. */
  find(name: string, workspace: string | undefined, exact: boolean): Promise<MemoryRecord | undefined>;
  forget(name: string, workspace: string | undefined): Promise<boolean>;
  /** The workspace's memories and the global ones, most recently updated first. */
  list(workspace: string, options?: { kinds?: readonly MemoryKind[]; limit?: number }): Promise<MemoryRecord[]>;
  search(query: string, workspace: string, limit: number): Promise<MemorySearchResult>;
  close(): void;
}

/** Records fetched from each ranking before they are fused. */
const CANDIDATES = 20;
/** Reciprocal-rank-fusion constant (Cormack et al.). */
const RRF_K = 60;
/** Stale vectors brought up to date per search, so one search stays cheap. */
const BACKFILL_PER_SEARCH = 16;

export class LocalMemoryBackend implements MemoryBackend {
  constructor(
    readonly store: MemoryStore,
    readonly location: string,
    private readonly embedder?: Embedder,
  ) {}

  get semantic(): boolean {
    return this.embedder !== undefined;
  }

  async save(input: MemoryInput): Promise<{ record: MemoryRecord; created: boolean; note?: string }> {
    const saved = this.store.save(input);
    const note = await this.embed([saved.record]);
    return note === undefined ? saved : { ...saved, note };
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
    if (!this.embedder) return { records: text.slice(0, limit), engine: "fulltext" };
    let semantic: MemoryRecord[];
    try {
      await this.backfill(workspace);
      const [queryVector] = await this.embedder.embed([query]);
      semantic = this.store
        .vectors(workspace, this.embedder.model)
        .map((entry) => ({ record: entry.record, score: dot(queryVector!, entry.vector) }))
        .filter((entry) => Number.isFinite(entry.score))
        .sort((a, b) => b.score - a.score)
        .slice(0, CANDIDATES)
        .map((entry) => entry.record);
    } catch (error) {
      return {
        records: text.slice(0, limit),
        engine: "fulltext",
        note: `semantic search unavailable (${errorText(error)}); results are by full text only`,
      };
    }
    const scores = new Map<number, { record: MemoryRecord; score: number }>();
    for (const ranking of [text, semantic]) {
      ranking.forEach((record, rank) => {
        const entry = scores.get(record.id) ?? { record, score: 0 };
        entry.score += 1 / (RRF_K + rank + 1);
        scores.set(record.id, entry);
      });
    }
    return {
      records: [...scores.values()].sort((a, b) => b.score - a.score).slice(0, limit).map((entry) => entry.record),
      engine: "hybrid",
    };
  }

  close(): void {
    this.store.close();
  }

  /** Embed records whose vector is missing or stale; a failure is the note. */
  private async embed(records: readonly MemoryRecord[]): Promise<string | undefined> {
    if (!this.embedder || records.length === 0) return undefined;
    try {
      const vectors = await this.embedder.embed(records.map(embeddingText));
      records.forEach((record, index) => {
        this.store.setVector(record.id, this.embedder!.model, vectors[index]!, contentHash(record));
      });
      return undefined;
    } catch (error) {
      return `saved, but not indexed for semantic search (${errorText(error)}); a later search retries`;
    }
  }

  private async backfill(workspace: string): Promise<void> {
    const stale = this.store.staleVectors(workspace, this.embedder!.model, contentHash, BACKFILL_PER_SEARCH);
    if (stale.length === 0) return;
    const vectors = await this.embedder!.embed(stale.map(embeddingText));
    stale.forEach((record, index) => {
      this.store.setVector(record.id, this.embedder!.model, vectors[index]!, contentHash(record));
    });
  }
}

export function embeddingText(record: MemoryRecord): string {
  return `${record.name}\n${record.description}\n${record.body}`;
}

export function contentHash(record: MemoryRecord): string {
  return createHash("sha256").update(embeddingText(record), "utf8").digest("hex").slice(0, 16);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
