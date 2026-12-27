import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { TranscriptEvent } from "@localharness/protocol";
import { parseGlobalConfigCatalogText } from "../src/config/globalConfig.js";
import { createChatStorage } from "../src/storage/chatStorage.js";
import { resolveRecording } from "../src/storage/chatRecorder.js";
import { keyId, type StorageKeys } from "../src/storage/keyring.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function keys(): StorageKeys {
  const key = randomBytes(32);
  const kid = keyId(key);
  return { active: kid, byKid: new Map([[kid, key]]) };
}

async function recordWithRetiredConfig(encrypted: boolean): Promise<{ raw: string; encrypted: boolean }> {
  const dir = await mkdtemp(join(tmpdir(), "lh-retired-storage-"));
  directories.push(dir);
  const config = parseGlobalConfigCatalogText(
    [
      "mirror:",
      "  url: [not, a, url]",
      "profiles:",
      "  default:",
      "    storage:",
      "      recording: on",
      ...(encrypted ? ["      encryption: required", "      keyEnv: TEST_STORAGE_KEY"] : []),
      "",
    ].join("\n"),
    "config.yaml",
  ).active.config;
  expect(config.retiredKeys).toContain("mirror");
  const storageKeys = encrypted ? keys() : undefined;
  const storage = createChatStorage({
    transcriptsDirectory: dir,
    encryption: config.storage?.encryption ?? "off",
    ...(storageKeys === undefined ? {} : { keys: storageKeys }),
    recording: resolveRecording({ storage: config.storage }),
  });
  const event: TranscriptEvent = {
    type: "user_message",
    seq: 0,
    timestamp: "t0",
    text: "retired mirror recording sentinel",
  };
  const writer = storage.openWriter("/work/project");
  writer.listener(event);
  await writer.close!();
  const raw = await readFile(writer.filePath, "utf8");
  expect(await storage.readEvents(writer.filePath)).toEqual([event]);
  return { raw, encrypted: storage.encrypted };
}

describe("recording with a retired mirror section", () => {
  it("keeps the plain JSONL recording unchanged", async () => {
    const { raw, encrypted } = await recordWithRetiredConfig(false);
    expect(encrypted).toBe(false);
    expect(raw).toContain("retired mirror recording sentinel");
    expect(raw).not.toContain("lhenc");
  });

  it("keeps the encrypted recording unchanged", async () => {
    const { raw, encrypted } = await recordWithRetiredConfig(true);
    expect(encrypted).toBe(true);
    expect(raw).toContain("lhenc");
    expect(raw).not.toContain("retired mirror recording sentinel");
  });
});
