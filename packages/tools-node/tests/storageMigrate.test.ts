/**
 * `storage migrate` on a fake ~/.localharness: the same chats and events
 * before and after, repeatable, and safe when interrupted between its steps.
 */

import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { TranscriptEvent } from "@localharness/protocol";
import { MemoryStore } from "../src/memory/store.js";
import { createChatStorage } from "../src/storage/chatStorage.js";
import { keyId, type StorageKeys } from "../src/storage/keyring.js";
import { migrateStorage } from "../src/storage/migrate.js";

const WORKSPACE = "/work/proj";

function keySet(): StorageKeys {
  const key = randomBytes(32);
  const kid = keyId(key);
  return { active: kid, byKid: new Map([[kid, key]]) };
}

function event(seq: number, text: string): TranscriptEvent {
  return { type: "user_message", seq, timestamp: `t${seq}`, text };
}

async function fakeHome() {
  const root = await mkdtemp(join(tmpdir(), "lh-migrate-"));
  await mkdir(join(root, "transcripts"), { recursive: true });
  await mkdir(join(root, "runs"), { recursive: true });
  await mkdir(join(root, "consult", "20261101-120000-abcd"), { recursive: true });
  const lines = (events: TranscriptEvent[]) => events.map((e) => JSON.stringify(e)).join("\n");
  await writeFile(join(root, "transcripts", "2026-11-01T10-00-00-000Z-proj.jsonl"), `${lines([event(0, "first chat"), event(1, "more")])}\n`);
  // A torn tail, as a crash leaves it.
  await writeFile(join(root, "transcripts", "2026-11-02T10-00-00-000Z-proj.jsonl"), `${lines([event(0, "second chat")])}\n{"type":"user_mes`);
  await writeFile(join(root, "runs", "run-1.jsonl"), '{"type":"run_started"}\n{"type":"run_finished"}\n');
  await writeFile(join(root, "consult", "20261101-120000-abcd", "request.md"), "dossier");
  const store = await MemoryStore.open(join(root, "memory.db"));
  store.save({ name: "fact", kind: "project", description: "d", body: "plain memory body", workspace: WORKSPACE });
  store.save({ name: "user-fact", kind: "user", description: "d", body: "global" });
  store.close();
  return root;
}

async function snapshot(root: string, keys?: StorageKeys) {
  const storage = createChatStorage({
    transcriptsDirectory: join(root, "transcripts"),
    ...(keys ? { encryption: "required" as const, keys } : {}),
  });
  const chats = await storage.list(WORKSPACE);
  return Promise.all(
    chats.map(async (chat) => ({ id: chat.id, title: chat.title, events: await storage.readEvents(chat.filePath) })),
  );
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

describe("storage migrate", () => {
  it("dry run changes nothing", async () => {
    const root = await fakeHome();
    const before = await readFile(join(root, "transcripts", "2026-11-01T10-00-00-000Z-proj.jsonl"));
    const report = await migrateStorage({ root, keys: keySet(), dryRun: true });
    expect(report.filter((entry) => entry.action === "would encrypt")).toHaveLength(4);
    expect(await readFile(join(root, "transcripts", "2026-11-01T10-00-00-000Z-proj.jsonl"))).toEqual(before);
    expect(existsSync(join(root, "memory.db.enc"))).toBe(false);
  });

  it.skipIf(!canSerialize)("keeps the same chats and events, and is repeatable", async () => {
    const root = await fakeHome();
    const keys = keySet();
    const before = await snapshot(root);
    const report = await migrateStorage({ root, keys });
    expect(report.filter((entry) => entry.action === "failed")).toEqual([]);
    expect(report.filter((entry) => entry.action === "encrypted")).toHaveLength(4);
    expect(await snapshot(root, keys)).toEqual(before);
    for (const name of await readdir(join(root, "transcripts"))) {
      if (name.endsWith(".jsonl")) {
        expect((await readFile(join(root, "transcripts", name), "utf8")).startsWith('{"lhenc":1')).toBe(true);
      }
    }
    // Originals stay, beside, until --delete-plain.
    expect(existsSync(join(root, "transcripts", "2026-11-01T10-00-00-000Z-proj.jsonl.plain"))).toBe(true);
    expect(existsSync(join(root, "memory.db"))).toBe(true);
    const encrypted = await MemoryStore.open(join(root, "memory.db"), { keys });
    expect(encrypted.find("fact", WORKSPACE)?.body).toBe("plain memory body");
    encrypted.close();
    expect(await createChatStorage({ encryption: "required", keys }).readRunText(join(root, "runs", "run-1.jsonl"))).toBe(
      '{"type":"run_started"}\n{"type":"run_finished"}\n',
    );

    const again = await migrateStorage({ root, keys });
    expect(again.filter((entry) => entry.action === "encrypted" || entry.action === "failed")).toEqual([]);
    expect(await snapshot(root, keys)).toEqual(before);
  });

  it.skipIf(!canSerialize)("deletes the plain originals only with deletePlain, after verifying them", async () => {
    const root = await fakeHome();
    const keys = keySet();
    const before = await snapshot(root);
    await migrateStorage({ root, keys });
    const report = await migrateStorage({ root, keys, deletePlain: true });
    expect(report.filter((entry) => entry.action === "failed")).toEqual([]);
    const leftovers = [
      ...(await readdir(join(root, "transcripts"))),
      ...(await readdir(join(root, "runs"))),
      ...(await readdir(root)),
    ].filter((name) => name.endsWith(".plain") || name === "memory.db" || name.endsWith("-wal") || name.endsWith("-shm"));
    expect(leftovers).toEqual([]);
    expect(existsSync(join(root, "consult", "20261101-120000-abcd"))).toBe(true);
    expect(await readFile(join(root, "consult", "20261101-120000-abcd", "request.md"), "utf8")).toBe("dossier");
    expect(await snapshot(root, keys)).toEqual(before);
  });

  it.skipIf(!canSerialize)("recovers a run interrupted between its two renames, without losing a chat", async () => {
    const root = await fakeHome();
    const keys = keySet();
    const before = await snapshot(root);
    // The state a crash right after "original -> .plain" leaves: no file under
    // the chat's own name, its original beside it, and a half-written copy.
    const name = join(root, "transcripts", "2026-11-01T10-00-00-000Z-proj.jsonl");
    await rename(name, `${name}.plain`);
    await writeFile(`${name}.lhenc.tmp`, '{"lhenc":1,"alg":"A256GCM"');
    const report = await migrateStorage({ root, keys });
    expect(report.filter((entry) => entry.action === "failed")).toEqual([]);
    expect(existsSync(`${name}.lhenc.tmp`)).toBe(false);
    expect(await snapshot(root, keys)).toEqual(before);
  });

  it("reports nothing to retry on a store no other process is writing", async () => {
    const root = await fakeHome();
    const keys = keySet();
    const report = await migrateStorage({ root, keys });
    expect(report.every((entry) => entry.action !== "changed while copying: retry")).toBe(true);
  });
});
