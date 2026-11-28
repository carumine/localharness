import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { transcriptsDirectory } from "@localharness/tools-node";
import { WebSession } from "../src/host/session.js";
import {
  chooseStartupChat,
  LastChatMemory,
  lastChatKey,
  openLastChat,
  openStartupChat,
  type StartupChatSession,
  StartupChatError,
} from "../src/host/startupChat.js";

const ROOT = "/anywhere/web-chat";

async function transcripts(names: Record<string, number> = {}): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "lh-startup-"));
  for (const [name, age] of Object.entries(names)) {
    const path = join(directory, name);
    await writeFile(path, `${JSON.stringify({ type: "user_message", text: name, seq: 0, timestamp: "2026-01-01T00:00:00.000Z" })}\n`);
    const when = new Date(Date.now() - age * 60_000);
    await utimes(path, when, when);
  }
  return directory;
}

const OLD = "2026-01-01T09-00-00-000Z-web-chat.jsonl";
const NEW = "2026-01-02T09-00-00-000Z-web-chat.jsonl";

describe("choosing the startup chat", () => {
  it("--resume names an existing chat, or the start fails before anything runs", async () => {
    const directory = await transcripts({ [OLD]: 10 });
    expect(await chooseStartupChat(ROOT, { resume: OLD }, undefined, directory)).toEqual({ id: OLD });
    await expect(chooseStartupChat(ROOT, { resume: NEW }, undefined, directory)).rejects.toThrow(/no such chat/);
    await expect(
      chooseStartupChat(ROOT, { resume: "2026-01-01T09-00-00-000Z-desktop-chat.jsonl" }, undefined, directory),
    ).rejects.toBeInstanceOf(StartupChatError);
  });

  it("without an option keeps the new chat", async () => {
    expect(await chooseStartupChat(ROOT, {}, undefined, await transcripts({ [OLD]: 1 }))).toEqual({});
  });

  it("--resume-last prefers the remembered chat, then the newest, then a new one", async () => {
    const directory = await transcripts({ [OLD]: 10, [NEW]: 1 });
    const memoryFile = join(await mkdtemp(join(tmpdir(), "lh-last-")), "last.json");
    const memory = new LastChatMemory(lastChatKey("qwen"), memoryFile);

    const first = await chooseStartupChat(ROOT, { resumeLast: true }, memory, directory);
    expect(first.id).toBe(NEW);
    expect(first.note).toMatch(/No chat remembered yet/);

    await memory.remember(OLD);
    expect(await chooseStartupChat(ROOT, { resumeLast: true }, memory, directory)).toEqual({ id: OLD });

    await memory.remember("2026-01-03T09-00-00-000Z-web-chat.jsonl");
    const gone = await chooseStartupChat(ROOT, { resumeLast: true }, memory, directory);
    expect(gone.id).toBe(NEW);
    expect(gone.note).toMatch(/is gone/);

    const empty = await chooseStartupChat(ROOT, { resumeLast: true }, memory, await transcripts());
    expect(empty).toEqual({ note: "No earlier chat: starting a new one." });
  });

  it("remembers one chat per startup profile, ids only", async () => {
    const memoryFile = join(await mkdtemp(join(tmpdir(), "lh-last-")), "nested", "last.json");
    const qwen = new LastChatMemory(lastChatKey("qwen"), memoryFile);
    const other = new LastChatMemory(lastChatKey(undefined), memoryFile);
    await Promise.all([qwen.remember(OLD), other.remember(NEW)]);
    await qwen.remember(NEW);
    expect(await qwen.read()).toBe(NEW);
    expect(await other.read()).toBe(NEW);
    expect(JSON.parse(await readFile(memoryFile, "utf8"))).toEqual({
      version: 1,
      chats: { qwen: NEW, "(default profile)": NEW },
    });
  });
});

describe("opening the startup chat", () => {
  function fakeSession(fresh: string, accept: boolean): StartupChatSession & { current: string } {
    const session = {
      chatRoot: ROOT,
      current: fresh,
      get chatId() {
        return session.current;
      },
      untouched: true,
      async resumeChat(id: string) {
        if (!accept) return false;
        session.current = id;
        return true;
      },
    };
    return session;
  }

  it("deletes the empty chat the session started with once the chosen one is active", async () => {
    const fresh = "2026-01-05T09-00-00-000Z-web-chat.jsonl";
    const directory = await transcripts({ [OLD]: 10, [fresh]: 0 });
    const session = fakeSession(fresh, true);
    await openStartupChat(session, OLD, directory);
    expect(session.chatId).toBe(OLD);
    expect(await readdir(directory)).toEqual([OLD]);
  });

  it("fails visibly when the chat cannot be reopened, without leaving the empty chat behind", async () => {
    const fresh = "2026-01-05T09-00-00-000Z-web-chat.jsonl";
    const directory = await transcripts({ [OLD]: 10, [fresh]: 0 });
    await expect(openStartupChat(fakeSession(fresh, false), OLD, directory)).rejects.toThrow(
      /could not be reopened/,
    );
    expect(await readdir(directory)).toEqual([OLD]);
  });
});

describe("a real session reopened at startup", () => {
  it("reopens the chat, drops its own empty one and reports every later change of chat", async () => {
    // A storage root of its own name, so this test sees only its own
    // transcripts in the shared test home.
    const base = join(tmpdir(), `lh-real-${randomUUID()}`);
    const storage = join(base, `web-chat-${randomUUID().slice(0, 8)}`);
    const home = join(base, "home");
    const config = join(home, ".localharness", "config.yaml");
    await mkdir(storage, { recursive: true });
    await mkdir(join(home, ".localharness"), { recursive: true });
    await writeFile(
      config,
      ["defaultProfile: local", "profiles:", "  local:", "    model:", "      apiBase: http://127.0.0.1:1/v1", "      model: test-model", ""].join("\n"),
    );
    const suffix = `-${storage.split("/").pop()}.jsonl`;
    const stored = `2026-01-01T09-00-00-000Z${suffix}`;
    await mkdir(transcriptsDirectory(), { recursive: true });
    await writeFile(
      join(transcriptsDirectory(), stored),
      [
        { type: "chat_profile", profile: "local", seq: 0, timestamp: "2026-01-01T09:00:00.000Z" },
        { type: "user_message", text: "the chat to come back to", seq: 1, timestamp: "2026-01-01T09:00:01.000Z" },
      ].map((event) => `${JSON.stringify(event)}\n`).join(""),
    );

    const session = await WebSession.create(
      {
        workspaceRoot: storage,
        mode: "chat",
        env: { ...process.env, LOCALHARNESS_CONFIG: config, LOCALHARNESS_PROFILE: "local" },
      },
      () => undefined,
    );
    try {
      const fresh = session.chatId;
      expect(session.untouched).toBe(true);
      expect(session.profile).toBe("local");
      await openStartupChat(session, stored);
      expect(session.chatId).toBe(stored);
      expect(session.untouched).toBe(false);
      const ours = (await readdir(transcriptsDirectory())).filter((name) => name.endsWith(suffix));
      expect(ours).toEqual([stored]);
      expect(ours).not.toContain(fresh);

      const changes: string[] = [];
      session.onChatChange((id) => changes.push(id));
      expect(await session.newChat()).toBe(true);
      expect(await session.resumeChat(stored)).toBe(true);
      expect(changes).toEqual([expect.stringMatching(new RegExp(`${suffix}$`)), stored]);
    } finally {
      await session.dispose();
    }
  });
});

describe("--resume-last falls back instead of failing", () => {
  function pickySession(fresh: string, accepted: Set<string>): StartupChatSession & { current: string } {
    const session = {
      chatRoot: ROOT,
      current: fresh,
      get chatId() {
        return session.current;
      },
      untouched: true,
      async resumeChat(id: string) {
        if (!accepted.has(id)) return false;
        session.current = id;
        return true;
      },
    };
    return session;
  }

  it("warns and reopens the newest other chat when the remembered one will not open", async () => {
    const fresh = "2026-01-05T09-00-00-000Z-web-chat.jsonl";
    const directory = await transcripts({ [OLD]: 10, [NEW]: 5, [fresh]: 0 });
    const session = pickySession(fresh, new Set([OLD]));
    const warnings: string[] = [];
    const note = await openLastChat(session, NEW, (line) => warnings.push(line), directory);
    expect(session.chatId).toBe(OLD);
    expect(warnings).toEqual([`chat ${NEW} could not be reopened: it is empty or cannot be read: reopening the newest other chat, ${OLD}.`]);
    expect(note).toBe(warnings[0]);
    // The empty chat of the session goes once another chat is active.
    expect((await readdir(directory)).sort()).toEqual([OLD, NEW].sort());
  });

  it("stays on a new chat, without throwing, when no chat opens", async () => {
    const fresh = "2026-01-05T09-00-00-000Z-web-chat.jsonl";
    const directory = await transcripts({ [OLD]: 10, [NEW]: 5, [fresh]: 0 });
    const session = pickySession(fresh, new Set());
    const warnings: string[] = [];
    await expect(openLastChat(session, NEW, (line) => warnings.push(line), directory)).resolves.toMatch(/starting a new one\.$/u);
    expect(session.chatId).toBe(fresh);
    expect(warnings.at(-1)).toMatch(/starting a new one\.$/u);
    // The new chat the session stays on is kept.
    expect(await readdir(directory)).toContain(fresh);
  });

  it("says nothing when the remembered chat opens", async () => {
    const fresh = "2026-01-05T09-00-00-000Z-web-chat.jsonl";
    const directory = await transcripts({ [OLD]: 10, [fresh]: 0 });
    const warnings: string[] = [];
    expect(await openLastChat(pickySession(fresh, new Set([OLD])), OLD, (line) => warnings.push(line), directory)).toBeUndefined();
    expect(warnings).toEqual([]);
  });

  it("an explicit --resume still fails when the chat will not open", async () => {
    const fresh = "2026-01-05T09-00-00-000Z-web-chat.jsonl";
    const directory = await transcripts({ [OLD]: 10, [fresh]: 0 });
    await expect(openStartupChat(pickySession(fresh, new Set()), OLD, directory)).rejects.toBeInstanceOf(StartupChatError);
    await expect(chooseStartupChat(ROOT, { resume: NEW }, undefined, directory)).rejects.toBeInstanceOf(StartupChatError);
  });

  it("a real session: an empty remembered transcript falls back to the newest readable chat", async () => {
    const base = join(tmpdir(), `lh-real-${randomUUID()}`);
    const storage = join(base, `web-chat-${randomUUID().slice(0, 8)}`);
    const home = join(base, "home");
    const config = join(home, ".localharness", "config.yaml");
    await mkdir(storage, { recursive: true });
    await mkdir(join(home, ".localharness"), { recursive: true });
    await writeFile(
      config,
      ["defaultProfile: local", "profiles:", "  local:", "    model:", "      apiBase: http://127.0.0.1:1/v1", "      model: test-model", ""].join("\n"),
    );
    const suffix = `-${storage.split("/").pop()}.jsonl`;
    const good = `2026-01-01T09-00-00-000Z${suffix}`;
    const broken = `2026-01-02T09-00-00-000Z${suffix}`;
    await mkdir(transcriptsDirectory(), { recursive: true });
    await writeFile(
      join(transcriptsDirectory(), good),
      [
        { type: "chat_profile", profile: "local", seq: 0, timestamp: "2026-01-01T09:00:00.000Z" },
        { type: "user_message", text: "still here", seq: 1, timestamp: "2026-01-01T09:00:01.000Z" },
      ].map((event) => `${JSON.stringify(event)}\n`).join(""),
    );
    await writeFile(join(transcriptsDirectory(), broken), "");
    const session = await WebSession.create(
      { workspaceRoot: storage, mode: "chat", env: { ...process.env, LOCALHARNESS_CONFIG: config, LOCALHARNESS_PROFILE: "local" } },
      () => undefined,
    );
    try {
      const warnings: string[] = [];
      await openLastChat(session, broken, (line) => warnings.push(line));
      expect(session.chatId).toBe(good);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(`chat ${broken} could not be reopened`);
      expect(warnings[0]).toContain(`reopening the newest other chat, ${good}`);
    } finally {
      await session.dispose();
    }
  });
});
