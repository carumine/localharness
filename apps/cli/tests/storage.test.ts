/**
 * `localharness storage …` and `transcript export`, against a temporary HOME,
 * config and keyring, with a scripted passphrase prompt. The real
 * ~/.localharness is never touched.
 */

import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RunEventBuffer } from "@localharness/protocol";
import { createChatStorage, unlockKeyring } from "@localharness/tools-node";
import { parseCliOptions, type StorageOptions } from "../src/options.js";
import { runStorageCommand, runTranscriptExport, unlockStorage } from "../src/storage.js";
import { runTranscriptCommand, TRANSCRIPT_EXIT } from "../src/transcript.js";
import { testTempRoot } from "../../../test/tempRoot.js";

class Sink extends Writable {
  text = "";
  override _write(chunk: Buffer, _encoding: string, done: () => void): void {
    this.text += chunk.toString("utf8");
    done();
  }
}

let home: string;
let previousHome: string | undefined;
let env: NodeJS.ProcessEnv;
let keyringPath: string;

beforeEach(async () => {
  await mkdir(testTempRoot(), { recursive: true });
  home = await mkdtemp(join(testTempRoot(), "storage-cli-"));
  await mkdir(join(home, ".localharness"), { recursive: true });
  const config = join(home, ".localharness", "config.yaml");
  await writeFile(
    config,
    [
      "defaultProfile: work",
      "profiles:",
      "  work:",
      "    model:",
      "      apiBase: http://127.0.0.1:9",
      "    storage:",
      "      recording: off",
      "      encryption: required",
      "",
    ].join("\n"),
  );
  previousHome = process.env.HOME;
  process.env.HOME = home;
  env = { HOME: home, LOCALHARNESS_CONFIG: config };
  keyringPath = join(home, ".localharness", "keyring.json");
});

afterEach(() => {
  process.env.HOME = previousHome;
});

function io(answers: string[]) {
  const stdout = new Sink();
  const stderr = new Sink();
  return {
    stdout,
    stderr,
    env,
    keyringPath,
    prompt: async () => answers.shift(),
  };
}

const storage = (args: string[]) => parseCliOptions(["storage", ...args]).storageCommand as StorageOptions;

describe("localharness storage", () => {
  it("init shows the recovery key once; export-key, passwd and rotate work on it", { timeout: 30_000 }, async () => {
    const init = io(["first passphrase", "first passphrase"]);
    expect(await runStorageCommand(storage(["init"]), init)).toBe(0);
    const recovery = /RECOVERY KEY[^\n]*\n {2}(\S+)/u.exec(init.stdout.text)?.[1];
    expect(recovery).toMatch(/^[A-Z2-7]{4}(-[A-Z2-7]{1,4})+$/u);
    expect(init.stdout.text).not.toContain("first passphrase");

    const exported = io(["first passphrase"]);
    expect(await runStorageCommand(storage(["export-key"]), exported)).toBe(0);
    expect(exported.stdout.text.trim()).toBe(recovery);

    expect(await runStorageCommand(storage(["passwd"]), io(["first passphrase", "second passphrase", "second passphrase"]))).toBe(0);
    const wrong = io(["first passphrase"]);
    expect(await runStorageCommand(storage(["rotate"]), wrong)).toBe(1);
    expect(wrong.stderr.text).toMatch(/wrong passphrase/);
    expect(await runStorageCommand(storage(["rotate"]), io(["second passphrase"]))).toBe(0);

    const status = io([]);
    expect(await runStorageCommand(storage(["status"]), status)).toBe(0);
    expect(status.stdout.text).toMatch(/recording off, encryption required/);
    expect(status.stdout.text.match(/^ {2}[ *] [0-9a-f]{16} created/gmu)).toHaveLength(2);
    expect(await runStorageCommand(storage(["init"]), io(["x passphrase", "x passphrase"]))).toBe(1);
  });

  it("migrate encrypts the plain chats of the fake HOME, dry run first", { timeout: 30_000 }, async () => {
    await runStorageCommand(storage(["init"]), io(["migrate passphrase", "migrate passphrase"]));
    const chats = join(home, ".localharness", "transcripts");
    await mkdir(chats, { recursive: true });
    const plain = `${JSON.stringify({ type: "user_message", seq: 0, timestamp: "t", text: "old chat" })}\n`;
    await writeFile(join(chats, "2026-11-01T10-00-00-000Z-p.jsonl"), plain);

    const dry = io(["migrate passphrase"]);
    expect(await runStorageCommand(storage(["migrate", "--dry-run"]), dry)).toBe(0);
    expect(dry.stdout.text).toMatch(/would encrypt/);
    expect(await readFile(join(chats, "2026-11-01T10-00-00-000Z-p.jsonl"), "utf8")).toBe(plain);

    const real = io(["migrate passphrase"]);
    expect(await runStorageCommand(storage(["migrate"]), real)).toBe(0);
    expect(real.stdout.text).toMatch(/encrypted .*original kept as \.plain/);
    expect((await readFile(join(chats, "2026-11-01T10-00-00-000Z-p.jsonl"), "utf8")).startsWith('{"lhenc":1')).toBe(true);

    expect(await runStorageCommand(storage(["migrate", "--delete-plain"]), io(["migrate passphrase"]))).toBe(0);
    expect(await readFile(join(chats, "2026-11-01T10-00-00-000Z-p.jsonl.plain")).catch(() => "gone")).toBe("gone");
  });

  it("refuses mismatched passphrases at init and reports a missing keyring at unlock", async () => {
    const mismatch = io(["one passphrase", "two passphrase"]);
    expect(await runStorageCommand(storage(["init"]), mismatch)).toBe(1);
    expect(mismatch.stderr.text).toMatch(/differ/);
    const stderr = new Sink();
    const keys = await unlockStorage(
      { storage: { recording: "off", encryption: "required" } } as never,
      { stderr, env, keyringPath },
    );
    expect(keys).toBeUndefined();
    expect(stderr.text).toMatch(/no key yet/);
  });

  it("transcript export decrypts a chat and a run; validate reads an encrypted run", { timeout: 30_000 }, async () => {
    await runStorageCommand(storage(["init"]), io(["export passphrase", "export passphrase"]));
    const keys = (await unlockKeyring({ path: keyringPath, prompt: async () => "export passphrase" }))!;
    const store = createChatStorage({
      transcriptsDirectory: join(home, "chats"),
      runsDirectory: join(home, "runs"),
      encryption: "required",
      keys,
    });
    const chat = store.openWriter("/w/p");
    const event = { type: "user_message" as const, seq: 0, timestamp: "t", text: "sentinel words" };
    chat.listener(event);
    await chat.flush();
    expect(await readFile(chat.filePath, "utf8")).not.toContain("sentinel");

    const exported = io(["export passphrase"]);
    expect(await runTranscriptExport(chat.filePath, exported)).toBe(0);
    expect(exported.stdout.text).toBe(`${JSON.stringify(event)}\n`);

    const run = new RunEventBuffer("run-x", () => "2026-11-19T00:00:00.000Z");
    const sink = (await store.openRunSink("run-x"))!;
    const appended = new RunEventBuffer("run-x", () => "2026-11-19T00:00:00.000Z", (e) => sink.append(e));
    for (const buffer of [run, appended]) {
      buffer.append("run_started", {
        profile: "work",
        provider: { id: "llama.cpp", location: "local" },
        inputSource: "file",
        approvalMode: "deny",
      });
      buffer.append("run_finished", { outcome: "succeeded", reason: "completed", exitCode: 0 });
    }
    await sink.flush();
    await sink.close();
    const runPath = join(home, "runs", "run-x.jsonl");
    const runExport = io(["export passphrase"]);
    expect(await runTranscriptExport(runPath, runExport)).toBe(0);
    expect(runExport.stdout.text).toBe(run.toJsonl());

    const validate = parseCliOptions(["transcript", "validate", "--input", runPath]).transcriptCommand!;
    expect(await runTranscriptCommand(validate, store)).toBe(TRANSCRIPT_EXIT.valid);
    // Without the key the encrypted file cannot be read at all.
    expect(await runTranscriptCommand(validate, createChatStorage({ encryption: "required" }))).toBe(
      TRANSCRIPT_EXIT.unreadable,
    );
  });
});
