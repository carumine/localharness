/** The wrapped master key: unlock, change of passphrase, export/import and rotation. */

import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createChatStorage } from "../src/storage/chatStorage.js";
import {
  changePassphrase,
  decodeRecoveryKey,
  deserializeKeys,
  exportKey,
  importKey,
  initKeyring,
  rotateKey,
  serializeKeys,
  unlockKeyring,
} from "../src/storage/keyring.js";

// Small scrypt parameters keep the suite fast; production uses N=2^17.
const kdf = { N: 1024, r: 8, p: 1 };
const PASS = "correct horse battery";

async function keyringPath(): Promise<string> {
  return join(await mkdtemp(join(tmpdir(), "lh-keyring-")), "keyring.json");
}

describe("keyring", () => {
  it("unlocks with the right passphrase and refuses a wrong one", async () => {
    const path = await keyringPath();
    const { keys, recoveryKey } = await initKeyring(PASS, { path, kdf });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    const text = await readFile(path, "utf8");
    expect(text).not.toContain(PASS);
    expect(text).not.toContain(keys.byKid.get(keys.active)!.toString("base64"));
    expect(decodeRecoveryKey(recoveryKey)).toEqual(keys.byKid.get(keys.active));

    const unlocked = await unlockKeyring({ path, prompt: async () => PASS });
    expect(unlocked?.active).toBe(keys.active);
    expect(unlocked?.byKid.get(keys.active)).toEqual(keys.byKid.get(keys.active));
    await expect(unlockKeyring({ path, prompt: async () => "wrong passphrase" })).rejects.toThrow(/wrong passphrase/);
    expect(await unlockKeyring({ path, prompt: async () => undefined })).toBeUndefined();
    await expect(initKeyring(PASS, { path, kdf })).rejects.toThrow(/already exists/);
  });

  it("takes the passphrase from keyEnv, but only from a name the child filter hides", async () => {
    const path = await keyringPath();
    await initKeyring(PASS, { path, kdf });
    const env = { LOCALHARNESS_STORAGE_KEY: PASS, MY_PHRASE: PASS };
    expect(await unlockKeyring({ path, env, keyEnv: "LOCALHARNESS_STORAGE_KEY" })).toBeDefined();
    await expect(unlockKeyring({ path, env, keyEnv: "MY_PHRASE" })).rejects.toThrow(/visible to the model/);
  });

  it("changes the passphrase without touching the data", async () => {
    const path = await keyringPath();
    const { keys } = await initKeyring(PASS, { path, kdf });
    const dir = await mkdtemp(join(tmpdir(), "lh-keyring-data-"));
    const writer = createChatStorage({ transcriptsDirectory: dir, encryption: "required", keys }).openWriter("/w/p");
    writer.listener({ type: "user_message", seq: 0, timestamp: "t", text: "kept" });
    await writer.flush();
    const before = await readFile(writer.filePath);

    await changePassphrase(PASS, "another passphrase", { path });
    await expect(unlockKeyring({ path, prompt: async () => PASS })).rejects.toThrow(/wrong passphrase/);
    const unlocked = (await unlockKeyring({ path, prompt: async () => "another passphrase" }))!;
    expect(await readFile(writer.filePath)).toEqual(before);
    const events = await createChatStorage({ encryption: "required", keys: unlocked }).readEvents(writer.filePath);
    expect(events.map((e) => (e as { text?: string }).text)).toEqual(["kept"]);
  });

  it("exports a key and imports it on another device, which then reads the files", async () => {
    const first = await keyringPath();
    const { keys } = await initKeyring(PASS, { path: first, kdf });
    const dir = await mkdtemp(join(tmpdir(), "lh-keyring-move-"));
    const writer = createChatStorage({ transcriptsDirectory: dir, encryption: "required", keys }).openWriter("/w/p");
    writer.listener({ type: "user_message", seq: 0, timestamp: "t", text: "moved" });
    await writer.flush();

    const second = await keyringPath();
    const imported = await importKey(exportKey(keys), "second device pass", { path: second, kdf });
    expect(imported.active).toBe(keys.active);
    const reread = await createChatStorage({ encryption: "required", keys: imported }).readEvents(writer.filePath);
    expect(reread).toHaveLength(1);
    await expect(importKey("not-base32!", "second device pass", { path: second })).rejects.toThrow(/recovery key/);
  });

  it("rotates to a new active key and still reads the files of the old one", async () => {
    const path = await keyringPath();
    const { keys } = await initKeyring(PASS, { path, kdf });
    const dir = await mkdtemp(join(tmpdir(), "lh-keyring-rotate-"));
    const old = createChatStorage({ transcriptsDirectory: dir, encryption: "required", keys }).openWriter("/w/p");
    old.listener({ type: "user_message", seq: 0, timestamp: "t", text: "old key" });
    await old.flush();

    const rotated = await rotateKey(PASS, { path });
    expect(rotated.active).not.toBe(keys.active);
    const reopened = (await unlockKeyring({ path, prompt: async () => PASS }))!;
    expect(reopened.active).toBe(rotated.active);
    expect(reopened.byKid.size).toBe(2);
    const storage = createChatStorage({ transcriptsDirectory: dir, encryption: "required", keys: reopened });
    const fresh = storage.openWriter("/w/p");
    fresh.listener({ type: "user_message", seq: 0, timestamp: "t", text: "new key" });
    await fresh.flush();
    expect(JSON.parse((await readFile(fresh.filePath, "utf8")).split("\n")[0]!).kid).toBe(rotated.active);
    expect((await storage.readEvents(old.filePath)).length).toBe(1);
  });

  it("round-trips the key set through the secret-store form", async () => {
    const path = await keyringPath();
    const { keys } = await initKeyring(PASS, { path, kdf });
    const restored = deserializeKeys(serializeKeys(keys));
    expect(restored.active).toBe(keys.active);
    expect(restored.byKid.get(keys.active)).toEqual(keys.byKid.get(keys.active));
    expect(() => deserializeKeys('{"v":1,"active":"x","keys":[]}')).toThrow();
  });
});
