/**
 * 0.11 -> 0.12 state contract. The previous VSIX used the same named-profile
 * YAML and append-only JSONL paths; loading/resuming them must append, never
 * rewrite or silently reinterpret the stored bytes.
 */

import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createTranscriptWriter,
  loadGlobalConfigCatalog,
  readChatEvents,
} from "@localharness/tools-node";

const CONFIG_011 = [
  "defaultProfile: long64k",
  "profiles:",
  "  long64k:",
  "    model:",
  "      apiBase: http://127.0.0.1:8080/v1",
  "    tools:",
  "      fileWritesPolicy: ask",
  "      terminalPolicy: ask",
  "",
].join("\n");

const TRANSCRIPT_011 = [
  JSON.stringify({
    type: "user_message",
    seq: 0,
    timestamp: "2026-07-16T10:00:00.000Z",
    text: "keep this chat",
  }),
  JSON.stringify({
    type: "assistant_text",
    seq: 1,
    timestamp: "2026-07-16T10:00:01.000Z",
    text: "preserved",
  }),
  "",
].join("\n");

describe("upgrade persistence from the 0.11 VSIX contract", () => {
  it("loads the old profile and transcript without rewriting either file", async () => {
    const root = await mkdtemp(join(tmpdir(), "localharness-upgrade-011-"));
    const configPath = join(root, "config.yaml");
    const transcriptPath = join(root, "2026-07-16-workspace.jsonl");
    await writeFile(configPath, CONFIG_011, "utf8");
    await writeFile(transcriptPath, TRANSCRIPT_011, "utf8");

    const loaded = await loadGlobalConfigCatalog({
      LOCALHARNESS_CONFIG: configPath,
    });
    const events = await readChatEvents(transcriptPath);

    expect(loaded.active.name).toBe("long64k");
    expect(loaded.active.config.model.apiBase).toBe("http://127.0.0.1:8080/v1");
    expect(events.map((event) => event.type)).toEqual([
      "user_message",
      "assistant_text",
    ]);
    expect(await readFile(configPath, "utf8")).toBe(CONFIG_011);
    expect(await readFile(transcriptPath, "utf8")).toBe(TRANSCRIPT_011);
  });

  it("resumes by appending a 0.12 event after the exact 0.11 byte prefix", async () => {
    const root = await mkdtemp(join(tmpdir(), "localharness-upgrade-append-"));
    const transcriptPath = join(root, "2026-07-16-workspace.jsonl");
    await writeFile(transcriptPath, TRANSCRIPT_011, "utf8");
    const writer = createTranscriptWriter(transcriptPath);

    writer.listener({
      type: "assistant_text",
      seq: 2,
      timestamp: "2026-08-12T12:00:00.000Z",
      text: "continued after upgrade",
    });
    await writer.flush();

    const bytes = await readFile(transcriptPath, "utf8");
    expect(bytes.startsWith(TRANSCRIPT_011)).toBe(true);
    expect(bytes.slice(TRANSCRIPT_011.length)).toContain("continued after upgrade");
    expect((await readChatEvents(transcriptPath)).map((event) => event.seq)).toEqual([
      0,
      1,
      2,
    ]);
  });
});
