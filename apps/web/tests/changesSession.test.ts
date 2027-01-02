import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error -- plain ESM test helper without type declarations
import { startFakeProvider } from "../../../test/fake-provider/server.mjs";
// @ts-expect-error -- plain ESM test helper without type declarations
import { neverEnds, say, writeFile as writeFileTurn } from "../../../test/fake-provider/scripts.mjs";
import { WebSession } from "../src/host/session.js";

interface FakeProvider {
  apiBase: string;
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
 * The change journal inside a real web session: a scripted model writes files
 * through the real tools, and the routes' session methods list, serve and undo
 * them under the session's rules — refused during a turn, refused where the
 * profile denies writes, newest first, recorded in the transcript.
 */
describe("web session changes", () => {
  let root: string;
  let workspace: string;
  let provider: FakeProvider;
  let session: WebSession;
  const published: Array<{ type: string }> = [];

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "lh-web-changes-"));
    workspace = join(root, "project");
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, "keep.txt"), "untouched\n");
    provider = (await startFakeProvider({
      model: "fake-model",
      turns: [
        writeFileTurn("notes.txt", ["one"], { id: "call_w1" }),
        say("written"),
        writeFileTurn("src/other.txt", ["two"], { id: "call_w2" }),
        say("again"),
        neverEnds(),
      ],
    })) as FakeProvider;
    const home = join(root, "home");
    await mkdir(join(home, ".localharness"), { recursive: true });
    const config = join(home, ".localharness", "config.yaml");
    const profile = (name: string, files: string) => [
      `  ${name}:`,
      "    model:",
      `      apiBase: ${provider.apiBase}`,
      "      model: fake-model",
      "    tools:",
      `      fileWritesPolicy: ${files}`,
      "      terminalPolicy: deny",
    ];
    await writeFile(
      config,
      ["defaultProfile: open", "profiles:", ...profile("open", "allow"), ...profile("locked", "deny"), ""].join("\n"),
      "utf8",
    );
    session = await WebSession.create(
      {
        workspaceRoot: workspace,
        mode: "workspace",
        env: { ...process.env, HOME: home, USERPROFILE: home, LOCALHARNESS_CONFIG: config, LOCALHARNESS_PROFILE: "open" },
      },
      (message) => published.push(message as { type: string }),
    );
  });

  afterAll(async () => {
    await session?.dispose();
    await provider?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it("lists, serves and undoes the agent's changes under the session's rules", async () => {
    expect(session.changesView()).toMatchObject({ available: true, changes: [], undo: { allowed: true } });

    // Two turns, two verified writes.
    expect(session.submit("write the notes")).toBe("started");
    await until(() => !session.busy, "first turn");
    expect(session.submit("and another")).toBe("started");
    await until(() => !session.busy, "second turn");
    expect(published.filter((message) => message.type === "changes_updated").length).toBe(2);
    const view = session.changesView();
    if (!view.available) throw new Error("changes unavailable");
    expect(view.changes.map((change) => [change.callId, change.files[0]!.path, change.undo])).toEqual([
      ["call_w1", "notes.txt", "earlier"],
      ["call_w2", "src/other.txt", "next"],
    ]);
    const [first, second] = view.changes;
    expect(session.changeFile(first!.id, "notes.txt", "before")).toMatchObject({ status: "ok", exists: false });
    expect(session.changeFile(first!.id, "notes.txt", "after")).toMatchObject({ status: "ok", content: "one\n" });
    expect(session.changeFile(first!.id, "keep.txt", "after")).toEqual({ status: "not_found" });

    // During a turn: refused, nothing written.
    expect(session.submit("keep going")).toBe("started");
    await until(() => session.busy, "turn running");
    expect(session.changesView()).toMatchObject({ undo: { allowed: false } });
    expect(await session.undoChanges({ all: true })).toMatchObject({ ok: false, code: "busy" });
    session.cancel();
    await until(() => !session.busy, "turn stopped");

    // A profile that denies writes cannot be bypassed by an Undo, not even
    // under the session's "allow" (the profile's deny holds).
    expect(await session.switchProfile("locked")).toBe(true);
    const denied = await session.undoChanges({ id: second!.id });
    expect(denied).toMatchObject({ ok: false, code: "writes_denied" });
    expect(denied.ok ? "" : denied.error).toMatch(/the profile denies file writes/);
    expect(session.setPermissionMode("allow")).toBe(true);
    expect(await session.undoChanges({ all: true })).toMatchObject({ ok: false, code: "writes_denied" });
    expect(session.changesView()).toMatchObject({ undo: { allowed: false } });
    expect(await readFile(join(workspace, "src", "other.txt"), "utf8")).toBe("two\n");
    expect(await session.switchProfile("open")).toBe(true);

    // Only the newest change can be named.
    expect(await session.undoChanges({ id: first!.id })).toMatchObject({ ok: false, code: "stale" });

    // The session's own deny mode refuses it too, and says it is the mode.
    expect(session.setPermissionMode("deny")).toBe(true);
    const modeDenied = await session.undoChanges({ id: second!.id });
    expect(modeDenied.ok ? "" : modeDenied.error).toMatch(/session's deny mode/);
    expect(session.setPermissionMode("profile")).toBe(true);

    // Undo the newest, then all: files restored, events recorded. The session
    // stays held until the transcript is flushed and the orchestrator rebuilt:
    // a message arriving in between is refused, not run on the old one.
    const writer = (session as unknown as { writer: { flush(): Promise<void> } }).writer;
    const flush = writer.flush.bind(writer);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    writer.flush = async () => {
      await gate;
      await flush();
    };
    const pending = session.undoChanges({ id: second!.id });
    await until(() => {
      try {
        readFileSync(join(workspace, "src", "other.txt"));
        return false;
      } catch {
        return true;
      }
    }, "file restored");
    expect(session.busy).toBe(true);
    expect(session.submit("in between")).toBe(false);
    release();
    const one = await pending;
    writer.flush = flush;
    expect(session.busy).toBe(false);
    expect(one).toMatchObject({ ok: true, results: [{ status: "restored", paths: ["src/other.txt"] }] });
    const all = await session.undoChanges({ all: true });
    expect(all).toMatchObject({ ok: true, results: [{ status: "restored", paths: ["notes.txt"] }] });
    await expect(readFile(join(workspace, "notes.txt"), "utf8")).rejects.toThrow();
    expect(await readFile(join(workspace, "keep.txt"), "utf8")).toBe("untouched\n");
    expect(await session.undoChanges({ all: true })).toMatchObject({ ok: false, code: "nothing_to_undo" });

    const undos = (session.snapshot().events as Array<{ type: string; status?: string; detail?: string }>).filter(
      (event) => event.type === "workspace_undo",
    );
    expect(undos.map((event) => [event.status, event.detail])).toEqual([
      ["restored", "reverted write_file · src/other.txt"],
      ["restored", "reverted write_file · notes.txt"],
    ]);
    expect(session.changesView()).toMatchObject({ changes: [] });
  }, 30_000);
});
