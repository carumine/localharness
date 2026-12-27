import { describe, expect, it } from "vitest";
import {
  canonicalRunTranscript,
  RunEventBuffer,
  validateRunTranscript,
  type TranscriptEvent,
} from "@localharness/protocol";
import {
  createRunProjectionState,
  projectTranscriptEvent,
} from "../src/runContract.js";

const stamp = { seq: 0, timestamp: "2026-08-21T12:00:00.000Z" };

function project(event: TranscriptEvent, stream: RunEventBuffer, state = createRunProjectionState()): typeof state {
  projectTranscriptEvent(event, stream, state);
  return state;
}

function started(stream: RunEventBuffer): void {
  stream.append("run_started", {
    profile: "local",
    provider: { id: "llama.cpp", location: "local" },
    inputSource: "text",
    approvalMode: "policy",
  });
}

describe("shared RunEventV1 projection", () => {
  it("produces the same canonical transcript for CLI and VS Code adapters", () => {
    const cli = new RunEventBuffer("run-cli");
    const vscode = new RunEventBuffer("run-vscode");
    const cliState = createRunProjectionState({ failClosedApprovals: true });
    const vscodeState = createRunProjectionState();
    const scenario: TranscriptEvent[] = [
      { ...stamp, type: "user_message", text: "create the file" },
      { ...stamp, type: "generation_metrics", generation: 1, metrics: { completionTokens: 3 } },
      { ...stamp, type: "tool_call_proposed", request: { callId: "c1", name: "edit_file", arguments: {} } },
      { ...stamp, type: "tool_call_policy", callId: "c1", decision: { ruling: "allowed", reason: "test" } },
      { ...stamp, type: "tool_call_started", callId: "c1" },
      {
        ...stamp,
        type: "tool_call_finished",
        callId: "c1",
        outcome: {
          status: "succeeded",
          observations: [{ timestamp: stamp.timestamp, message: "written", source: "system" }],
          changedPaths: [{ path: "src/a.ts", expectedKind: "file", operation: "create" }],
          verification: { status: "success", details: "hash matches" },
        },
      },
    ];
    started(cli);
    started(vscode);
    for (const event of scenario) {
      project(event, cli, cliState);
      project(event, vscode, vscodeState);
    }
    cli.append("run_finished", { outcome: "succeeded", reason: "completed", exitCode: 0 });
    vscode.append("run_finished", { outcome: "succeeded", reason: "completed", exitCode: 0 });

    expect(canonicalRunTranscript(validateRunTranscript(cli.all(), { requireFinished: true })))
      .toBe(canonicalRunTranscript(validateRunTranscript(vscode.all(), { requireFinished: true })));
  });

  it("projects mention metadata once and never projects image bytes", () => {
    const stream = new RunEventBuffer("run-mentions");
    const state = createRunProjectionState();
    started(stream);
    state.nextUserMessageMentions = {
      attached: [{ kind: "image", label: "shot.png", bytes: 8 }],
      skipped: [{ kind: "file", label: "missing.txt", reason: "not a readable file in the workspace" }],
    };
    project({
      ...stamp,
      type: "user_message",
      text: "see @shot.png",
      images: ["data:image/png;base64,AA=="],
    }, stream, state);
    project({ ...stamp, type: "user_message", text: "next" }, stream, state);

    const [first, second] = stream.all().slice(1);
    expect(first).toMatchObject({
      type: "message",
      mentions: {
        attached: [{ kind: "image", label: "shot.png", bytes: 8 }],
        skipped: [{ kind: "file", label: "missing.txt", reason: "not a readable file in the workspace" }],
      },
    });
    expect(state.nextUserMessageMentions).toBeUndefined();
    expect(JSON.stringify(first)).not.toContain("data:image");
    expect(second).not.toHaveProperty("mentions");
  });

  it("maps a verified mutation identically for every host", () => {
    const stream = new RunEventBuffer("run-host");
    const state = createRunProjectionState({ failClosedApprovals: true });
    started(stream);
    project({ ...stamp, type: "user_message", text: "create the file" }, stream, state);
    project({ ...stamp, type: "generation_metrics", generation: 1, metrics: { completionTokens: 3 } }, stream, state);
    project({ ...stamp, type: "tool_call_proposed", request: { callId: "c1", name: "edit_file", arguments: {} } }, stream, state);
    project({ ...stamp, type: "tool_call_policy", callId: "c1", decision: { ruling: "allowed", reason: "test" } }, stream, state);
    project({ ...stamp, type: "tool_call_started", callId: "c1" }, stream, state);
    project({
      ...stamp,
      type: "tool_call_finished",
      callId: "c1",
      outcome: {
        status: "succeeded",
        observations: [{ timestamp: stamp.timestamp, message: "written", source: "system" }],
        changedPaths: [{ path: "src/a.ts", expectedKind: "file", operation: "create" }],
        verification: { status: "success", details: "hash matches" },
      },
    }, stream, state);
    stream.append("run_finished", { outcome: "succeeded", reason: "completed", exitCode: 0 });

    const events = validateRunTranscript(stream.all(), { requireFinished: true });
    expect(events.map((event) => event.type)).toEqual([
      "run_started",
      "message",
      "generation_metrics",
      "tool_proposed",
      "tool_policy",
      "tool_started",
      "tool_finished",
      "mutation_applied",
      "mutation_verified",
      "run_finished",
    ]);
  });

  it("marks a needs-confirmation policy as denied for headless callers", () => {
    const stream = new RunEventBuffer("run-denied");
    const state = createRunProjectionState({ failClosedApprovals: true });
    started(stream);
    project({ ...stamp, type: "tool_call_proposed", request: { callId: "c1", name: "run_command", arguments: {} } }, stream, state);
    project({ ...stamp, type: "tool_call_policy", callId: "c1", decision: { ruling: "needs_confirmation", reason: "ask" } }, stream, state);
    expect(state.policyDenied).toBe(true);
  });

  it("keeps an interactive approval distinct from a denial", () => {
    const stream = new RunEventBuffer("run-approval");
    const state = createRunProjectionState();
    started(stream);
    project({ ...stamp, type: "tool_call_proposed", request: { callId: "c1", name: "run_command", arguments: {} } }, stream, state);
    project({ ...stamp, type: "tool_call_policy", callId: "c1", decision: { ruling: "needs_confirmation", reason: "ask" } }, stream, state);
    project({ ...stamp, type: "tool_call_started", callId: "c1" }, stream, state);
    project({
      ...stamp,
      type: "tool_call_finished",
      callId: "c1",
      outcome: {
        status: "succeeded",
        observations: [{ timestamp: stamp.timestamp, message: "ok", source: "system" }],
        changedPaths: [],
        verification: { status: "success", details: "not a mutation" },
      },
    }, stream, state);
    stream.append("run_finished", { outcome: "succeeded", reason: "completed", exitCode: 0 });
    expect(state.policyDenied).toBe(false);
    expect(validateRunTranscript(stream.all(), { requireFinished: true }).map((event) => event.type)).toContain("approval_resolved");
  });
});

describe("a failing tool: declared changes vs observed ones", () => {
  /** The events a tool call needs before it can finish. */
  function upTo(stream: RunEventBuffer, state: ReturnType<typeof createRunProjectionState>, tool: string): void {
    started(stream);
    project({ ...stamp, type: "tool_call_proposed", request: { callId: "c1", name: tool, arguments: {} } }, stream, state);
    project({ ...stamp, type: "tool_call_policy", callId: "c1", decision: { ruling: "allowed", reason: "test" } }, stream, state);
    project({ ...stamp, type: "tool_call_started", callId: "c1" }, stream, state);
  }

  it("a declared change that failed is an unverified mutation", () => {
    // edit_file promised those paths and did not deliver: the workspace may
    // be half-changed, and a reader has to suspect the files.
    const stream = new RunEventBuffer("run-declared");
    const state = createRunProjectionState();
    upTo(stream, state, "edit_file");
    project({
      ...stamp,
      type: "tool_call_finished",
      callId: "c1",
      outcome: {
        status: "failed",
        observations: [],
        changedPaths: [{ path: "src/a.ts", expectedKind: "file", operation: "update" }],
        error: { code: "VERIFY_FAILED", message: "the hash does not match" },
      },
    }, stream, state);

    expect(state.mutationVerificationFailed).toBe(true);
    expect(state.toolFailedWithChanges).toBe(false);
  });

  it("an observed change that failed is a failed command, not a doubtful workspace", () => {
    // run_command diffs a filesystem footprint before and after; it promised
    // nothing about those paths. A BigCodeBench task whose test writes
    // `test.xlsx` and then fails used to close the run as
    // `mutation_verification_failed`, exit 15 — "unverified mutation or failed
    // rollback", i.e. suspect the workspace — when the fact was a red test.
    const stream = new RunEventBuffer("run-observed");
    const state = createRunProjectionState();
    upTo(stream, state, "run_command");
    project({
      ...stamp,
      type: "tool_call_finished",
      callId: "c1",
      outcome: {
        status: "failed",
        observations: [],
        changedPaths: [{ path: "test.xlsx", expectedKind: "file", operation: "create" }],
        changedPathsOrigin: "observed",
        error: { code: "EXIT_NONZERO", message: "command exited with code 1" },
      },
    }, stream, state);

    expect(state.mutationVerificationFailed).toBe(false);
    expect(state.toolFailedWithChanges).toBe(true);
    // The record still tells the whole truth: the file changed, and the
    // verification of that change failed. Only the run's own reason changes.
    const events = stream.all();
    expect(events.some((event) => event.type === "mutation_applied")).toBe(true);
    expect(
      events.some((event) => event.type === "mutation_verified" && event.status === "failure"),
    ).toBe(true);
  });

  it("absent origin keeps the stricter reading", () => {
    // The safe default for a field that decides how loudly a failure is
    // reported: a tool that says nothing is treated as having declared.
    const stream = new RunEventBuffer("run-absent");
    const state = createRunProjectionState();
    upTo(stream, state, "write_file");
    project({
      ...stamp,
      type: "tool_call_finished",
      callId: "c1",
      outcome: {
        status: "failed",
        observations: [],
        changedPaths: [{ path: "src/a.ts", expectedKind: "file", operation: "create" }],
        error: { code: "EIO", message: "the disk went away" },
      },
    }, stream, state);

    expect(state.mutationVerificationFailed).toBe(true);
  });
});
