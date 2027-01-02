import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join, parse } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error -- plain ESM test helper without type declarations
import { startFakeProvider } from "../../../test/fake-provider/server.mjs";
// @ts-expect-error -- plain ESM test helper without type declarations
import { callTool, say, writeFile as writeFileTurn } from "../../../test/fake-provider/scripts.mjs";
import { listChats } from "@localharness/tools-node";
import { WebSession } from "../src/host/session.js";
import { LastChatMemory, lastChatKey } from "../src/host/startupChat.js";
import { resolveWorkspaceDirectory, workspaceChatRoot, WorkspaceError } from "../src/host/workspace.js";

interface FakeProvider {
  apiBase: string;
  close(): Promise<void>;
}

interface Fixture {
  root: string;
  workspace: string;
  session: WebSession;
  provider: FakeProvider;
  published: Array<Record<string, any>>;
}

const fixtures: Fixture[] = [];
const roots: string[] = [];

async function until(predicate: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function fixture(
  turns: any[],
  options: { filesPolicy?: string; workspace?: string } = {},
): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "lh-web-workspace-"));
  roots.push(root);
  const home = join(root, "home");
  const workspace = options.workspace ?? join(root, "project");
  await mkdir(join(home, ".localharness"), { recursive: true });
  await mkdir(workspace, { recursive: true });
  const provider = (await startFakeProvider({ model: "fake-model", turns })) as FakeProvider;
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
      `      fileWritesPolicy: ${options.filesPolicy ?? "allow"}`,
      "      terminalPolicy: deny",
      "",
    ].join("\n"),
    "utf8",
  );
  const published: Array<Record<string, any>> = [];
  let session: WebSession | undefined;
  session = await WebSession.create(
    {
      workspaceRoot: workspace,
      mode: "workspace",
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        LOCALHARNESS_CONFIG: config,
        LOCALHARNESS_PROFILE: "local",
        LOCALHARNESS_API_BASE: provider.apiBase,
      },
    },
    (message) => {
      const publishedMessage = message as Record<string, any>;
      published.push(publishedMessage);
      if (publishedMessage.type === "decision_requested" && publishedMessage.decision?.kind === "tool") {
        const id = publishedMessage.decision.id as string;
        queueMicrotask(() => session?.decide(id, "allow_once"));
      }
    },
  );
  const current = { root, workspace, session, provider, published };
  fixtures.push(current);
  return current;
}

async function finish(current: Fixture): Promise<void> {
  const before = current.published.length;
  expect(current.session.submit("run the scripted turn")).toBe("started");
  await until(
    () => current.published.slice(before).some((message) => message.type === "turn_done"),
    "the scripted turn",
  );
}

afterEach(async () => {
  for (const current of fixtures.splice(0).reverse()) {
    await current.session.dispose();
    await current.provider.close();
  }
  for (const root of roots.splice(0).reverse()) {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("a project workspace session", () => {
  it("reads an absolute path inside the project and refuses one outside it", async () => {
    const paths = await mkdtemp(join(tmpdir(), "lh-web-read-paths-"));
    roots.push(paths);
    const project = join(paths, "project");
    const outside = join(paths, "outside.txt");
    await mkdir(project, { recursive: true });
    await writeFile(join(project, "inside.txt"), "inside contents\n", "utf8");
    await writeFile(outside, "outside contents\n", "utf8");
    const current = await fixture(
      [
        callTool("read_file", { path: join(project, "inside.txt") }, { id: "inside" }),
        callTool("read_file", { path: outside }, { id: "outside" }),
        say("read finished"),
      ],
      { workspace: project },
    );

    await finish(current);

    const events = JSON.stringify(current.session.snapshot().events);
    expect(events).toContain("inside contents");
    expect(events).toContain("PATH_OUTSIDE_WORKSPACE");
    expect(events).not.toContain("outside contents");
  });

  it("writes an approved file into the project", async () => {
    const current = await fixture(
      [writeFileTurn("approved.txt", ["approved"], { id: "write" }), say("written")],
      { filesPolicy: "ask" },
    );

    await finish(current);

    await expect(readFile(join(current.workspace, "approved.txt"), "utf8")).resolves.toBe("approved\n");
    expect(current.published.some((message) => message.type === "decision_requested")).toBe(true);
  });

  it("keeps transcript namespaces and last-chat memory apart for equal basenames", async () => {
    const root = await mkdtemp(join(tmpdir(), "lh-web-isolation-"));
    roots.push(root);
    const first = join(root, "one", "project");
    const second = join(root, "two", "project");
    const firstRoot = workspaceChatRoot(first);
    const secondRoot = workspaceChatRoot(second);
    expect(firstRoot).not.toBe(secondRoot);
    const directory = join(root, "transcripts");
    await mkdir(directory, { recursive: true });
    const stamp = "2026-09-07T10-00-00-000Z";
    const firstId = `${stamp}-${basename(firstRoot)}.jsonl`;
    const secondId = `${stamp}-${basename(secondRoot)}.jsonl`;
    const event = (text: string) =>
      `${JSON.stringify({ type: "user_message", text, seq: 0, timestamp: new Date().toISOString() })}\n`;
    await writeFile(join(directory, firstId), event("first project"), "utf8");
    await writeFile(join(directory, secondId), event("second project"), "utf8");

    expect((await listChats(firstRoot, directory)).map((chat) => chat.id)).toEqual([firstId]);
    expect((await listChats(secondRoot, directory)).map((chat) => chat.id)).toEqual([secondId]);

    const memoryFile = join(root, "last-chat.json");
    const firstMemory = new LastChatMemory(lastChatKey("local", firstRoot), memoryFile);
    const secondMemory = new LastChatMemory(lastChatKey("local", secondRoot), memoryFile);
    await firstMemory.remember(firstId);
    await secondMemory.remember(secondId);
    await expect(firstMemory.read()).resolves.toBe(firstId);
    await expect(secondMemory.read()).resolves.toBe(secondId);
    const privateMemory = new LastChatMemory(lastChatKey("local"), memoryFile);
    await expect(privateMemory.read()).resolves.toBeUndefined();
  });
});

describe("workspace directory validation", () => {
  it("rejects missing paths, files, the disk root and the whole home", async () => {
    const root = await mkdtemp(join(tmpdir(), "lh-web-validation-"));
    roots.push(root);
    const file = join(root, "not-a-directory");
    await writeFile(file, "x", "utf8");
    await expect(resolveWorkspaceDirectory(join(root, "missing"))).rejects.toBeInstanceOf(WorkspaceError);
    await expect(resolveWorkspaceDirectory(file)).rejects.toBeInstanceOf(WorkspaceError);
    await expect(resolveWorkspaceDirectory(parse(root).root)).rejects.toThrow(/filesystem root/);
    await expect(resolveWorkspaceDirectory(homedir())).rejects.toThrow(/home directory/);
  });

  it("resolves a symlink to the same project identity", async () => {
    const root = await mkdtemp(join(tmpdir(), "lh-web-symlink-"));
    roots.push(root);
    const project = join(root, "project");
    const link = join(root, "link");
    await mkdir(project, { recursive: true });
    await symlink(project, link, "dir");
    await expect(resolveWorkspaceDirectory(link)).resolves.toBe(await realpath(project));
    expect(workspaceChatRoot(await resolveWorkspaceDirectory(link))).toBe(workspaceChatRoot(await realpath(project)));
  });
});
