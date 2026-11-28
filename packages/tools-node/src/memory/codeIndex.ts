/**
 * The code index: the workspace's text files, in line-window chunks, in a
 * SQLite file with an FTS5 index and optional embeddings.
 *
 * What it is for. `search_text` answers "where does this text appear" and
 * needs the right words; a smaller model often does not have them. The index
 * answers "where is the code that does X": a conceptual query ranked over the
 * whole workspace, by full text (BM25 over identifiers split into words) and,
 * with an embedder, by meaning, fused the way memory search is. It is kept up
 * to date incrementally — a file is re-chunked only when its hash changed —
 * so a search on a repository already indexed costs milliseconds.
 *
 * What it is not. It is not a project map in the prompt: those were measured
 * inert or harmful and removed (see tools-node/src/index.ts).
 * The index is a tool the model calls with a question, and its results are
 * pointers the model still has to read: `codebase_search` verifies that the
 * files it pointed at are unchanged since they were indexed, nothing more.
 *
 * One index per workspace, beside the memory store (never inside the
 * repository), keyed by the workspace path.
 */

import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { type EncryptedDatabase, openEncryptedDatabase } from "../storage/encryptedSqlite.js";
import type { StorageKeys } from "../storage/keyring.js";
import { walkWorkspace } from "../filesystem/workspaceWalk.js";
import { dot, type Embedder } from "./embeddings.js";
import { ftsQuery, MemoryUnavailableError } from "./store.js";

const WINDOW_LINES = 48;
const OVERLAP_LINES = 8;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_FILES = 5_000;
const MAX_PREVIEW_CHARS = 900;
const CANDIDATES = 30;
const RRF_K = 60;
const BACKFILL_PER_SEARCH = 64;
/** Files worth indexing: source, configuration and prose; never binaries or lockfiles. */
const TEXT_EXTENSIONS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".md", ".mdx", ".txt", ".yaml", ".yml", ".toml", ".ini", ".cfg",
  ".py", ".rb", ".go", ".rs", ".java", ".kt", ".scala", ".c", ".h", ".cc", ".cpp", ".hpp", ".cu", ".cs", ".swift", ".m",
  ".php", ".pl", ".sh", ".bash", ".zsh", ".ps1", ".bat", ".sql", ".graphql", ".proto", ".html", ".css", ".scss", ".less",
  ".vue", ".svelte", ".xml", ".csv", ".env.example", ".dockerfile", ".tf", ".gradle", ".cmake", ".mk",
]);
const TEXT_BASENAMES = new Set(["Dockerfile", "Makefile", "CMakeLists.txt", "LICENSE", "README"]);
const SKIPPED_BASENAMES = new Set(["package-lock.json", "yarn.lock", "pnpm-lock.yaml", "Cargo.lock", "poetry.lock"]);

const SCHEMA = `
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS files (
  path TEXT PRIMARY KEY,
  hash TEXT NOT NULL,
  size INTEGER NOT NULL,
  indexed_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS chunks_path ON chunks (path);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(path, text, content='chunks', content_rowid='id', tokenize='unicode61');
CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
  INSERT INTO chunks_fts(rowid, path, text) VALUES (new.id, new.path, new.text);
END;
CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
  INSERT INTO chunks_fts(chunks_fts, rowid, path, text) VALUES ('delete', old.id, old.path, old.text);
END;
CREATE TABLE IF NOT EXISTS chunk_vectors (
  chunk_id INTEGER PRIMARY KEY REFERENCES chunks(id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  dims INTEGER NOT NULL,
  vector BLOB NOT NULL
);
`;

export interface CodeChunkHit {
  path: string;
  startLine: number;
  endLine: number;
  preview: string;
  /** Fused rank score; higher is better. */
  score: number;
  /** Hash of the file as indexed, for the verification. */
  fileHash: string;
}

export interface CodeIndexRefresh {
  filesSeen: number;
  filesIndexed: number;
  filesRemoved: number;
  chunks: number;
  /** The walk stopped at the file budget: the index covers the top of the tree. */
  truncated: boolean;
  elapsedMs: number;
}

export interface CodeSearchResult {
  hits: CodeChunkHit[];
  engine: "fulltext" | "hybrid";
  note?: string;
}

/** Where a workspace's index lives: beside the memory, one file per workspace key. */
export function codeIndexPath(memoryDirectory: string, workspaceKey: string): string {
  const id = createHash("sha256").update(workspaceKey, "utf8").digest("hex").slice(0, 16);
  return join(memoryDirectory, "code-index", `${id}.db`);
}

export interface CodeIndexOptions {
  /** Encrypt the index at rest (`<path>.enc`), decrypted into `:memory:`. */
  keys?: StorageKeys;
  /** Keep the index in memory only: nothing about the workspace reaches the disk. */
  inMemory?: boolean;
}

export class CodeIndex {
  private constructor(
    private readonly db: DatabaseSync,
    readonly path: string,
    readonly workspaceRoot: string,
    private readonly embedder?: Embedder,
    private readonly encrypted?: EncryptedDatabase,
  ) {}

  static async open(
    path: string,
    workspaceRoot: string,
    embedder?: Embedder,
    options: CodeIndexOptions = {},
  ): Promise<CodeIndex> {
    if (options.keys) {
      try {
        const encrypted = await openEncryptedDatabase(`${path}.enc`, options.keys, "code-index", SCHEMA);
        return new CodeIndex(encrypted.db, encrypted.path, workspaceRoot, embedder, encrypted);
      } catch (error) {
        throw new MemoryUnavailableError(
          `cannot open the code index ${path}.enc: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    let sqlite: typeof import("node:sqlite");
    try {
      sqlite = await import("node:sqlite");
    } catch {
      throw new MemoryUnavailableError(`this runtime has no node:sqlite (Node ${process.versions.node}); the code index needs Node 22.13 or later`);
    }
    try {
      if (options.inMemory) {
        const db = new sqlite.DatabaseSync(":memory:");
        db.exec(SCHEMA);
        return new CodeIndex(db, "(in memory)", workspaceRoot, embedder);
      }
      mkdirSync(dirname(path), { recursive: true });
      const db = new sqlite.DatabaseSync(path, { timeout: 5_000 });
      db.exec(SCHEMA);
      return new CodeIndex(db, path, workspaceRoot, embedder);
    } catch (error) {
      throw new MemoryUnavailableError(`cannot open the code index ${path}: ${String(error)}`);
    }
  }

  get semantic(): boolean {
    return this.embedder !== undefined;
  }

  /** How many files and chunks the index holds. */
  stats(): { files: number; chunks: number } {
    this.encrypted?.refreshIfChanged();
    const files = (this.db.prepare("SELECT COUNT(*) AS n FROM files").get() as { n: number }).n;
    const chunks = (this.db.prepare("SELECT COUNT(*) AS n FROM chunks").get() as { n: number }).n;
    return { files, chunks };
  }

  /** Bring the index up to date with the workspace: changed files re-chunked, gone files dropped. */
  async refresh(options: { signal?: AbortSignal; maxFiles?: number } = {}): Promise<CodeIndexRefresh> {
    const started = Date.now();
    this.encrypted?.refreshIfChanged();
    const walk = await walkWorkspace(this.workspaceRoot, {
      maxEntries: (options.maxFiles ?? MAX_FILES) * 2,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const known = new Map<string, { hash: string; size: number }>();
    for (const row of this.db.prepare("SELECT path, hash, size FROM files").all() as { path: string; hash: string; size: number }[]) {
      known.set(row.path, row);
    }
    const seen = new Set<string>();
    let filesIndexed = 0;
    let filesSeen = 0;
    const maxFiles = options.maxFiles ?? MAX_FILES;
    const upsertFile = this.db.prepare("INSERT INTO files (path, hash, size, indexed_at) VALUES (?, ?, ?, ?) ON CONFLICT (path) DO UPDATE SET hash = excluded.hash, size = excluded.size, indexed_at = excluded.indexed_at");
    const deleteChunks = this.db.prepare("DELETE FROM chunks WHERE path = ?");
    const insertChunk = this.db.prepare("INSERT INTO chunks (path, start_line, end_line, text) VALUES (?, ?, ?, ?)");
    for (const entry of walk.entries) {
      if (entry.kind !== "file" || !indexable(entry.relative)) continue;
      if (filesSeen >= maxFiles) break;
      filesSeen += 1;
      seen.add(entry.relative);
      let size: number;
      try {
        size = (await stat(entry.absolute)).size;
      } catch {
        continue;
      }
      if (size > MAX_FILE_BYTES) continue;
      const buffer = await readFile(entry.absolute).catch(() => undefined);
      if (!buffer || looksBinary(buffer)) continue;
      const hash = createHash("sha256").update(buffer).digest("hex");
      const previous = known.get(entry.relative);
      if (previous && previous.hash === hash) continue;
      const text = buffer.toString("utf8");
      this.db.exec("BEGIN");
      try {
        deleteChunks.run(entry.relative);
        for (const chunk of chunkLines(text)) {
          insertChunk.run(entry.relative, chunk.startLine, chunk.endLine, chunk.text);
        }
        upsertFile.run(entry.relative, hash, size, new Date().toISOString());
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
      filesIndexed += 1;
    }
    let filesRemoved = 0;
    const removeFile = this.db.prepare("DELETE FROM files WHERE path = ?");
    for (const path of known.keys()) {
      if (seen.has(path)) continue;
      deleteChunks.run(path);
      removeFile.run(path);
      filesRemoved += 1;
    }
    // Derived from the workspace, so the last writer wins: another host
    // indexing the same tree would have written the same thing.
    if (filesIndexed > 0 || filesRemoved > 0) this.encrypted?.persist();
    return {
      filesSeen,
      filesIndexed,
      filesRemoved,
      chunks: this.stats().chunks,
      truncated: walk.truncated || filesSeen >= maxFiles,
      elapsedMs: Date.now() - started,
    };
  }

  /** The hash a file was indexed with, or undefined when it is not in the index. */
  fileHash(path: string): string | undefined {
    this.encrypted?.refreshIfChanged();
    return (this.db.prepare("SELECT hash FROM files WHERE path = ?").get(path) as { hash: string } | undefined)?.hash;
  }

  async search(query: string, limit = 5): Promise<CodeSearchResult> {
    this.encrypted?.refreshIfChanged();
    const text = this.searchText(query, CANDIDATES);
    if (!this.embedder) return { hits: dedupe(text).slice(0, limit), engine: "fulltext" };
    let semantic: RankedChunk[];
    try {
      await this.backfill();
      const [queryVector] = await this.embedder.embed([query]);
      const rows = this.db
        .prepare("SELECT c.id, c.path, c.start_line, c.end_line, c.text, v.vector FROM chunk_vectors v JOIN chunks c ON c.id = v.chunk_id WHERE v.model = ?")
        .all(this.embedder.model) as unknown as (ChunkRow & { vector: Uint8Array })[];
      semantic = rows
        .map((row) => ({ chunk: toChunk(row), score: dot(queryVector!, toFloat32(row.vector)) }))
        .filter((entry) => Number.isFinite(entry.score))
        .sort((a, b) => b.score - a.score)
        .slice(0, CANDIDATES)
        .map((entry) => entry.chunk);
    } catch (error) {
      return {
        hits: dedupe(text).slice(0, limit),
        engine: "fulltext",
        note: `semantic search unavailable (${error instanceof Error ? error.message : String(error)}); results are by full text only`,
      };
    }
    const scores = new Map<number, { chunk: RankedChunk; score: number }>();
    for (const ranking of [text, semantic]) {
      ranking.forEach((chunk, rank) => {
        const entry = scores.get(chunk.id) ?? { chunk, score: 0 };
        entry.score += 1 / (RRF_K + rank + 1);
        scores.set(chunk.id, entry);
      });
    }
    const fused = [...scores.values()].sort((a, b) => b.score - a.score).map((entry) => ({ ...entry.chunk, score: entry.score }));
    return { hits: dedupe(fused).slice(0, limit), engine: "hybrid" };
  }

  close(): void {
    this.db.close();
  }

  private searchText(query: string, limit: number): RankedChunk[] {
    const match = ftsQuery(query);
    if (match === undefined) return [];
    const rows = this.db
      .prepare(
        "SELECT c.id, c.path, c.start_line, c.end_line, c.text, bm25(chunks_fts, 1.0, 2.0) AS rank FROM chunks_fts f " +
          "JOIN chunks c ON c.id = f.rowid WHERE chunks_fts MATCH ? ORDER BY rank LIMIT ?",
      )
      .all(match, limit) as unknown as (ChunkRow & { rank: number })[];
    return rows.map((row) => ({ ...toChunk(row), score: -row.rank }));
  }

  private async backfill(): Promise<void> {
    const stale = this.db
      .prepare(
        "SELECT c.id, c.path, c.start_line, c.end_line, c.text FROM chunks c LEFT JOIN chunk_vectors v ON v.chunk_id = c.id " +
          "WHERE v.chunk_id IS NULL OR v.model != ? LIMIT ?",
      )
      .all(this.embedder!.model, BACKFILL_PER_SEARCH) as unknown as ChunkRow[];
    if (stale.length === 0) return;
    const vectors = await this.embedder!.embed(stale.map((row) => `${row.path}\n${row.text}`));
    const upsert = this.db.prepare(
      "INSERT INTO chunk_vectors (chunk_id, model, dims, vector) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT (chunk_id) DO UPDATE SET model = excluded.model, dims = excluded.dims, vector = excluded.vector",
    );
    stale.forEach((row, index) => {
      const vector = vectors[index]!;
      upsert.run(row.id, this.embedder!.model, vector.length, new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength));
    });
    this.encrypted?.persist();
  }
}

interface ChunkRow {
  id: number;
  path: string;
  start_line: number;
  end_line: number;
  text: string;
}

interface RankedChunk extends Omit<CodeChunkHit, "fileHash" | "preview"> {
  id: number;
  text: string;
}

function toChunk(row: ChunkRow): RankedChunk {
  return { id: row.id, path: row.path, startLine: row.start_line, endLine: row.end_line, text: row.text, score: 0 };
}

/** One hit per file, the best one, with a bounded preview. */
function dedupe(chunks: readonly RankedChunk[]): CodeChunkHit[] {
  const seen = new Set<string>();
  const out: CodeChunkHit[] = [];
  for (const chunk of chunks) {
    if (seen.has(chunk.path)) continue;
    seen.add(chunk.path);
    out.push({
      path: chunk.path,
      startLine: chunk.startLine,
      endLine: chunk.endLine,
      preview: chunk.text.length > MAX_PREVIEW_CHARS ? `${chunk.text.slice(0, MAX_PREVIEW_CHARS)}…` : chunk.text,
      score: chunk.score,
      fileHash: "",
    });
  }
  return out;
}

export function chunkLines(text: string): { startLine: number; endLine: number; text: string }[] {
  const lines = text.split(/\r?\n/u);
  const chunks: { startLine: number; endLine: number; text: string }[] = [];
  for (let start = 0; start < lines.length; start += WINDOW_LINES - OVERLAP_LINES) {
    const end = Math.min(lines.length, start + WINDOW_LINES);
    const body = lines.slice(start, end).join("\n").trim();
    if (body !== "") chunks.push({ startLine: start + 1, endLine: end, text: body });
    if (end >= lines.length) break;
  }
  return chunks;
}

export function indexable(relative: string): boolean {
  const base = relative.split("/").pop() ?? relative;
  if (SKIPPED_BASENAMES.has(base) || base.endsWith(".min.js") || base.endsWith(".map")) return false;
  if (TEXT_BASENAMES.has(base)) return true;
  const ext = extname(base).toLowerCase();
  return TEXT_EXTENSIONS.has(ext);
}

function looksBinary(buffer: Buffer): boolean {
  const head = buffer.subarray(0, 8_192);
  for (const byte of head) if (byte === 0) return true;
  return false;
}

function toFloat32(blob: Uint8Array): Float32Array {
  const copy = new Uint8Array(blob.byteLength);
  copy.set(blob);
  return new Float32Array(copy.buffer, 0, blob.byteLength / 4);
}

/** Hash of a file as it is now; undefined when it cannot be read. */
export async function hashFile(absolute: string): Promise<string | undefined> {
  try {
    return createHash("sha256").update(await readFile(absolute)).digest("hex");
  } catch {
    return undefined;
  }
}
