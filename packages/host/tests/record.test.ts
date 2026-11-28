/** `/record` typed into the web page or the editor, applied the same way everywhere. */

import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createChatStorage, resolveRecording } from "@localharness/tools-node";
import { applyRecordCommand, parseRecordCommand, unsavedWarning } from "../src/record.js";

describe("parseRecordCommand", () => {
  it("reads only a message that is the command", () => {
    expect(parseRecordCommand("/record")).toEqual({ action: "status" });
    expect(parseRecordCommand("  /record save ")).toEqual({ action: "save" });
    expect(parseRecordCommand("/record nope")).toEqual({ error: "usage: /record [on|off|save|discard]" });
    expect(parseRecordCommand("please /record on")).toBeUndefined();
    expect(parseRecordCommand("/recording")).toBeUndefined();
  });
});

describe("applyRecordCommand", () => {
  it("turns recording on with the earlier events, then off, and discards", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lh-record-"));
    const storage = createChatStorage({
      transcriptsDirectory: dir,
      recording: resolveRecording({ storage: { recording: "off" } }),
    });
    const chat = storage.openWriter("/work/p");
    chat.listener({ type: "user_message", seq: 0, timestamp: "t", text: "hi" });
    expect(unsavedWarning(chat)).toMatch(/1 event will be lost/);
    expect((await applyRecordCommand("on", chat, storage)).text).toMatch(/1 earlier event was written/);
    expect(storage.recordsNewChats).toBe(true);
    await chat.flush();
    expect(existsSync(chat.filePath)).toBe(true);
    await applyRecordCommand("off", chat, storage);
    expect(storage.recordsNewChats).toBe(false);
    await applyRecordCommand("discard", chat, storage);
    expect(existsSync(chat.filePath)).toBe(false);
    expect((await applyRecordCommand("status", chat, storage)).text).toMatch(/Recording off · 1 event not saved/);
  });

  it("refuses on and save where the workspace forbids recording", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lh-record-policy-"));
    const storage = createChatStorage({
      transcriptsDirectory: dir,
      recording: resolveRecording({ workspacePolicy: { recording: "off" } }),
    });
    const chat = storage.openWriter("/work/p");
    chat.listener({ type: "user_message", seq: 0, timestamp: "t", text: "hi" });
    for (const action of ["on", "save"] as const) {
      const outcome = await applyRecordCommand(action, chat, storage);
      expect(outcome.level).toBe("warning");
    }
    expect(existsSync(chat.filePath)).toBe(false);
  });
});
