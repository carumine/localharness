/** Existing databases keep their files when the store no longer uses older tables. */

import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryStore } from "../src/memory/store.js";
import { openEncryptedDatabase } from "../src/storage/encryptedSqlite.js";
import { keyId, type StorageKeys } from "../src/storage/keyring.js";

const WORKSPACE = "/work/legacy";
const LEGACY_TABLES = `
CREATE TABLE IF NOT EXISTS memory_vectors (
  memory_id INTEGER PRIMARY KEY REFERENCES memories (id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  dims INTEGER NOT NULL,
  vector BLOB NOT NULL,
  content_hash TEXT NOT NULL
);
`;

const LEGACY_INDEX_TABLES = `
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
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
  path, text, content='chunks', content_rowid='id', tokenize='unicode61'
);
CREATE TABLE IF NOT EXISTS chunk_vectors (
  chunk_id INTEGER PRIMARY KEY REFERENCES chunks(id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  dims INTEGER NOT NULL,
  vector BLOB NOT NULL
);
`;

async function addLegacyIndex(directory: string): Promise<string> {
  const indexDirectory = join(directory, "code-index");
  await mkdir(indexDirectory, { recursive: true });
  const path = join(indexDirectory, "legacy.db");
  const sqlite = await import("node:sqlite");
  const db = new sqlite.DatabaseSync(path);
  try {
    db.exec(LEGACY_INDEX_TABLES);
    db.prepare("INSERT INTO files (path, hash, size, indexed_at) VALUES ('src/legacy.ts', 'old', 1, '2026-01-01T00:00:00.000Z')").run();
    db.prepare("INSERT INTO chunks (id, path, start_line, end_line, text) VALUES (1, 'src/legacy.ts', 1, 1, 'legacy')").run();
    db.prepare("INSERT INTO chunk_vectors (chunk_id, model, dims, vector) VALUES (1, 'legacy', 1, x'00')").run();
  } finally {
    db.close();
  }
  return path;
}

const directories: string[] = [];
afterEach(async () => {
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function directory(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "lh-memory-compat-"));
  directories.push(dir);
  return dir;
}

function keySet(): StorageKeys {
  const key = randomBytes(32);
  const kid = keyId(key);
  return { active: kid, byKid: new Map([[kid, key]]) };
}

const canSerialize = await (async () => {
  const sqlite = await import("node:sqlite");
  const db = new sqlite.DatabaseSync(":memory:") as unknown as { serialize?: unknown; deserialize?: unknown; close(): void };
  const ok = typeof db.serialize === "function" && typeof db.deserialize === "function";
  db.close();
  return ok;
})();

function input(name: string, body: string) {
  return { name, kind: "project" as const, description: `about ${name}`, body, workspace: WORKSPACE };
}

async function withStore(path: string, keys: StorageKeys | undefined, body: (store: MemoryStore) => void | Promise<void>): Promise<void> {
  const store = await MemoryStore.open(path, keys ? { keys } : {});
  try {
    await body(store);
  } finally {
    store.close();
  }
}

/** Add the tables an older database held, without changing its memories. */
async function addLegacyTables(path: string, memoryId: number, keys?: StorageKeys): Promise<void> {
  if (keys) {
    const legacy = await openEncryptedDatabase(`${path}.enc`, keys, "memory", LEGACY_TABLES);
    try {
      legacy.db.prepare("INSERT INTO memory_vectors (memory_id, model, dims, vector, content_hash) VALUES (?, 'legacy', 1, x'00', 'old')").run(memoryId);
      legacy.persist();
    } finally {
      legacy.close();
    }
    return;
  }
  const sqlite = await import("node:sqlite");
  const db = new sqlite.DatabaseSync(path);
  try {
    db.exec(LEGACY_TABLES);
    db.prepare("INSERT INTO memory_vectors (memory_id, model, dims, vector, content_hash) VALUES (?, 'legacy', 1, x'00', 'old')").run(memoryId);
  } finally {
    db.close();
  }
}

async function exercise(store: MemoryStore): Promise<void> {
  expect(store.searchText("legacy", WORKSPACE, 5).map((record) => record.name)).toEqual(["legacy-fact"]);
  const saved = store.save(input("new-fact", "new sentinel"));
  expect(saved.record.name).toBe("new-fact");
  expect(store.find("new-fact", WORKSPACE)?.body).toBe("new sentinel");
  expect(store.forget("legacy-fact", WORKSPACE)).toBe(true);
  expect(store.find("legacy-fact", WORKSPACE)).toBeUndefined();
}

async function tableNames(path: string, keys?: StorageKeys): Promise<string[]> {
  if (keys) {
    const handle = await openEncryptedDatabase(`${path}.enc`, keys, "memory", "");
    try {
      return (handle.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((row) => row.name);
    } finally {
      handle.close();
    }
  }
  const sqlite = await import("node:sqlite");
  const db = new sqlite.DatabaseSync(path, { readOnly: true });
  try {
    return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((row) => row.name);
  } finally {
    db.close();
  }
}

describe("existing memory databases", () => {
  it("opens, searches, saves and forgets with legacy tables in a plain database", async () => {
    const dir = await directory();
    const path = join(dir, "memory.db");
    const legacyIndex = await addLegacyIndex(dir);
    let memoryId = 0;
    await withStore(path, undefined, (store) => {
      memoryId = store.save(input("legacy-fact", "legacy sentinel")).record.id;
    });
    await addLegacyTables(path, memoryId);
    await withStore(path, undefined, exercise);
    expect(await tableNames(path)).toEqual(expect.arrayContaining(["memory_vectors"]));
    expect(await tableNames(legacyIndex)).toEqual(expect.arrayContaining(["files", "chunks", "chunks_fts", "chunk_vectors"]));
  });

  it.skipIf(!canSerialize)("opens, searches, saves and forgets with legacy tables in an encrypted database", async () => {
    const dir = await directory();
    const path = join(dir, "memory.db");
    const legacyIndex = await addLegacyIndex(dir);
    const keys = keySet();
    let memoryId = 0;
    await withStore(path, keys, (store) => {
      memoryId = store.save(input("legacy-fact", "legacy sentinel")).record.id;
    });
    await addLegacyTables(path, memoryId, keys);
    await withStore(path, keys, exercise);
    expect(await tableNames(path, keys)).toEqual(expect.arrayContaining(["memory_vectors"]));
    expect(await tableNames(legacyIndex)).toEqual(expect.arrayContaining(["files", "chunks", "chunks_fts", "chunk_vectors"]));
  });
});
