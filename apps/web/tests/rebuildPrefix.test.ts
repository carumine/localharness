import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error -- plain ESM test helper without type declarations
import { startFakeProvider } from "../../../test/fake-provider/server.mjs";
// @ts-expect-error -- plain ESM test helper without type declarations
import { callTool, say } from "../../../test/fake-provider/scripts.mjs";
import { WebSession } from "../src/host/session.js";

interface RecordedRequest {
  path: string;
  body?: { messages?: Array<Record<string, unknown>> };
}

interface FakeProvider {
  apiBase: string;
  chatRequests(): RecordedRequest[];
  close(): Promise<void>;
}

async function until(predicate: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/*
 * The web host rebuilds its orchestrator from the transcript when a session
 * policy changes and when it reopens a chat after a restart. On the same
 * endpoint the next request must have the previous one as its prefix — the
 * reasoning and the plan reminder included — or llama-server reads the whole
 * conversation again. The transcript says why each rebuild happened.
 */
describe("web session rebuilt on the same endpoint", () => {
  let root: string;
  let workspace: string;
  let env: NodeJS.ProcessEnv;
  let provider: FakeProvider;
  const sessions: WebSession[] = [];

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "lh-web-rebuild-"));
    workspace = join(root, "project");
    await mkdir(workspace, { recursive: true });
    provider = (await startFakeProvider({
      model: "fake-model",
      turns: [
        callTool(
          "update_plan",
          { items: [{ id: "a", title: "look around", status: "in_progress" }] },
          { id: "call_plan", reasoning: "a plan first" },
        ),
        say("first answer", { reasoning: "the plan is set" }),
        say("second answer", { reasoning: "after the policy change" }),
        say("third answer", { reasoning: "after the restart" }),
      ],
    })) as FakeProvider;
    const home = join(root, "home");
    await mkdir(join(home, ".localharness"), { recursive: true });
    const config = join(home, ".localharness", "config.yaml");
    await writeFile(
      config,
      [
        "defaultProfile: local",
        "profiles:",
        "  local:",
        "    model:",
        `      apiBase: ${provider.apiBase}`,
        "      model: fake-model",
        "    tools:",
        "      fileWritesPolicy: ask",
        "      terminalPolicy: deny",
        "",
      ].join("\n"),
      "utf8",
    );
    env = { ...process.env, HOME: home, USERPROFILE: home, LOCALHARNESS_CONFIG: config, LOCALHARNESS_PROFILE: "local" };
  });

  afterAll(async () => {
    for (const session of sessions) await session.dispose();
    await provider?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  async function open(published: Array<{ type: string; event?: { type: string } }>): Promise<WebSession> {
    const session = await WebSession.create(
      { workspaceRoot: workspace, mode: "workspace", env },
      (message) => published.push(message as { type: string; event?: { type: string } }),
    );
    sessions.push(session);
    return session;
  }

  const messagesOf = (request: RecordedRequest | undefined) => request?.body?.messages ?? [];
  const rebuilds = (published: Array<{ type: string; event?: any }>) =>
    published.filter((message) => message.type === "event" && message.event?.type === "history_rebuilt").map((message) => message.event);

  it("keeps the prefix across a permission change and a restart, and traces both", async () => {
    const firstPublished: Array<{ type: string; event?: any }> = [];
    const first = await open(firstPublished);
    expect(first.submit("start")).toBe(true);
    await until(() => !first.busy, "first turn");
    const beforeChange = messagesOf(provider.chatRequests().at(-1));
    expect(beforeChange.some((message) => typeof message.reasoning_content === "string")).toBe(true);
    expect(beforeChange.some((message) => String(message.content).includes("<host-policy-reminder>"))).toBe(true);

    // A policy change in the same chat and the same process: the new policy
    // applies from the next turn, and the conversation is the one sent.
    expect(first.setPermissionMode("allow")).toBe(true);
    expect(first.submit("next")).toBe(true);
    await until(() => !first.busy, "second turn");
    const afterChange = messagesOf(provider.chatRequests().at(-1));
    expect(afterChange.slice(0, beforeChange.length)).toEqual(beforeChange);
    expect(afterChange[beforeChange.length]).toMatchObject({ role: "assistant", content: "first answer", reasoning_content: "the plan is set" });
    expect(rebuilds(firstPublished)).toEqual([
      expect.objectContaining({ surface: "web", cause: "permission_mode", exact: true, reasoningMessages: 2, reminders: 1 }),
    ]);

    // Reopening the chat that is already active rebuilds nothing.
    const chatId = first.chatId;
    expect(await first.resumeChat(chatId)).toBe(true);
    expect(rebuilds(firstPublished)).toHaveLength(1);

    // The host restarts and comes back on the chat it had.
    await first.dispose();
    sessions.splice(sessions.indexOf(first), 1);
    const secondPublished: Array<{ type: string; event?: any }> = [];
    const second = await open(secondPublished);
    expect(await second.resumeChat(chatId, "reload")).toBe(true);
    expect(second.submit("again")).toBe(true);
    await until(() => !second.busy, "third turn");
    const afterRestart = messagesOf(provider.chatRequests().at(-1));
    expect(afterRestart.slice(0, afterChange.length)).toEqual(afterChange);
    expect(afterRestart[afterChange.length]).toMatchObject({ role: "assistant", content: "second answer", reasoning_content: "after the policy change" });
    expect(rebuilds(secondPublished)).toEqual([
      expect.objectContaining({ surface: "web", cause: "reload", exact: true, reasoningMessages: 3, reminders: 1 }),
    ]);
    // The raw reasoning stays on the host: stored for the rebuild above, never
    // sent to the devices.
    for (const published of [firstPublished, secondPublished]) {
      expect(published.some((message) => message.type === "event" && message.event?.type === "reasoning_replay")).toBe(false);
    }
    // The restored reminder still stands after the restart: none is placed again.
    expect(firstPublished.filter((message) => message.event?.type === "reminder_placed")).toHaveLength(1);
    expect(secondPublished.filter((message) => message.event?.type === "reminder_placed")).toHaveLength(0);
    expect(second.snapshot().events.some((event) => event.type === "reasoning_replay")).toBe(false);
  });
});
