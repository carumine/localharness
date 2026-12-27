/**
 * Memory encrypted at rest: the same behaviour as the plain store, nothing
 * readable on disk, two processes sharing one store, and a clear error for a
 * damaged file.
 */

import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SessionMemory } from "../src/memory/memory.js";
import { MemoryStore, MemoryUnavailableError } from "../src/memory/store.js";
import { keyId, type StorageKeys } from "../src/storage/keyring.js";

function keySet(): StorageKeys {
  const key = randomBytes(32);
  const kid = keyId(key);
  return { active: kid, byKid: new Map([[kid, key]]) };
}

// Encrypted stores need SQLite's serialize/deserialize, which node:sqlite gained after Node 22
// (openEncryptedDatabase refuses with a clear error there): on such a runtime these tests are skipped, not failed.
const canSerialize = await (async () => {
  const sqlite = await import("node:sqlite");
  const db = new sqlite.DatabaseSync(":memory:") as unknown as { serialize?: unknown; deserialize?: unknown; close(): void };
  const ok = typeof db.serialize === "function" && typeof db.deserialize === "function";
  db.close();
  return ok;
})();
const SENTINEL = "zanzibar-sentinel-4c1d";

function input(name: string, body = `remember ${SENTINEL}`) {
  return { name, kind: "project" as const, description: `about ${name}`, body, workspace: "/work/a" };
}

describe("encrypted memory store", () => {
  it.skipIf(!canSerialize)("saves, finds, searches and forgets like the plain store, with nothing readable on disk", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lh-encdb-"));
    const keys = keySet();
    const store = await MemoryStore.open(join(dir, "memory.db"), { keys });
    store.save(input("first-fact"));
    expect(store.find("first-fact", "/work/a")?.body).toContain(SENTINEL);
    expect(store.searchText("zanzibar", "/work/a", 5).map((r) => r.name)).toEqual(["first-fact"]);
    expect(existsSync(join(dir, "memory.db"))).toBe(false);
    const raw = await readFile(join(dir, "memory.db.enc"));
    expect(raw.includes(Buffer.from(SENTINEL))).toBe(false);
    expect(raw.includes(Buffer.from("first-fact"))).toBe(false);
    expect(raw.includes(Buffer.from("/work/a"))).toBe(false);
    expect(store.forget("first-fact", "/work/a")).toBe(true);
    store.close();

    const reopened = await MemoryStore.open(join(dir, "memory.db"), { keys });
    expect(reopened.find("first-fact", "/work/a")).toBeUndefined();
    reopened.close();
  });

  it.skipIf(!canSerialize)("two stores on one file see each other's writes and lose none when alternating", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lh-encdb-two-"));
    const keys = keySet();
    const a = await MemoryStore.open(join(dir, "memory.db"), { keys });
    const b = await MemoryStore.open(join(dir, "memory.db"), { keys });
    a.save(input("from-a"));
    expect(b.find("from-a", "/work/a")).toBeDefined();
    for (let round = 0; round < 5; round++) {
      a.save(input(`a-${round}`));
      b.save(input(`b-${round}`));
    }
    const names = (store: MemoryStore) => store.list("/work/a").map((r) => r.name).sort();
    expect(names(a)).toHaveLength(11);
    expect(names(a)).toEqual(names(b));
    a.close();
    b.close();
    expect(existsSync(join(dir, "memory.db.enc.lock"))).toBe(false);
  });

  it.skipIf(!canSerialize)("refuses a truncated, an altered or a foreign file with a clear error", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lh-encdb-bad-"));
    const keys = keySet();
    const store = await MemoryStore.open(join(dir, "memory.db"), { keys });
    store.save(input("fact"));
    store.close();
    const path = join(dir, "memory.db.enc");
    const good = await readFile(path);

    await writeFile(path, good.subarray(0, good.length - 40));
    await expect(MemoryStore.open(join(dir, "memory.db"), { keys })).rejects.toThrow(/failed authentication/);

    const altered = Buffer.from(good);
    altered[altered.length - 100]! ^= 1;
    await writeFile(path, altered);
    await expect(MemoryStore.open(join(dir, "memory.db"), { keys })).rejects.toThrow(MemoryUnavailableError);

    await writeFile(path, good);
    await expect(MemoryStore.open(join(dir, "memory.db"), { keys: keySet() })).rejects.toThrow(/does not hold/);
    await writeFile(path, "plain sqlite here");
    await expect(MemoryStore.open(join(dir, "memory.db"), { keys })).rejects.toThrow(/not an encrypted/);
  });

  it.skipIf(!canSerialize)("a session memory with keys journals and searches in an encrypted file only", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lh-encdb-session-"));
    const workspace = await mkdtemp(join(tmpdir(), "lh-encdb-ws-"));
    const keys = keySet();
    const memory = await SessionMemory.open(
      { enabled: true, path: join(dir, "memory.db"), maxIndexChars: 2000 },
      workspace,
      process.env,
      { keys },
    );
    await memory.journal(`summary mentioning ${SENTINEL}`);
    expect((await memory.search("zanzibar")).records[0]?.kind).toBe("session");
    memory.close();
    const file = join(dir, "memory.db.enc");
    expect(file.endsWith(".enc")).toBe(true);
    const raw = await readFile(file);
    expect(raw.includes(Buffer.from("zanzibar"))).toBe(false);
  });

  it("an ephemeral session memory creates no file at all", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lh-encdb-ephemeral-"));
    const memory = await SessionMemory.open(
      { enabled: true, path: join(dir, "memory.db"), maxIndexChars: 2000 },
      dir,
      process.env,
      { ephemeral: true },
    );
    await memory.save({ name: "temporary", kind: "project", description: "temporary", body: "in memory" });
    expect((await memory.search("temporary")).records[0]?.name).toBe("temporary");
    memory.close();
    expect(existsSync(join(dir, "memory.db"))).toBe(false);
  });
});
