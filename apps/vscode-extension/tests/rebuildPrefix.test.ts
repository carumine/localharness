/**
 * A chat reopened from the history (after a window reload, say) must send the
 * provider a request whose prefix is the last one sent before: the reasoning
 * and the plan reminder included, or llama-server reads the whole
 * conversation again. The rebuild trace is held like the provenance line, so
 * opening a chat only to read it leaves its file as it was.
 */
import { mkdtemp, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, type LocalHarnessConfig } from "@localharness/core";
import { createChatStorage } from "@localharness/tools-node";
import type { TranscriptEvent } from "@localharness/protocol";
import { startFakeProvider } from "../../../test/fake-provider/server.mjs";
import { callTool, say } from "../../../test/fake-provider/scripts.mjs";
import { ChatSession, type ResumedChat } from "../src/chat/session.js";

interface RecordedRequest {
  body?: { messages?: Array<Record<string, unknown>> };
}

let root: string;
let transcripts: string;
let workspaceRoot: string;
let provider: { apiBase: string; chatRequests(): RecordedRequest[]; close(): Promise<void> };
let config: LocalHarnessConfig;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "lh-vscode-rebuild-"));
  transcripts = join(root, "transcripts");
  workspaceRoot = join(root, "workspace");
  await mkdir(transcripts, { recursive: true });
  await mkdir(workspaceRoot, { recursive: true });
  provider = (await startFakeProvider({
    model: "fake-model",
    turns: [
      callTool(
        "update_plan",
        { items: [{ id: "a", title: "look around", status: "in_progress" }] },
        { id: "call_plan", reasoning: "a plan first" },
      ),
      say("first answer", { reasoning: "the plan is set" }),
      say("second answer", { reasoning: "after the reopen" }),
    ],
  })) as typeof provider;
  config = {
    ...DEFAULT_CONFIG,
    model: { ...DEFAULT_CONFIG.model, apiBase: provider.apiBase, model: "fake-model" },
  };
});

afterAll(async () => {
  await provider?.close();
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function newSession(resume?: ResumedChat): ChatSession {
  return new ChatSession(
    () => true,
    workspaceRoot,
    config,
    "test-profile",
    undefined,
    { systemMessage: "Test prompt." },
    resume,
    [],
    undefined,
    undefined,
    createChatStorage({ transcriptsDirectory: transcripts, runsDirectory: join(root, "runs") }),
  );
}

async function storedEvents(file: string): Promise<TranscriptEvent[]> {
  const text = await readFile(join(transcripts, file), "utf8");
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as TranscriptEvent);
}

const messagesOf = (request: RecordedRequest | undefined) => request?.body?.messages ?? [];

describe("a chat reopened in the editor", () => {
  it("keeps the provider's prefix, and writes its trace only with the next turn", async () => {
    const first = newSession();
    first.start();
    await first.handleUserMessage("start");
    await first.flush();
    await first.dispose();
    const before = messagesOf(provider.chatRequests().at(-1));
    expect(before.some((message) => typeof message.reasoning_content === "string")).toBe(true);
    expect(before.some((message) => String(message.content).includes("<host-policy-reminder>"))).toBe(true);

    const [file] = await readdir(transcripts);
    const events = await storedEvents(file!);
    const resume = { filePath: join(transcripts, file!), events, written: events.length };

    // Opened to read and closed: the file is as it was.
    const reader = newSession(resume);
    reader.start();
    await reader.dispose();
    expect(await storedEvents(file!)).toEqual(events);

    const reopened = newSession(resume);
    reopened.start();
    await reopened.handleUserMessage("again");
    await reopened.flush();
    const after = messagesOf(provider.chatRequests().at(-1));
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after[before.length]).toMatchObject({ role: "assistant", content: "first answer", reasoning_content: "the plan is set" });

    const written = await storedEvents(file!);
    const trace = written.slice(events.length);
    expect(trace[0]).toMatchObject({
      type: "history_rebuilt",
      surface: "vscode",
      cause: "reopen",
      exact: true,
      reasoningMessages: 2,
      reminders: 1,
    });
    expect(trace[1]?.type).toBe("user_message");
    await reopened.dispose();
  });
});
