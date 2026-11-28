/**
 * Encrypted JSONL: a full round trip, and every tampering the format promises
 * to detect (a removed, swapped or altered line), plus the ones it tolerates
 * (a torn tail, a second segment) and the ones it refuses (unknown key, wrong
 * key, a plain file under `encryption: required`).
 */

import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { TranscriptEvent } from "@localharness/protocol";
import { createTranscriptWriter } from "../src/chat/transcriptWriter.js";
import { createChatStorage } from "../src/storage/chatStorage.js";
import { keyId, type StorageKeys } from "../src/storage/keyring.js";
import { encryptedCodec } from "../src/storage/lineCipher.js";

function keySet(): StorageKeys {
  const key = randomBytes(32);
  const kid = keyId(key);
  return { active: kid, byKid: new Map([[kid, key]]) };
}

function event(seq: number, text = `secret sentinel ${seq}`): TranscriptEvent {
  return { type: "user_message", seq, timestamp: `t${seq}`, text };
}

async function encryptedChat(keys: StorageKeys, count = 4) {
  const dir = await mkdtemp(join(tmpdir(), "lh-cipher-"));
  const storage = createChatStorage({ transcriptsDirectory: dir, encryption: "required", keys });
  const writer = storage.openWriter("/work/p");
  for (let seq = 0; seq < count; seq++) writer.listener(event(seq));
  await writer.flush();
  return { dir, storage, path: writer.filePath };
}

async function lines(path: string): Promise<string[]> {
  return (await readFile(path, "utf8")).split("\n").filter((line) => line !== "");
}

describe("encrypted JSONL", () => {
  it("round-trips the events and leaves no plain text on disk", async () => {
    const keys = keySet();
    const { storage, path } = await encryptedChat(keys);
    const raw = await readFile(path, "utf8");
    expect(raw.startsWith('{"lhenc":1,"alg":"A256GCM"')).toBe(true);
    expect(raw).not.toContain("sentinel");
    expect((await lines(path)).length).toBe(5);
    expect(await storage.readEvents(path)).toEqual([0, 1, 2, 3].map((seq) => event(seq)));
    expect(storage.encrypted).toBe(true);
  });

  it("detects a removed, a swapped and an altered line", async () => {
    const keys = keySet();
    const { storage, path } = await encryptedChat(keys);
    const original = await lines(path);

    await writeFile(path, `${[original[0], original[1], original[3], original[4]].join("\n")}\n`);
    await expect(storage.readEvents(path)).rejects.toThrow(/record 1 is missing/);

    await writeFile(path, `${[original[0], original[2], original[1], original[3], original[4]].join("\n")}\n`);
    await expect(storage.readEvents(path)).rejects.toThrow(/missing|out of order/);

    const record = JSON.parse(original[2]!) as { n: number; c: string };
    const bytes = Buffer.from(record.c, "base64");
    bytes[3] ^= 1;
    const altered = JSON.stringify({ n: record.n, c: bytes.toString("base64") });
    await writeFile(path, `${[original[0], original[1], altered, original[3], original[4]].join("\n")}\n`);
    await expect(storage.readEvents(path)).rejects.toThrow(/record 1 failed authentication/);

    // A record moved from its slot keeps its counter: changing the counter breaks the AAD.
    const renumbered = JSON.stringify({ n: 1, c: (JSON.parse(original[3]!) as { c: string }).c });
    await writeFile(path, `${[original[0], original[1], renumbered, original[3]].join("\n")}\n`);
    await expect(storage.readEvents(path)).rejects.toThrow(/failed authentication/);
  });

  it("tolerates a torn last line, and a new segment written after it", async () => {
    const keys = keySet();
    const { storage, path } = await encryptedChat(keys, 3);
    const raw = await readFile(path, "utf8");
    await writeFile(path, raw.slice(0, raw.length - 20));
    expect((await storage.readEvents(path)).map((e) => e.seq)).toEqual([0, 1]);
    // A second process resumes the chat: a new header on a line of its own.
    const resumed = storage.openWriter("/work/p", { path });
    resumed.listener(event(3));
    await resumed.flush();
    expect((await storage.readEvents(path)).map((e) => e.seq)).toEqual([0, 1, 3]);
    expect((await lines(path)).filter((line) => line.startsWith('{"lhenc"'))).toHaveLength(2);
  });

  it("reads two segments written by two writers with different salts", async () => {
    const keys = keySet();
    const { storage, path } = await encryptedChat(keys, 2);
    const second = createTranscriptWriter(path, encryptedCodec(keys, "transcript"));
    second.listener(event(2));
    await second.flush();
    const headers = (await lines(path)).filter((line) => line.startsWith('{"lhenc"')).map((line) => JSON.parse(line).salt);
    expect(new Set(headers).size).toBe(2);
    expect((await storage.readEvents(path)).map((e) => e.seq)).toEqual([0, 1, 2]);
  });

  it("refuses an unknown key id, a wrong key and a run file read as a chat", async () => {
    const keys = keySet();
    const { path } = await encryptedChat(keys);
    const other = createChatStorage({ encryption: "required", keys: keySet() });
    await expect(other.readEvents(path)).rejects.toThrow(/does not hold/);
    const forged: StorageKeys = { active: keys.active, byKid: new Map([[keys.active, randomBytes(32)]]) };
    const wrong = createChatStorage({ encryption: "required", keys: forged });
    await expect(wrong.readEvents(path)).rejects.toThrow(/failed authentication/);

    const runs = await mkdtemp(join(tmpdir(), "lh-cipher-run-"));
    const storage = createChatStorage({ runsDirectory: runs, encryption: "required", keys });
    const sink = (await storage.openRunSink("r1"))!;
    sink.append({ type: "run_started" });
    await sink.flush();
    await sink.close();
    await expect(storage.readEvents(join(runs, "r1.jsonl"))).rejects.toThrow(/run records, not transcript/);
    expect(await storage.readRunText(join(runs, "r1.jsonl"))).toBe('{"type":"run_started"}\n');
  });

  it("refuses a plain file when encryption is required, and never writes plain text", async () => {
    const keys = keySet();
    const dir = await mkdtemp(join(tmpdir(), "lh-cipher-plain-"));
    const plain = join(dir, "old-p.jsonl");
    await writeFile(plain, `${JSON.stringify(event(0))}\n`);
    const storage = createChatStorage({ transcriptsDirectory: dir, encryption: "required", keys });
    await expect(storage.readEvents(plain)).rejects.toThrow(/not encrypted/);
    // Listing still names it, by its file stamp, so it is never invisible.
    expect((await storage.list("/work/p")).map((chat) => chat.title)).toEqual(["old"]);
    // Appending to it opens an encrypted segment, and the mix is refused on read.
    const writer = storage.openWriter("/work/p", { path: plain });
    writer.listener(event(1));
    await writer.flush();
    await expect(storage.readEvents(plain)).rejects.toThrow(/not encrypted/);
  });

  it("locks the store when encryption is required and no key is unlocked", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lh-cipher-locked-"));
    const storage = createChatStorage({ transcriptsDirectory: dir, runsDirectory: dir, encryption: "required" });
    expect(storage.locked).toBe(true);
    expect(storage.recording).toEqual({ mode: "off", allowed: false, source: "locked storage" });
    storage.recordsNewChats = true;
    const writer = storage.openWriter("/work/p");
    writer.listener(event(0));
    expect(writer.recording).toBe(false);
    expect(await storage.openRunSink("r1")).toBeUndefined();
    await expect(storage.openRunSink("r1", join(dir, "explicit.jsonl"))).rejects.toThrow(/not unlocked/);
  });

  it("titles encrypted chats in the list", async () => {
    const keys = keySet();
    const { storage } = await encryptedChat(keys, 1);
    expect((await storage.list("/work/p")).map((chat) => chat.title)).toEqual(["secret sentinel 0"]);
  });
});
