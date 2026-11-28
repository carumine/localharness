/**
 * Memory and code index encrypted at rest: the same behaviour as the plain
 * stores, nothing readable on disk, two processes sharing one store, and a
 * clear error for a damaged file.
 */

import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CodeIndex } from "../src/memory/codeIndex.js";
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

  it.skipIf(!canSerialize)("a session memory with keys journals and indexes into encrypted files only", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lh-encdb-session-"));
    const workspace = await mkdtemp(join(tmpdir(), "lh-encdb-ws-"));
    await writeFile(join(workspace, "a.ts"), `export const ${SENTINEL.replaceAll("-", "_")} = 1;\n`);
    const keys = keySet();
    const memory = await SessionMemory.open(
      { enabled: true, path: join(dir, "memory.db"), maxIndexChars: 2000, codeIndex: true },
      workspace,
      process.env,
      { keys },
    );
    await memory.journal(`summary mentioning ${SENTINEL}`);
    await memory.codeIndex!.refresh();
    const hits = await memory.codeIndex!.search("zanzibar_sentinel_4c1d");
    expect(hits.hits.map((hit) => hit.path)).toEqual(["a.ts"]);
    memory.close();
    const files = [join(dir, "memory.db.enc"), memory.codeIndex!.path];
    for (const file of files) {
      expect(file.endsWith(".enc")).toBe(true);
      const raw = await readFile(file);
      expect(raw.includes(Buffer.from("zanzibar"))).toBe(false);
      expect(raw.includes(Buffer.from("a.ts"))).toBe(false);
    }
  });

  it("an ephemeral session memory creates no file at all", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lh-encdb-ephemeral-"));
    const workspace = await mkdtemp(join(tmpdir(), "lh-encdb-ws2-"));
    await writeFile(join(workspace, "b.ts"), "export const b = 2;\n");
    const memory = await SessionMemory.open(
      { enabled: true, path: join(dir, "memory.db"), maxIndexChars: 2000, codeIndex: true },
      workspace,
      process.env,
      { ephemeral: true },
    );
    await memory.codeIndex!.refresh();
    expect((await memory.codeIndex!.search("export")).hits.length).toBeGreaterThan(0);
    memory.close();
    expect(existsSync(join(dir, "memory.db"))).toBe(false);
    expect(existsSync(join(dir, "code-index"))).toBe(false);
  });
});

describe("encrypted code index", () => {
  it.skipIf(!canSerialize)("survives a reopen and leaves no path or text readable", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lh-encidx-"));
    const workspace = await mkdtemp(join(tmpdir(), "lh-encidx-ws-"));
    await writeFile(join(workspace, "secret-module.ts"), "export function gizmo() { return 42; }\n");
    const keys = keySet();
    const index = await CodeIndex.open(join(dir, "x.db"), workspace, undefined, { keys });
    expect((await index.refresh()).filesIndexed).toBe(1);
    index.close();
    const again = await CodeIndex.open(join(dir, "x.db"), workspace, undefined, { keys });
    expect(again.stats()).toEqual({ files: 1, chunks: 1 });
    expect((await again.search("gizmo")).hits[0]?.path).toBe("secret-module.ts");
    again.close();
    const raw = await readFile(join(dir, "x.db.enc"));
    expect(raw.includes(Buffer.from("gizmo"))).toBe(false);
    expect(raw.includes(Buffer.from("secret-module"))).toBe(false);
  });
});
