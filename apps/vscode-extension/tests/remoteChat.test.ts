import { afterEach, describe, expect, it } from "vitest";
import { RemoteChatController, startsRemoteTurn } from "../src/remote/remoteChat.js";
import { parseRemoteUrl } from "../src/remote/remoteUrl.js";
import { FakeWebHost, snapshot, until } from "./remoteFakeHost.js";

type Posted = Record<string, unknown> & { type: string };

const hosts: FakeWebHost[] = [];
const controllers: RemoteChatController[] = [];

afterEach(async () => {
  for (const controller of controllers.splice(0)) controller.dispose();
  await Promise.all(hosts.splice(0).map((host) => host.close()));
});

async function setup(options: { closed?: boolean; keep?: boolean } = {}) {
  const host = new FakeWebHost();
  await host.start();
  hosts.push(host);
  const origin = host.origin;
  if (options.closed) await host.close();
  const parsed = parseRemoteUrl(origin);
  if (!parsed?.ok) throw new Error("bad origin");
  const posted: Posted[] = [];
  const warnings: string[] = [];
  const clipboard: string[] = [];
  const questions: string[] = [];
  const controller = new RemoteChatController(
    parsed.target,
    {
      post: (message) => posted.push(message as Posted),
      copyToClipboard: (text) => clipboard.push(text),
      notifyWarning: (text) => warnings.push(text),
      confirmWarning: async (detail) => {
        questions.push(detail);
        return options.keep ?? false;
      },
    },
    { backoffMs: () => 50, requestTimeoutMs: 1_000 },
  );
  controllers.push(controller);
  const of = (type: string) => posted.filter((message) => message.type === type);
  return { host, controller, posted, warnings, clipboard, questions, of };
}

async function ready(context: Awaited<ReturnType<typeof setup>>): Promise<void> {
  context.controller.handleWebviewMessage({ type: "webview_ready" });
  await until(() => context.of("chat_reset").length > 0, 3_000, "bootstrap");
}

describe("remote chat controller", () => {
  it("announces the remote host, the web host's commands and draws the bootstrap", async () => {
    const context = await setup();
    await ready(context);
    expect(context.of("chat_commands")[0]!.commands).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "compact" }), expect.objectContaining({ name: "record" })]),
    );
    expect(context.of("chat_commands")[0]!.commands).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "diff" })]),
    );
    await until(() => context.of("remote_state").some((message) => message.state === "connected"), 3_000, "connected");
    const banner = context.of("remote_state").at(-1)!;
    expect(banner.text).toBe(`remote: ${context.host.origin.slice(7)} — files and terminal are on that machine`);
    expect(context.of("status")[0]).toMatchObject({ ok: true, text: `remote: 127.0.0.1:${context.host.port}` });
  });

  it("puts only the workspace basename in the remote banner", async () => {
    const context = await setup();
    const path = "/home/alice/private/project";
    context.host.state = snapshot({ workspace: { name: "project", path } });
    await ready(context);
    await until(() => context.of("remote_state").some((message) => message.state === "connected"), 3_000, "connected");
    const banner = context.of("remote_state").at(-1)!;
    expect(banner.text).toContain(`remote: 127.0.0.1:${context.host.port} · project`);
    expect(banner.text).not.toContain(path);
    expect(context.of("status")[0]).toMatchObject({ text: `remote: 127.0.0.1:${context.host.port} · project` });
  });

  it("names the project once, also after a mode change", async () => {
    const context = await setup();
    context.host.state = snapshot({ workspace: { name: "project", path: "/srv/project" } });
    context.host.handlers.set("/api/permissions", (body) => ({
      status: 200,
      body: { state: { ...context.host.state, permissionMode: body.mode } },
    }));
    await ready(context);
    const before = context.of("status").length;
    context.controller.handleWebviewMessage({ type: "set_permission_mode", mode: "ask" });
    await until(() => context.of("status").length > before, 3_000, "status after the mode change");
    expect(context.of("status").at(-1)!.text).toBe(`remote: 127.0.0.1:${context.host.port} · project`);
  });

  it("sends a message with the configured Origin", async () => {
    const context = await setup();
    context.host.handlers.set("/api/messages", () => ({ status: 202, body: { accepted: true } }));
    await ready(context);
    context.controller.handleWebviewMessage({ type: "user_message", text: "hello", images: ["data:image/png;base64,AAAA", "https://evil/x.png"] });
    await until(() => context.host.posts("/api/messages").length === 1, 3_000, "message");
    const [post] = context.host.posts("/api/messages");
    expect(post!.body).toEqual({ text: "hello", images: ["data:image/png;base64,AAAA"] });
    expect(post!.headers.origin).toBe(context.host.origin);
  });

  it("queues a message typed during a turn and sends it when the turn ends", async () => {
    const context = await setup();
    context.host.handlers.set("/api/messages", () => ({ status: 202, body: { accepted: true } }));
    await ready(context);
    context.host.publish({ type: "turn_started" });
    await until(() => context.of("turn_started").length === 1, 3_000, "turn_started");
    context.controller.handleWebviewMessage({ type: "user_message", text: "next one" });
    await until(() => context.of("queue_state").some((message) => message.count === 1), 3_000, "queued");
    expect(context.host.posts("/api/messages")).toEqual([]);
    context.host.publish({ type: "turn_done" });
    await until(() => context.host.posts("/api/messages").length === 1, 3_000, "sent after turn_done");
    expect(context.host.posts("/api/messages")[0]!.body).toEqual({ text: "next one" });
  });

  it("queues behind another device that won the race, and says so", async () => {
    const context = await setup();
    let first = true;
    context.host.handlers.set("/api/messages", () => {
      if (first) {
        first = false;
        // Another device's turn starts just before this message lands.
        context.host.publish({ type: "turn_started" });
        return { status: 409, body: { error: "the session is busy or the message is empty" } };
      }
      return { status: 202, body: { accepted: true } };
    });
    await ready(context);
    context.controller.handleWebviewMessage({ type: "user_message", text: "mine" });
    await until(() => context.of("command_output").some((message) => message.title === "Queued"), 3_000, "queued note");
    expect(context.of("queue_state").at(-1)).toMatchObject({ count: 1 });
    context.host.publish({ type: "turn_done" });
    await until(() => context.host.posts("/api/messages").length === 2, 3_000, "resent");
    expect(context.host.posts("/api/messages")[1]!.body).toEqual({ text: "mine" });
  });

  it("puts a refused message back in the box when no turn explains the refusal", async () => {
    const context = await setup();
    context.host.handlers.set("/api/messages", () => ({ status: 409, body: { error: "the session is busy or the message is empty" } }));
    await ready(context);
    context.controller.handleWebviewMessage({ type: "user_message", text: "lost?" });
    await until(() => context.of("draft_returned").length === 1, 3_000, "draft returned");
    expect(context.of("draft_returned")[0]).toMatchObject({ draftText: "lost?" });
    expect(context.of("turn_done").length).toBeGreaterThan(0);
  });

  it("returns the draft with the reason when the host is unreachable", async () => {
    const context = await setup({ closed: true });
    context.controller.handleWebviewMessage({ type: "webview_ready" });
    context.controller.handleWebviewMessage({ type: "user_message", text: "anyone there?" });
    await until(() => context.of("draft_returned").length === 1, 3_000, "draft returned");
    expect(String(context.of("draft_returned")[0]!.text)).toMatch(/not reachable: connection refused/u);
    await until(() => context.warnings.length === 1, 3_000, "one warning");
    expect(context.warnings[0]).toMatch(/not connected to the remote host .*connection refused/u);
    expect(context.of("remote_state").at(-1)).toMatchObject({ state: "reconnecting" });
  });

  it("releases the composer after a command, which starts no turn", async () => {
    const context = await setup();
    context.host.handlers.set("/api/messages", () => ({ status: 202, body: { accepted: true } }));
    await ready(context);
    const before = context.of("turn_done").length;
    context.controller.handleWebviewMessage({ type: "user_message", text: "/status" });
    await until(() => context.of("turn_done").length === before + 1, 3_000, "turn_done for command");
    expect(startsRemoteTurn("/status", false)).toBe(false);
    expect(startsRemoteTurn("/record off", false)).toBe(false);
    expect(startsRemoteTurn("/compact", false)).toBe(true);
    expect(startsRemoteTurn("//status", false)).toBe(true);
    expect(startsRemoteTurn("/status", true)).toBe(true);
  });

  it("answers approvals on the web host's route, allow_chat as allow_session when the profile denies nothing", async () => {
    const context = await setup();
    context.host.state = snapshot({ policies: { files: "ask", terminal: "ask", mcp: "ask" } });
    context.host.handlers.set("/api/decisions/call%201", () => ({ status: 200, body: { resolved: true } }));
    await ready(context);
    context.controller.handleWebviewMessage({ type: "approval_decision", approvalId: "call 1", decision: "allow_chat" });
    await until(() => context.host.posts("/api/decisions/call%201").length === 1, 3_000, "decision");
    expect(context.host.posts("/api/decisions/call%201")[0]!.body).toEqual({ decision: "allow_session" });
  });

  it("keeps allow_chat a single approval when the profile denies something", async () => {
    // The host's allow_session would also override the profile's denies, on every device.
    const context = await setup();
    context.host.handlers.set("/api/decisions/call%201", () => ({ status: 200, body: { resolved: true } }));
    await ready(context);
    context.controller.handleWebviewMessage({ type: "approval_decision", approvalId: "call 1", decision: "allow_chat" });
    await until(() => context.host.posts("/api/decisions/call%201").length === 1, 3_000, "decision");
    expect(context.host.posts("/api/decisions/call%201")[0]!.body).toEqual({ decision: "allow_once" });
  });

  it("refuses Allow when the profile denies something, without posting", async () => {
    const context = await setup();
    await ready(context);
    context.controller.handleWebviewMessage({ type: "set_permission_mode", mode: "allow" });
    await until(() => context.of("command_output").some((message) => message.title === "Permissions"), 3_000, "refusal");
    expect(context.host.posts("/api/permissions")).toEqual([]);
    expect(context.of("command_output").at(-1)).toMatchObject({ title: "Permissions", ok: false });
  });

  it("sends allow_chat as allow_session to a host whose denies hold", async () => {
    // A host that declares deniesHold keeps the profile's denies under its `allow`.
    const context = await setup();
    context.host.state = snapshot({ deniesHold: true, policies: { files: "ask", terminal: "deny", mcp: "ask" } });
    context.host.handlers.set("/api/decisions/call%201", () => ({ status: 200, body: { resolved: true } }));
    await ready(context);
    context.controller.handleWebviewMessage({ type: "approval_decision", approvalId: "call 1", decision: "allow_chat" });
    await until(() => context.host.posts("/api/decisions/call%201").length === 1, 3_000, "decision");
    expect(context.host.posts("/api/decisions/call%201")[0]!.body).toEqual({ decision: "allow_session" });
  });

  it("lets Allow through to a host whose denies hold", async () => {
    const context = await setup();
    context.host.state = snapshot({ deniesHold: true, policies: { files: "ask", terminal: "deny", mcp: "ask" } });
    context.host.handlers.set("/api/permissions", () => ({ status: 200, body: { ok: true } }));
    await ready(context);
    context.controller.handleWebviewMessage({ type: "set_permission_mode", mode: "allow" });
    await until(() => context.host.posts("/api/permissions").length === 1, 3_000, "permission post");
    expect(context.host.posts("/api/permissions")[0]!.body).toMatchObject({ mode: "allow" });
  });

  it("asks a warning that was already pending when the device connected, once", async () => {
    const context = await setup({ keep: true });
    context.host.state = snapshot({ pendingDecisions: [{ id: "w-0", kind: "warning", detail: "pending before" }] });
    context.host.handlers.set("/api/decisions/w-0", () => ({ status: 200, body: { resolved: true } }));
    await ready(context);
    await until(() => context.host.posts("/api/decisions/w-0").length === 1, 3_000, "pending warning answer");
    expect(context.questions).toEqual(["pending before"]);
  });

  it("puts a post-turn warning to the user and posts the answer", async () => {
    const context = await setup({ keep: true });
    context.host.handlers.set("/api/decisions/w-1", () => ({ status: 200, body: { resolved: true } }));
    await ready(context);
    context.host.publish({ type: "decision_requested", decision: { id: "w-1", kind: "warning", detail: "left a TODO" } });
    await until(() => context.host.posts("/api/decisions/w-1").length === 1, 3_000, "warning answer");
    expect(context.questions).toEqual(["left a TODO"]);
    expect(context.host.posts("/api/decisions/w-1")[0]!.body).toEqual({ decision: "allow_once" });
  });

  it("maps permission, SSH and profile changes, and resets the controls from the host's state", async () => {
    const context = await setup();
    context.host.state = snapshot({ policies: { files: "ask", terminal: "ask", mcp: "ask" } });
    context.host.handlers.set("/api/permissions", (body) => ({
      status: 200,
      body: { state: { ...context.host.state, permissionMode: body.mode, policies: { files: "allow", terminal: "allow" } } },
    }));
    context.host.handlers.set("/api/profile", () => ({ status: 409, body: { error: "busy" } }));
    context.host.handlers.set("/api/ssh", (body) => ({ status: 200, body: { state: { ...context.host.state, sshMode: body.mode } } }));
    await ready(context);
    context.controller.handleWebviewMessage({ type: "set_permission_mode", mode: "allow" });
    await until(() => context.of("permission_state").some((message) => message.mode === "allow"), 3_000, "allow");
    expect(context.host.posts("/api/permissions")[0]!.body).toEqual({ mode: "allow" });
    context.controller.handleWebviewMessage({ type: "set_permission_mode", mode: "ask" });
    await until(() => context.host.posts("/api/permissions").length === 2, 3_000, "ask");
    // The host has the same four modes: "ask" is sent as "ask".
    expect(context.host.posts("/api/permissions")[1]!.body).toEqual({ mode: "ask" });
    context.controller.handleWebviewMessage({ type: "set_ssh_policy", mode: "allow" });
    await until(() => context.of("ssh_state").some((message) => message.mode === "allow"), 3_000, "ssh");
    const profileStates = context.of("profile_state").length;
    context.controller.handleWebviewMessage({ type: "select_profile", name: "other" });
    await until(() => context.of("profile_state").length > profileStates, 3_000, "profile reset");
    expect(context.of("profile_state").at(-1)).toMatchObject({ active: "local" });
    expect(context.of("command_output").at(-1)).toMatchObject({ title: "Profiles", ok: false });
  });

  it("lists, opens and deletes the host's chats", async () => {
    const context = await setup();
    context.host.handlers.set("GET /api/chats", () => ({
      status: 200,
      body: {
        chats: [
          { id: "chat-1.jsonl", title: "Current", lastModified: 2 },
          { id: "chat-0.jsonl", title: "Older", lastModified: 1 },
        ],
        currentId: "chat-1.jsonl",
      },
    }));
    context.host.handlers.set("/api/chats/resume", () => ({ status: 200, body: { state: context.host.state } }));
    context.host.handlers.set("/api/chats/delete", () => ({ status: 200, body: { deleted: true } }));
    await ready(context);
    context.controller.handleWebviewMessage({ type: "list_chats" });
    await until(() => context.of("chat_list").length === 1, 3_000, "chat list");
    expect(context.of("chat_list")[0]!.chats).toEqual([
      { id: "chat-1.jsonl", title: "Current", lastModified: 2, active: true, canDelete: false },
      { id: "chat-0.jsonl", title: "Older", lastModified: 1, active: false, canDelete: true },
    ]);
    context.controller.handleWebviewMessage({ type: "open_chat", id: "chat-0.jsonl" });
    context.controller.handleWebviewMessage({ type: "delete_chat", id: "chat-0.jsonl" });
    await until(() => context.of("chat_list").length === 2, 3_000, "list after delete");
    expect(context.host.posts("/api/chats/resume")[0]!.body).toEqual({ id: "chat-0.jsonl" });
    expect(context.host.posts("/api/chats/delete")[0]!.body).toEqual({ id: "chat-0.jsonl" });
  });

  it("switches off what only exists on this computer, with a message", async () => {
    const context = await setup();
    await ready(context);
    for (const type of ["pick_workspace_files", "pick_mention", "review_decision", "view_diff", "open_verifiable_transcript"]) {
      context.controller.handleWebviewMessage({ type, reviewId: "r", decision: "accept" });
    }
    const notes = context.of("command_output");
    expect(notes.map((note) => note.title)).toEqual(["Files", "Files", "Review", "Review", "Transcript"]);
    expect(notes.every((note) => note.ok === false)).toBe(true);
    context.controller.handleWebviewMessage({ type: "copy_code", text: "ls -la" });
    expect(context.clipboard).toEqual(["ls -la"]);
    // Nothing of the above reached the host.
    expect(context.host.requests.filter((request) => request.method === "POST")).toEqual([]);
  });

  it("sends immediately and in order when the host queues messages", async () => {
    const context = await setup();
    context.host.state = snapshot({ queuesMessages: true, queued: 0 });
    context.host.handlers.set("/api/messages", () => ({
      status: 202,
      body: { accepted: true, queued: true },
    }));
    await ready(context);
    context.host.publish({ type: "turn_started" });
    await until(() => context.of("turn_started").length === 1, 3_000, "turn_started");
    context.controller.handleWebviewMessage({ type: "user_message", text: "one" });
    context.controller.handleWebviewMessage({ type: "user_message", text: "two" });
    await until(() => context.host.posts("/api/messages").length === 2, 3_000, "two immediate posts");
    expect(context.host.posts("/api/messages").map((post) => post.body)).toEqual([
      { text: "one" },
      { text: "two" },
    ]);
    // The controller does not invent a transcript row or a local counter.
    expect(context.of("event")).toEqual([]);
    expect(context.of("queue_state").at(-1)).toMatchObject({ count: 0 });
    context.host.publish({ type: "queue_state", count: 2 });
    await until(() => context.of("queue_state").at(-1)?.count === 2, 3_000, "host counter");
    expect(context.of("queue_state").at(-1)).toMatchObject({ count: 2, hostOwned: true });
    context.host.publish({ type: "event", event: { type: "user_message", text: "one" } });
    await until(() => context.of("event").length === 1, 3_000, "host transcript row");
    expect(context.of("event")[0]!.event).toMatchObject({ type: "user_message", text: "one" });
  });

  it("restores the host queue counter on a new connection", async () => {
    const context = await setup();
    context.host.state = snapshot({ queuesMessages: true, queued: 2, busy: true });
    await ready(context);
    expect(context.of("queue_state").at(-1)).toMatchObject({ count: 2, hostOwned: true });
  });

  it("leaves a queueing host's counter alone on Stop", async () => {
    const context = await setup();
    context.host.state = snapshot({ queuesMessages: true, queued: 2, busy: true });
    context.host.handlers.set("/api/stop", () => ({ status: 202, body: { accepted: true } }));
    await ready(context);
    context.controller.handleWebviewMessage({ type: "cancel_turn" });
    await until(() => context.host.posts("/api/stop").length === 1, 3_000, "stop");
    expect(context.of("queue_state").at(-1)).toMatchObject({ count: 2, hostOwned: true });
    expect(context.host.posts("/api/messages")).toEqual([]);
  });

  it("Stop clears the local queue and asks the host to cancel", async () => {
    const context = await setup();
    context.host.handlers.set("/api/stop", () => ({ status: 202, body: { accepted: true } }));
    await ready(context);
    context.host.publish({ type: "turn_started" });
    await until(() => context.of("turn_started").length === 1, 3_000, "turn_started");
    context.controller.handleWebviewMessage({ type: "user_message", text: "queued" });
    context.controller.handleWebviewMessage({ type: "cancel_turn" });
    await until(() => context.host.posts("/api/stop").length === 1, 3_000, "stop");
    expect(context.of("queue_state").at(-1)).toMatchObject({ count: 0 });
    context.host.publish({ type: "turn_done" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(context.host.posts("/api/messages")).toEqual([]);
  });
});
