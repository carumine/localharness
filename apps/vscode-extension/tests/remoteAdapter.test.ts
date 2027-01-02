import { describe, expect, it } from "vitest";
import {
  bootstrapMessages,
  remoteHostLabel,
  translateHostMessage,
  webviewPermissionMode,
  type RemoteSnapshot,
} from "../src/remote/remoteAdapter.js";
import { snapshot } from "./remoteFakeHost.js";

const label = "workstation.example:4317";
const userEvent = { type: "user_message", seq: 0, text: "hello" };
const toolEvent = { type: "tool_call_proposed", seq: 1, callId: "call-1", name: "run_command" };

describe("remote adapter: host stream to webview messages", () => {
  it("turns a bootstrap into a reset, the state, the transcript, pending cards and busy", () => {
    const state = snapshot({
      busy: true,
      events: [userEvent, toolEvent],
      pendingDecisions: [
        { id: "call-1", kind: "tool", callId: "call-1", tool: "run_command", detail: "Command:\nls" },
        { id: "w-1", kind: "warning", warningId: "x", detail: "not a card" },
      ],
    }) as unknown as RemoteSnapshot;
    const messages = bootstrapMessages(state, label) as Array<Record<string, unknown>>;
    expect(messages.map((message) => message.type)).toEqual([
      "chat_reset",
      "profile_state",
      "status",
      "permission_state",
      "ssh_state",
      "recording_state",
      "event",
      "event",
      "approval_requested",
      "turn_started",
    ]);
    expect(messages[1]).toMatchObject({ active: "local", profiles: [{ name: "local", model: "test-model" }, { name: "other" }] });
    expect(messages[2]).toMatchObject({ ok: true, model: "test-model", contextSize: 32768, text: `remote: ${label}` });
    expect(messages[6]).toEqual({ type: "event", event: userEvent });
    expect(messages[8]).toEqual({
      type: "approval_requested",
      approvalId: "call-1",
      callId: "call-1",
      tool: "run_command",
      detail: "Command:\nls",
    });
  });

  it("shows the workspace basename next to the host and never its path", () => {
    const path = "/home/alice/private/project";
    const state = snapshot({ workspace: { name: "project", path } }) as unknown as RemoteSnapshot;
    expect(remoteHostLabel(label, state)).toBe(`${label} · project`);
    const messages = bootstrapMessages(state, label) as Array<Record<string, unknown>>;
    expect(messages.find((message) => message.type === "status")).toMatchObject({
      text: `remote: ${label} · project`,
    });
    expect(JSON.stringify(messages)).not.toContain(path);
    expect(remoteHostLabel(label, snapshot({ workspace: { name: "/tmp/project", path } }) as unknown as RemoteSnapshot)).toBe(
      `${label} · project`,
    );
  });

  it("says the remote model is unreachable when the host cannot reach it", () => {
    const { webview } = translateHostMessage({ type: "session_state", state: snapshot({ connected: false }) }, label);
    expect(webview.find((message) => (message as { type: string }).type === "status")).toMatchObject({
      ok: false,
      text: "the remote host cannot reach its model",
    });
  });

  it("passes the shared stream messages through unchanged", () => {
    for (const message of [
      { type: "delta", text: "Hi" },
      { type: "reasoning_delta", text: "…" },
      { type: "turn_started" },
      { type: "turn_done" },
      { type: "event", event: userEvent },
      { type: "generation_progress", metrics: { tokens: 3 } },
      { type: "session_cost", text: "1 turn" },
      { type: "command_output", title: "Status", text: "ok", ok: true },
    ]) {
      expect(translateHostMessage(message, label).webview).toEqual([message]);
    }
  });

  it("maps decisions onto the approval cards, allow_session as allow_chat", () => {
    expect(
      translateHostMessage(
        { type: "decision_requested", decision: { id: "c", kind: "tool", callId: "c", tool: "write_file", detail: "Path: a" } },
        label,
      ).webview,
    ).toEqual([{ type: "approval_requested", approvalId: "c", callId: "c", tool: "write_file", detail: "Path: a" }]);
    expect(translateHostMessage({ type: "decision_resolved", id: "c", decision: "allow_session" }, label).webview).toEqual([
      { type: "approval_resolved", approvalId: "c", decision: "allow_chat" },
    ]);
    const warning = translateHostMessage(
      { type: "decision_requested", decision: { id: "w", kind: "warning", warningId: "x", detail: "left a TODO" } },
      label,
    );
    expect(warning).toEqual({ webview: [], warning: { id: "w", detail: "left a TODO" } });
  });

  it("shows a notice as a card and drops what it does not know", () => {
    expect(translateHostMessage({ type: "notice", level: "error", text: "boom" }, label).webview).toEqual([
      { type: "command_output", title: "Error", text: "boom", ok: false },
    ]);
    expect(translateHostMessage({ type: "notice", level: "info", text: "fine" }, label).webview[0]).toMatchObject({ ok: true });
    expect(translateHostMessage({ type: "service_event" }, label).webview).toEqual([]);
    expect(translateHostMessage({ type: "bootstrap", state: { nope: true } }, label).webview).toEqual([]);
    expect(translateHostMessage("garbage", label).webview).toEqual([]);
  });

  it("carries the host queue counter through live events and bootstraps", () => {
    const state = snapshot({ queuesMessages: true, queued: 3 }) as unknown as RemoteSnapshot;
    const messages = bootstrapMessages(state, label) as Array<Record<string, unknown>>;
    expect(messages.at(-1)).toEqual({ type: "queue_state", count: 3, hostOwned: true });
    expect(translateHostMessage({ type: "queue_state", count: 2 }, label).webview).toEqual([
      { type: "queue_state", count: 2 },
    ]);
    expect(bootstrapMessages(snapshot() as unknown as RemoteSnapshot, label).some((message) =>
      (message as { type?: string }).type === "queue_state"
    )).toBe(false);
  });

  it("marks the host counter in a busy bootstrap before the busy announcement", () => {
    const state = snapshot({ queuesMessages: true, queued: 2, busy: true }) as unknown as RemoteSnapshot;
    const messages = bootstrapMessages(state, label) as Array<Record<string, unknown>>;
    const queueIndex = messages.findIndex((message) => message.type === "queue_state");
    const turnIndex = messages.findIndex((message) => message.type === "turn_started");
    expect(queueIndex).toBeGreaterThanOrEqual(0);
    expect(turnIndex).toBeGreaterThan(queueIndex);
    expect(messages[queueIndex]).toMatchObject({ count: 2, hostOwned: true });
  });

  it("shows the host's mode as it is: the selector has the same four", () => {
    expect(webviewPermissionMode(snapshot() as unknown as RemoteSnapshot)).toBe("profile");
    for (const mode of ["ask", "allow", "deny"] as const) {
      expect(webviewPermissionMode(snapshot({ permissionMode: mode }) as unknown as RemoteSnapshot)).toBe(mode);
    }
    expect(webviewPermissionMode(snapshot({ permissionMode: "bogus" }) as unknown as RemoteSnapshot)).toBe("profile");
  });
});
