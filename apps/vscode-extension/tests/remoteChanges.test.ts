import { afterEach, describe, expect, it } from "vitest";
import { RemoteChatController } from "../src/remote/remoteChat.js";
import { parseRemoteDiffUri, remoteDiffUri, REMOTE_DIFF_SCHEME } from "../src/remote/remoteChanges.js";
import { parseRemoteUrl } from "../src/remote/remoteUrl.js";
import { FakeWebHost, until } from "./remoteFakeHost.js";

type Posted = Record<string, unknown> & { type: string };

const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const OLDER = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

const hosts: FakeWebHost[] = [];
const controllers: RemoteChatController[] = [];

afterEach(async () => {
  for (const controller of controllers.splice(0)) controller.dispose();
  await Promise.all(hosts.splice(0).map((host) => host.close()));
});

function changesList(undoAllowed = true) {
  return {
    available: true,
    since: "2026-11-20T00:00:00.000Z",
    changes: [
      {
        id: OLDER,
        callId: "call_1",
        tool: "write_file",
        at: "2026-11-20T00:00:01.000Z",
        files: [{ path: "notes.txt", change: "added", beforeBytes: 0, afterBytes: 4 }],
        diff: true,
        undo: "earlier",
      },
      {
        id: ID,
        callId: "call_2",
        tool: "write_file",
        at: "2026-11-20T00:00:02.000Z",
        files: [{ path: "src/a b.ts", change: "modified", beforeBytes: 6, afterBytes: 6 }],
        diff: true,
        undo: "next",
      },
    ],
    undo: undoAllowed ? { allowed: true } : { allowed: false, reason: "an undo can run when the current turn ends" },
  };
}

async function setup(options: { routes?: boolean; confirm?: boolean } = {}) {
  const host = new FakeWebHost();
  await host.start();
  hosts.push(host);
  const parsed = parseRemoteUrl(host.origin);
  if (!parsed?.ok) throw new Error("bad origin");
  const posted: Posted[] = [];
  const diffs: Array<{ left: string; right: string; title: string }> = [];
  const questions: string[] = [];
  if (options.routes !== false) {
    host.handlers.set("GET /api/changes", () => ({ status: 200, body: changesList() }));
    host.handlers.set("GET /api/changes/file", (_body, request) => {
      const query = new URLSearchParams(request.query);
      if (query.get("path") === "big.bin") return { status: 413, body: { error: "too large", bytes: 9_000_000 } };
      if (query.get("id") !== ID || query.get("path") !== "src/a b.ts") return { status: 404, body: { error: "no such change" } };
      return { status: 200, body: { exists: true, content: query.get("side") === "before" ? "before\n" : "after!\n", bytes: 7 } };
    });
    host.handlers.set("POST /api/changes/undo", (body) =>
      body.id === ID || body.all === true
        ? { status: 200, body: { results: [{ id: ID, status: "restored", paths: ["src/a b.ts"], detail: "reverted write_file · src/a b.ts" }] } }
        : { status: 409, body: { code: "stale", error: "that change is no longer the next one to undo; reload the list" } },
    );
  }
  const controller = new RemoteChatController(
    parsed.target,
    {
      post: (message) => posted.push(message as Posted),
      copyToClipboard: () => undefined,
      notifyWarning: () => undefined,
      confirmWarning: async () => false,
      openDiff: (left, right, title) => {
        diffs.push({ left, right, title });
      },
      confirmUndo: async (question, detail) => {
        questions.push(`${question}\n${detail}`);
        return options.confirm ?? true;
      },
    },
    { backoffMs: () => 50, requestTimeoutMs: 1_000 },
  );
  controllers.push(controller);
  const of = (type: string) => posted.filter((message) => message.type === type);
  controller.handleWebviewMessage({ type: "webview_ready" });
  await until(() => of("chat_reset").length > 0, 3_000, "bootstrap");
  return { host, controller, posted, diffs, questions, of };
}

describe("remote changes", () => {
  it("round-trips the read-only document URIs", () => {
    const uri = remoteDiffUri(ID, "src/a b.ts", "before");
    expect(uri.startsWith(`${REMOTE_DIFF_SCHEME}:/src/a%20b.ts?`)).toBe(true);
    const [path, query] = uri.slice(`${REMOTE_DIFF_SCHEME}:`.length).split("?");
    expect(parseRemoteDiffUri({ path: decodeURIComponent(path!), query: query! })).toEqual({ id: ID, path: "src/a b.ts", side: "before" });
    expect(parseRemoteDiffUri({ path: "/x", query: "id=1&side=sideways" })).toBeUndefined();
    expect(parseRemoteDiffUri({ path: "/", query: `id=${ID}&side=after` })).toBeUndefined();
  });

  it("draws the host's changes after the bootstrap, and again when the host says the list changed", async () => {
    const context = await setup();
    await until(() => context.of("remote_changes").length > 0, 3_000, "changes after bootstrap");
    const first = context.of("remote_changes")[0]!;
    expect(first.label).toBe(context.controller.label);
    expect((first.changes as Array<{ id: string }>).map((change) => change.id)).toEqual([OLDER, ID]);
    expect(first.undo).toEqual({ allowed: true });

    context.host.handlers.set("GET /api/changes", () => ({ status: 200, body: changesList(false) }));
    context.host.publish({ type: "changes_updated" });
    await until(() => context.of("remote_changes").length > 1, 3_000, "changes after the event");
    expect(context.of("remote_changes")[1]!.undo).toMatchObject({ allowed: false });
  });

  it("opens the diff on two read-only documents whose text comes from the host", async () => {
    const context = await setup();
    await until(() => context.of("remote_changes").length > 0, 3_000, "changes");
    context.controller.handleWebviewMessage({ type: "remote_change_diff", id: ID, path: "src/a b.ts" });
    await until(() => context.diffs.length > 0, 3_000, "diff opened");
    const diff = context.diffs[0]!;
    expect(diff.title).toContain("src/a b.ts");
    expect(diff.title).toContain(context.controller.label);
    const side = (uri: string) => {
      const [path, query] = uri.slice(`${REMOTE_DIFF_SCHEME}:`.length).split("?");
      return parseRemoteDiffUri({ path: decodeURIComponent(path!), query: query! })!;
    };
    const left = side(diff.left);
    const right = side(diff.right);
    expect(await context.controller.changeContent(left.id, left.path, left.side)).toBe("before\n");
    expect(await context.controller.changeContent(right.id, right.path, right.side)).toBe("after!\n");
    expect(await context.controller.changeContent(ID, "big.bin", "after")).toMatch(/too large/);
    expect(await context.controller.changeContent(OLDER, "gone.txt", "after")).toMatch(/no longer holds/);

    // A path the list does not hold: a note, no diff.
    context.controller.handleWebviewMessage({ type: "remote_change_diff", id: ID, path: "../etc/passwd" });
    await until(() => context.of("command_output").length > 0, 3_000, "note");
    expect(context.diffs.length).toBe(1);
  });

  it("asks before an Undo, sends it, reports the restore and redraws", async () => {
    const context = await setup();
    await until(() => context.of("remote_changes").length > 0, 3_000, "changes");
    const before = context.of("remote_changes").length;
    context.controller.handleWebviewMessage({ type: "remote_change_undo", id: ID });
    await until(() => context.host.posts("/api/changes/undo").length > 0, 3_000, "undo sent");
    expect(context.questions[0]).toContain("src/a b.ts");
    expect(context.host.posts("/api/changes/undo")[0]!.body).toEqual({ id: ID });
    await until(() => context.of("command_output").length > 0, 3_000, "result");
    expect(context.of("command_output")[0]).toMatchObject({ title: "Changes", ok: true });
    expect(String(context.of("command_output")[0]!.text)).toContain("reverted write_file");
    await until(() => context.of("remote_changes").length > before, 3_000, "redrawn");

    context.controller.handleWebviewMessage({ type: "remote_change_undo", all: true });
    await until(() => context.host.posts("/api/changes/undo").length > 1, 3_000, "undo all sent");
    expect(context.host.posts("/api/changes/undo")[1]!.body).toEqual({ all: true });
  });

  it("sends nothing when the Undo is declined, and redraws the cards", async () => {
    const context = await setup({ confirm: false });
    await until(() => context.of("remote_changes").length > 0, 3_000, "changes");
    const before = context.of("remote_changes").length;
    context.controller.handleWebviewMessage({ type: "remote_change_undo", id: ID });
    await until(() => context.questions.length > 0, 3_000, "question");
    await until(() => context.of("remote_changes").length > before, 3_000, "redrawn");
    expect(context.host.posts("/api/changes/undo")).toEqual([]);
  });

  it("reports a refused Undo with the host's reason", async () => {
    const context = await setup();
    await until(() => context.of("remote_changes").length > 0, 3_000, "changes");
    context.host.handlers.set("POST /api/changes/undo", () => ({
      status: 409,
      body: { code: "writes_denied", error: "the profile denies file writes, and an Undo writes files: it is refused too" },
    }));
    context.controller.handleWebviewMessage({ type: "remote_change_undo", id: ID });
    await until(() => context.of("command_output").length > 0, 3_000, "refusal");
    expect(context.of("command_output")[0]).toMatchObject({ ok: false });
    expect(String(context.of("command_output")[0]!.text)).toContain("denies file writes");
  });

  it("says once that a host without the routes (405, like localharness-web) needs updating, and stops asking", async () => {
    const context = await setup({ routes: false });
    await until(() => context.of("command_output").length > 0, 3_000, "too-old note");
    expect(String(context.of("command_output")[0]!.text)).toMatch(/predates/);
    // Events that would refresh the list ask nothing more of an old host.
    for (const type of ["changes_updated", "turn_done", "turn_started"]) context.host.publish({ type });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const asked = context.host.requests.filter((request) => request.method === "GET" && request.path === "/api/changes");
    expect(asked.length).toBe(1);
    expect(context.of("command_output").length).toBe(1);
    expect(context.of("remote_changes")).toEqual([]);
    context.controller.handleWebviewMessage({ type: "remote_change_diff", id: ID, path: "src/a b.ts" });
    context.controller.handleWebviewMessage({ type: "remote_change_undo", id: ID });
    context.controller.handleWebviewMessage({ type: "view_diff", reviewId: ID });
    await until(() => context.of("command_output").length >= 4, 3_000, "notes");
    for (const note of context.of("command_output")) expect(String(note.text)).toMatch(/predates|update localharness-web/);
    expect(context.diffs).toEqual([]);
    expect(context.questions).toEqual([]);
    expect(context.host.posts("/api/changes/undo")).toEqual([]);
  });
});
