import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error -- plain ESM test helper without type declarations
import { startFakeProvider } from "../../../test/fake-provider/server.mjs";
// @ts-expect-error -- plain ESM test helper without type declarations
import { say } from "../../../test/fake-provider/scripts.mjs";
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
 * A chat reopened under another profile must not send the reasoning the first
 * endpoint wrote to the second one: the rebuild is the plain one, as before.
 */
describe("web session reopened under another profile", () => {
  let root: string;
  let workspace: string;
  let config: string;
  let home: string;
  let provider: FakeProvider;
  const sessions: WebSession[] = [];

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "lh-web-profile-"));
    workspace = join(root, "project");
    await mkdir(workspace, { recursive: true });
    provider = (await startFakeProvider({
      model: "fake-model",
      turns: [
        say("first answer", { reasoning: "local thoughts" }),
        say("second answer", { reasoning: "other thoughts" }),
        say("third answer", { reasoning: "local again" }),
      ],
    })) as FakeProvider;
    home = join(root, "home");
    await mkdir(join(home, ".localharness"), { recursive: true });
    config = join(home, ".localharness", "config.yaml");
    const profile = (name: string) => [
      `  ${name}:`,
      "    model:",
      `      apiBase: ${provider.apiBase}`,
      "      model: fake-model",
      "    tools:",
      "      fileWritesPolicy: ask",
      "      terminalPolicy: deny",
    ];
    await writeFile(
      config,
      ["defaultProfile: local", "profiles:", ...profile("local"), ...profile("other"), ""].join("\n"),
      "utf8",
    );
  });

  afterAll(async () => {
    for (const session of sessions) await session.dispose();
    await provider?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  async function open(profile: string, published: Array<{ type: string; event?: any }>): Promise<WebSession> {
    const env = { ...process.env, HOME: home, USERPROFILE: home, LOCALHARNESS_CONFIG: config, LOCALHARNESS_PROFILE: profile };
    const session = await WebSession.create(
      { workspaceRoot: workspace, mode: "workspace", env },
      (message) => published.push(message as { type: string; event?: any }),
    );
    sessions.push(session);
    return session;
  }

  const messagesOf = (request: RecordedRequest | undefined) => request?.body?.messages ?? [];
  const rebuilds = (published: Array<{ type: string; event?: any }>) =>
    published.filter((message) => message.type === "event" && message.event?.type === "history_rebuilt").map((message) => message.event);

  it("rebuilds without reasoning under another profile, exactly under its own", async () => {
    const first = await open("local", []);
    expect(first.submit("start")).toBe(true);
    await until(() => !first.busy, "first turn");
    const chatId = first.chatId;
    await first.dispose();
    sessions.splice(sessions.indexOf(first), 1);

    // Opened while another profile is active: plain rebuild, no reasoning sent.
    const otherPublished: Array<{ type: string; event?: any }> = [];
    const other = await open("other", otherPublished);
    expect(await other.resumeChat(chatId)).toBe(true);
    expect(rebuilds(otherPublished)).toEqual([
      expect.objectContaining({ surface: "web", cause: "profile_switch", exact: false, reasoningMessages: 0, reminders: 0 }),
    ]);
    expect(other.submit("next")).toBe(true);
    await until(() => !other.busy, "second turn");
    const underOther = messagesOf(provider.chatRequests().at(-1));
    expect(underOther.some((message) => message.content === "first answer")).toBe(true);
    expect(underOther.some((message) => typeof message.reasoning_content === "string")).toBe(false);
    await other.dispose();
    sessions.splice(sessions.indexOf(other), 1);

    // Back under "local": the chat last ran under "other", so this is a
    // switch too, and the reasoning "other" wrote does not come back either.
    const backPublished: Array<{ type: string; event?: any }> = [];
    const back = await open("local", backPublished);
    expect(await back.resumeChat(chatId)).toBe(true);
    expect(rebuilds(backPublished)).toEqual([
      expect.objectContaining({ cause: "profile_switch", exact: false, reasoningMessages: 0 }),
    ]);
    // Reopened again under the profile it now ran on: exact, and the
    // reasoning written before the switches stays out.
    await back.dispose();
    sessions.splice(sessions.indexOf(back), 1);
    const againPublished: Array<{ type: string; event?: any }> = [];
    const again = await open("local", againPublished);
    expect(await again.resumeChat(chatId)).toBe(true);
    expect(rebuilds(againPublished)).toEqual([
      expect.objectContaining({ cause: "reopen", exact: true, reasoningMessages: 0 }),
    ]);
  });
});
