/**
 * The memory store: one SQLite file on the machine LocalHarness runs on.
 *
 * Every host of that machine — CLI, web chat, desktop app, editor — opens the
 * same file, so a fact saved in one session is there for the next wherever it
 * runs. WAL and a busy timeout let them do it at the same time.
 *
 * Three tables. `memories` holds the records; `memories_fts` is an FTS5 index
 * over them kept in step by triggers, which is what search uses with no
 * embedding model at all; `memory_vectors` holds embeddings, when a profile
 * names an embedding endpoint, as float32 blobs tagged with the model that
 * made them. Vectors are compared in JavaScript rather than through the
 * sqlite-vec extension: for the thousands of records a memory holds an
 * exhaustive scan is what sqlite-vec would do too, and a native extension
 * cannot be loaded from inside the standalone executable, the VS Code
 * extension and the desktop app alike.
 *
 * `node:sqlite` arrived unflagged in Node 22.13; on a runtime without it the
 * store cannot open, and the caller runs the session without memory.
 */

import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { type EncryptedDatabase, openEncryptedDatabase } from "../storage/encryptedSqlite.js";
import type { StorageKeys } from "../storage/keyring.js";

/** What a memory is about; "session" is the host's journal of compactions. */
export const MEMORY_KINDS = ["user", "feedback", "project", "reference", "session"] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

export const MAX_MEMORY_NAME_CHARS = 64;
export const MAX_MEMORY_DESCRIPTION_CHARS = 300;
export const MAX_MEMORY_BODY_CHARS = 8_000;
/** Journal entries kept per workspace; older ones are dropped. */
const MAX_SESSION_ENTRIES = 200;

export interface MemoryRecord {
  id: number;
  name: string;
  kind: MemoryKind;
  /** Absolute workspace path, or undefined for a memory about every workspace. */
  workspace?: string;
  description: string;
  body: string;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryInput {
  name: string;
  kind: MemoryKind;
  workspace?: string;
  description: string;
  body: string;
}

export class MemoryUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MemoryUnavailableError";
  }
}

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS memories (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  scope TEXT NOT NULL,
  description TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (scope, name)
);
CREATE INDEX IF NOT EXISTS memories_scope_updated ON memories (scope, updated_at);
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5 (
  name, description, body,
  content = 'memories', content_rowid = 'id',
  tokenize = 'unicode61 remove_diacritics 2'
);
CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts (rowid, name, description, body)
  VALUES (new.id, new.name, new.description, new.body);
END;
CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts (memories_fts, rowid, name, description, body)
  VALUES ('delete', old.id, old.name, old.description, old.body);
END;
CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN
  INSERT INTO memories_fts (memories_fts, rowid, name, description, body)
  VALUES ('delete', old.id, old.name, old.description, old.body);
  INSERT INTO memories_fts (rowid, name, description, body)
  VALUES (new.id, new.name, new.description, new.body);
END;
CREATE TABLE IF NOT EXISTS memory_vectors (
  memory_id INTEGER PRIMARY KEY REFERENCES memories (id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  dims INTEGER NOT NULL,
  vector BLOB NOT NULL,
  content_hash TEXT NOT NULL
);
`;

interface Row {
  id: number;
  name: string;
  kind: string;
  scope: string;
  description: string;
  body: string;
  created_at: string;
  updated_at: string;
}

/**
 * The key a workspace is stored under: its absolute path, case-folded on
 * Windows where `C:\Repo` and `c:\repo` are one folder.
 */
export function workspaceKey(workspaceRoot: string): string {
  const absolute = resolve(workspaceRoot);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

/** A memory name as stored: lower-case words joined by hyphens. */
export function memoryName(raw: string): string {
  return raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, MAX_MEMORY_NAME_CHARS)
    .replace(/-+$/u, "");
}

/**
 * An FTS5 query from free text: every word quoted, so nothing the model
 * writes is read as query syntax, and any of them may match. Words of three
 * letters or more also match as prefixes ("compatt" finds "compattazione").
 */
export function ftsQuery(text: string): string | undefined {
  const words = [...new Set(text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [])].slice(0, 32);
  if (words.length === 0) return undefined;
  return words.map((word) => (word.length >= 3 ? `"${word}"*` : `"${word}"`)).join(" OR ");
}

export interface MemoryStoreOptions {
  /** Encrypt the store at rest (`<path>.enc`), decrypted into `:memory:`. */
  keys?: StorageKeys;
  /** A missing file is not created: the store lives in memory only (a chat that is not recorded). */
  ephemeral?: boolean;
}

export class MemoryStore {
  private constructor(
    private readonly db: DatabaseSync,
    private readonly encrypted?: EncryptedDatabase,
  ) {}

  /** The file this store lives in: `<path>.enc` when encrypted. */
  static fileFor(path: string, options: MemoryStoreOptions = {}): string {
    return options.keys ? `${path}.enc` : path;
  }

  /** Open (and create) the store; MemoryUnavailableError when it cannot be. */
  static async open(path: string, options: MemoryStoreOptions = {}): Promise<MemoryStore> {
    if (options.keys) {
      try {
        const encrypted = await openEncryptedDatabase(`${path}.enc`, options.keys, "memory", SCHEMA);
        return new MemoryStore(encrypted.db, encrypted);
      } catch (error) {
        throw new MemoryUnavailableError(`cannot open ${path}.enc: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    let sqlite: typeof import("node:sqlite");
    try {
      sqlite = await import("node:sqlite");
    } catch {
      throw new MemoryUnavailableError(
        `this runtime has no node:sqlite (Node ${process.versions.node}); memory needs Node 22.13 or later`,
      );
    }
    try {
      if (options.ephemeral && !existsSync(path)) {
        const db = new sqlite.DatabaseSync(":memory:");
        db.exec(SCHEMA);
        return new MemoryStore(db);
      }
      mkdirSync(dirname(path), { recursive: true });
      const db = new sqlite.DatabaseSync(path, { timeout: 5_000 });
      db.exec(SCHEMA);
      return new MemoryStore(db);
    } catch (error) {
      throw new MemoryUnavailableError(`cannot open ${path}: ${String(error)}`);
    }
  }

  close(): void {
    this.db.close();
  }

  /** A change: under the lock and on the newest image when encrypted, as is otherwise. */
  private mutate<T>(change: () => T): T {
    return this.encrypted ? this.encrypted.write(change) : change();
  }

  /** Before a read: another process may have saved a newer encrypted image. */
  private fresh(): void {
    this.encrypted?.refreshIfChanged();
  }

  /** Create or replace the memory with this name in this scope. */
  save(input: MemoryInput): { record: MemoryRecord; created: boolean } {
    return this.mutate(() => this.saveNow(input));
  }

  private saveNow(input: MemoryInput): { record: MemoryRecord; created: boolean } {
    const scope = input.workspace ?? "";
    const now = new Date().toISOString();
    const existing = this.db
      .prepare("SELECT id FROM memories WHERE scope = ? AND name = ?")
      .get(scope, input.name) as { id: number } | undefined;
    if (existing) {
      this.db
        .prepare(
          "UPDATE memories SET kind = ?, description = ?, body = ?, updated_at = ? WHERE id = ?",
        )
        .run(input.kind, input.description, input.body, now, existing.id);
    } else {
      this.db
        .prepare(
          "INSERT INTO memories (name, kind, scope, description, body, created_at, updated_at) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run(input.name, input.kind, scope, input.description, input.body, now, now);
    }
    const record = this.find(input.name, input.workspace, true);
    if (!record) throw new Error(`memory "${input.name}" was not stored`);
    if (input.kind === "session" && input.workspace !== undefined) this.pruneSessions(scope);
    return { record, created: existing === undefined };
  }

  /**
   * The memory with this name: the workspace's own first, then a global one,
   * unless `exact` asks for the given scope only.
   */
  find(name: string, workspace: string | undefined, exact = false): MemoryRecord | undefined {
    this.fresh();
    const scopes = exact || workspace === undefined ? [workspace ?? ""] : [workspace, ""];
    for (const scope of scopes) {
      const row = this.db
        .prepare("SELECT * FROM memories WHERE scope = ? AND name = ?")
        .get(scope, name) as Row | undefined;
      if (row) return toRecord(row);
    }
    return undefined;
  }

  /** Remove one memory; false when there was none. */
  forget(name: string, workspace: string | undefined): boolean {
    return this.mutate(() => {
      const result = this.db
        .prepare("DELETE FROM memories WHERE scope = ? AND name = ?")
        .run(workspace ?? "", name);
      return Number(result.changes) > 0;
    });
  }

  /** The workspace's memories and the global ones, most recently updated first. */
  list(workspace: string, options: { kinds?: readonly MemoryKind[]; limit?: number } = {}): MemoryRecord[] {
    this.fresh();
    const kinds = options.kinds ?? MEMORY_KINDS;
    const rows = this.db
      .prepare(
        `SELECT * FROM memories WHERE scope IN (?, '') AND kind IN (${kinds.map(() => "?").join(", ")}) ` +
          "ORDER BY updated_at DESC LIMIT ?",
      )
      .all(workspace, ...kinds, options.limit ?? 1_000) as unknown as Row[];
    return rows.map(toRecord);
  }

  /** Full-text matches in the workspace and global scopes, best first. */
  searchText(query: string, workspace: string, limit: number): MemoryRecord[] {
    this.fresh();
    const match = ftsQuery(query);
    if (match === undefined) return [];
    const rows = this.db
      .prepare(
        "SELECT m.* FROM memories_fts f JOIN memories m ON m.id = f.rowid " +
          "WHERE memories_fts MATCH ? AND m.scope IN (?, '') " +
          "ORDER BY bm25(memories_fts, 4.0, 2.0, 1.0) LIMIT ?",
      )
      .all(match, workspace, limit) as unknown as Row[];
    return rows.map(toRecord);
  }

  setVector(id: number, model: string, vector: Float32Array, contentHash: string): void {
    this.mutate(() => this.db
      .prepare(
        "INSERT INTO memory_vectors (memory_id, model, dims, vector, content_hash) VALUES (?, ?, ?, ?, ?) " +
          "ON CONFLICT (memory_id) DO UPDATE SET model = excluded.model, dims = excluded.dims, " +
          "vector = excluded.vector, content_hash = excluded.content_hash",
      )
      .run(id, model, vector.length, new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength), contentHash));
  }

  /** Vectors of `model` in the workspace and global scopes. */
  vectors(workspace: string, model: string): { record: MemoryRecord; vector: Float32Array }[] {
    this.fresh();
    const rows = this.db
      .prepare(
        "SELECT m.*, v.vector AS vector FROM memory_vectors v JOIN memories m ON m.id = v.memory_id " +
          "WHERE v.model = ? AND m.scope IN (?, '')",
      )
      .all(model, workspace) as unknown as (Row & { vector: Uint8Array })[];
    return rows.map((row) => ({ record: toRecord(row), vector: toFloat32(row.vector) }));
  }

  /** Records with no vector of `model`, or one made from older text. */
  staleVectors(
    workspace: string,
    model: string,
    hash: (record: MemoryRecord) => string,
    limit: number,
  ): MemoryRecord[] {
    this.fresh();
    const rows = this.db
      .prepare(
        "SELECT m.*, v.content_hash AS content_hash, v.model AS vector_model FROM memories m " +
          "LEFT JOIN memory_vectors v ON v.memory_id = m.id WHERE m.scope IN (?, '') " +
          "ORDER BY m.updated_at DESC",
      )
      .all(workspace) as unknown as (Row & { content_hash: string | null; vector_model: string | null })[];
    const stale: MemoryRecord[] = [];
    for (const row of rows) {
      if (stale.length >= limit) break;
      const record = toRecord(row);
      if (row.vector_model !== model || row.content_hash !== hash(record)) stale.push(record);
    }
    return stale;
  }

  /** Keep the newest journal entries of one workspace. */
  private pruneSessions(scope: string): void {
    const params: SQLInputValue[] = [scope, scope, MAX_SESSION_ENTRIES];
    this.db
      .prepare(
        "DELETE FROM memories WHERE kind = 'session' AND scope = ? AND id NOT IN (" +
          "SELECT id FROM memories WHERE kind = 'session' AND scope = ? ORDER BY updated_at DESC LIMIT ?)",
      )
      .run(...params);
  }
}

function toRecord(row: Row): MemoryRecord {
  return {
    id: Number(row.id),
    name: row.name,
    kind: (MEMORY_KINDS as readonly string[]).includes(row.kind) ? (row.kind as MemoryKind) : "project",
    ...(row.scope === "" ? {} : { workspace: row.scope }),
    description: row.description,
    body: row.body,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toFloat32(bytes: Uint8Array): Float32Array {
  // Copied: a blob's buffer need not be aligned for a Float32Array view.
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Float32Array(copy.buffer);
}
