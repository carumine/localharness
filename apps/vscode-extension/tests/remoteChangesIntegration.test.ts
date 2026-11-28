/**
 * The host's changes in remote mode, end to end on loopback: the real
 * WebSession in workspace mode, the real HTTP adapter of apps/web with a
 * shared token, the scripted model of test/fake-provider writing a file through
 * the real tools, and the editor's controller listing it, opening its diff and
 * undoing it.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
// @ts-expect-error -- plain ESM test helper without type declarations
import { startFakeProvider } from "../../../test/fake-provider/server.mjs";
// @ts-expect-error -- plain ESM test helper without type declarations
import { say, writeFile as writeFileTurn } from "../../../test/fake-provider/scripts.mjs";
import { RemoteChatController } from "../src/remote/remoteChat.js";
import { parseRemoteDiffUri, REMOTE_DIFF_SCHEME } from "../src/remote/remoteChanges.js";
import { parseRemoteUrl, type RemoteTarget } from "../src/remote/remoteUrl.js";
import { until } from "./remoteFakeHost.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readFile: ((path: unknown, ...rest: unknown[]) =>
      String(path).endsWith("client.js")
        ? Promise.resolve("/* client */")
        : (actual.readFile as (...args: unknown[]) => Promise<unknown>)(path, ...rest)) as typeof actual.readFile,
  };
});

const { EventBroker, startWebServer } = await import("../../web/src/host/server.js");
const { WebSession } = await import("../../web/src/host/session.js");

type Posted = Record<string, unknown> & { type: string };

describe("remote changes against a real localharness-web", () => {
  const token = "integration-token-0123456789abcdef";
  let root: string;
  let workspace: string;
  let provider: { apiBase: string; close(): Promise<void> };
  let session: InstanceType<typeof WebSession>;
  let server: Awaited<ReturnType<typeof startWebServer>>;
  let target: RemoteTarget;
  let controller: RemoteChatController | undefined;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "lh-remote-changes-"));
    workspace = join(root, "project");
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, "notes.txt"), "before\n");
    provider = await startFakeProvider({
      model: "fake-model",
      turns: [writeFileTurn("notes.txt", ["after"], { id: "call_notes" }), say("done")],
    });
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
        "      fileWritesPolicy: allow",
        "      terminalPolicy: deny",
        "",
      ].join("\n"),
      "utf8",
    );
    const broker = new EventBroker();
    session = await WebSession.create(
      {
        workspaceRoot: workspace,
        mode: "workspace",
        env: { ...process.env, HOME: home, USERPROFILE: home, LOCALHARNESS_CONFIG: config, LOCALHARNESS_PROFILE: "local" },
      },
      (message) => broker.publish(message),
    );
    server = await startWebServer(session, broker, 0, { host: "127.0.0.1", allowedHosts: [], authToken: token });
    const parsed = parseRemoteUrl(server.origin);
    if (!parsed?.ok) throw new Error(`unexpected origin ${server.origin}`);
    target = parsed.target;
  });

  afterAll(async () => {
    controller?.dispose();
    await server?.close();
    await session?.dispose();
    await provider?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it("lists the change, shows its before and after, and undoes it on the host", async () => {
    const posted: Posted[] = [];
    const diffs: Array<{ left: string; right: string }> = [];
    controller = new RemoteChatController(
      target,
      {
        post: (message) => posted.push(message as Posted),
        copyToClipboard: () => undefined,
        notifyWarning: () => undefined,
        confirmWarning: async () => false,
        openDiff: (left, right) => {
          diffs.push({ left, right });
        },
        confirmUndo: async () => true,
      },
      { authToken: token },
    );
    const of = (type: string) => posted.filter((message) => message.type === type);
    controller.handleWebviewMessage({ type: "webview_ready" });
    await until(() => of("chat_reset").length > 0, 5_000, "bootstrap");

    controller.handleWebviewMessage({ type: "user_message", text: "update the notes" });
    await until(() => of("turn_done").length > 0, 10_000, "turn done");
    expect(await readFile(join(workspace, "notes.txt"), "utf8")).toBe("after\n");
    const withChange = () =>
      of("remote_changes").filter((message) => (message.changes as unknown[]).length === 1);
    await until(() => withChange().length > 0, 5_000, "change card");
    const change = (withChange().at(-1)!.changes as Array<Record<string, any>>)[0]!;
    expect(change).toMatchObject({
      callId: "call_notes",
      tool: "write_file",
      diff: true,
      undo: "next",
      files: [{ path: "notes.txt", change: "modified" }],
    });

    controller.handleWebviewMessage({ type: "remote_change_diff", id: change.id, path: "notes.txt" });
    await until(() => diffs.length > 0, 5_000, "diff");
    const text = async (uri: string) => {
      const [path, query] = uri.slice(`${REMOTE_DIFF_SCHEME}:`.length).split("?");
      const parsed = parseRemoteDiffUri({ path: decodeURIComponent(path!), query: query! })!;
      return controller!.changeContent(parsed.id, parsed.path, parsed.side);
    };
    expect(await text(diffs[0]!.left)).toBe("before\n");
    expect(await text(diffs[0]!.right)).toBe("after\n");

    controller.handleWebviewMessage({ type: "remote_change_undo", id: change.id });
    await until(() => of("command_output").some((message) => message.title === "Changes"), 5_000, "undo result");
    expect(of("command_output").find((message) => message.title === "Changes")).toMatchObject({ ok: true });
    expect(await readFile(join(workspace, "notes.txt"), "utf8")).toBe("before\n");
    // The transcript records it, and every device redraws an empty list.
    await until(
      () => posted.some((message) => message.type === "event" && (message.event as { type?: string }).type === "workspace_undo"),
      5_000,
      "workspace_undo event",
    );
    await until(() => (of("remote_changes").at(-1)!.changes as unknown[]).length === 0, 5_000, "empty list");
  }, 30_000);
});
