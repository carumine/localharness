import { describe, expect, it } from "vitest";
import {
  canonicalRunTranscript,
  parseRunJsonl,
  RunEventBuffer,
  validateRunEvent,
  validateRunTranscript,
  type RunEventV1,
} from "@localharness/protocol";

const base = {
  schemaVersion: 1 as const,
  runId: "run-a",
  timestamp: "2026-08-21T12:00:00.000Z",
};

function event<T extends RunEventV1["type"]>(type: T, fields: Record<string, unknown> = {}) {
  return { ...base, seq: 0, type, ...fields } as RunEventV1;
}

function simpleTranscript(runId = "run-a"): RunEventV1[] {
  return [
    { ...event("run_started", { runId, profile: "local", provider: { id: "llama.cpp", location: "local", model: "test" }, inputSource: "text", approvalMode: "deny" }), seq: 0 },
    { ...event("message", { runId, role: "user", text: "hello" }), seq: 1 },
    { ...event("generation_metrics", { runId, generationId: "g1", generation: 1, metrics: { completionTokens: 2, elapsedMs: 3 } }), seq: 2 },
    { ...event("message", { runId, role: "assistant", text: "hi", generationId: "g1" }), seq: 3 },
    { ...event("run_finished", { runId, outcome: "succeeded", reason: "completed", exitCode: 0 }), seq: 4 },
  ];
}

describe("RunEventV1", () => {
  it("validates the minimal successful lifecycle", () => {
    expect(validateRunTranscript(simpleTranscript())).toHaveLength(5);
  });

  it("rejects a non-contiguous or out-of-order stream", () => {
    const events = simpleTranscript();
    events[2] = { ...events[2]!, seq: 7 };
    expect(() => validateRunTranscript(events)).toThrow(/expected 2/);
  });

  it("allows an incomplete transcript for crash recovery but not when required", () => {
    const events = simpleTranscript().slice(0, 3);
    expect(validateRunTranscript(events, { requireFinished: false })).toHaveLength(3);
    expect(() => validateRunTranscript(events, { requireFinished: true })).toThrow(/run_finished/);
  });

  it("rejects success after an unverified mutation", () => {
    const events = simpleTranscript().slice(0, 1);
    events.push({ ...event("tool_proposed", { generationId: "g1", callId: "c1", tool: "edit_file", arguments: {} }), seq: 1 });
    events.push({ ...event("tool_policy", { callId: "c1", ruling: "allowed", reason: "test" }), seq: 2 });
    events.push({ ...event("tool_started", { callId: "c1" }), seq: 3 });
    // Closed on purpose: the point under test is the missing verification, so
    // the transcript must be sound everywhere else. Left unfinished, the tool
    // itself would be the first violation and this test would pass for the
    // wrong reason.
    events.push({
      ...event("tool_finished", {
        callId: "c1",
        outcome: {
          status: "succeeded",
          observations: [],
          changedPaths: [],
          verification: { status: "success", details: "patch applied" },
        },
      }),
      seq: 4,
    });
    events.push({ ...event("mutation_applied", { callId: "c1", transactionId: "tx1", paths: ["src/a.ts"] }), seq: 5 });
    events.push({ ...event("run_finished", { outcome: "succeeded", reason: "completed", exitCode: 0 }), seq: 6 });
    expect(() => validateRunTranscript(events)).toThrow(/without verifying or rolling back/);
  });

  it("rejects a finished tool that skipped admission and still changed something", () => {
    // The rule is not "a finish implies a start": a call the host rejected
    // before it could run has to be closed too, and never reaches policy —
    // there are no paths to adjudicate when the arguments do not parse. What
    // is rejected is a call that never started and claims an effect anyway,
    // which is what a lost `tool_started` would look like.
    const events = simpleTranscript().slice(0, 1);
    events.push({ ...event("tool_proposed", { generationId: "g1", callId: "c1", tool: "edit_file", arguments: {} }), seq: 1 });
    events.push({ ...event("tool_finished", { callId: "c1", outcome: { status: "failed", observations: [], changedPaths: [{ path: "a.txt", expectedKind: "file", operation: "update" }], error: { code: "TEST", message: "no" } } }), seq: 2 });
    expect(() => validateRunTranscript(events)).toThrow(/never started but reports 1 changed path/);
  });

  it("allows a tool call the host could not parse to finish without starting", () => {
    // Produced by a real model on a hard task: the tool call arrived truncated,
    // `edit_file` came back INVALID_ARGS, and nothing ran. The GPU campaign
    // found this shape being rejected by a rule that was stricter than the
    // behaviour it described.
    const events = simpleTranscript().slice(0, 1);
    events.push({ ...event("tool_proposed", { generationId: "g1", callId: "c1", tool: "edit_file", arguments: {} }), seq: 1 });
    events.push({ ...event("tool_finished", { callId: "c1", outcome: { status: "failed", observations: [], changedPaths: [], error: { code: "INVALID_ARGS", message: "arguments are not valid JSON" } } }), seq: 2 });
    events.push({ ...event("run_finished", { outcome: "failed", reason: "provider_error", exitCode: 13 }), seq: 3 });
    expect(validateRunTranscript(events, { requireFinished: true })).toHaveLength(4);
  });

  it("allows an explicit policy denial to finish as cancelled without starting", () => {
    const events = simpleTranscript().slice(0, 1);
    events.push({ ...event("tool_proposed", { generationId: "g1", callId: "c1", tool: "edit_file", arguments: {} }), seq: 1 });
    events.push({ ...event("tool_policy", { callId: "c1", ruling: "denied", reason: "headless fail closed" }), seq: 2 });
    events.push({ ...event("tool_finished", { callId: "c1", outcome: { status: "cancelled", observations: [], changedPaths: [], error: { code: "CANCELLED", message: "policy denied" } } }), seq: 3 });
    events.push({ ...event("run_finished", { outcome: "denied", reason: "policy_denied", exitCode: 10 }), seq: 4 });
    expect(validateRunTranscript(events, { requireFinished: true })).toHaveLength(5);
  });

  it("parses JSONL and rejects blank records in the middle", () => {
    const text = simpleTranscript().map((entry) => JSON.stringify(entry)).join("\n");
    expect(parseRunJsonl(`${text}\n`)).toHaveLength(5);
    expect(() => parseRunJsonl(`${text.split("\n").slice(0, 2).join("\n")}\n\n${text.split("\n").slice(2).join("\n")}`)).toThrow(/blank JSONL/);
  });

  it("canonicalizes equivalent runs while preserving semantic differences", () => {
    const left = simpleTranscript("run-left");
    const right = simpleTranscript("run-right").map((entry) => ({
      ...entry,
      timestamp: "2026-08-21T15:44:00.000Z",
    }));
    expect(canonicalRunTranscript(left)).toBe(canonicalRunTranscript(right));

    const changed = right.map((entry) => entry.type === "run_finished" ? { ...entry, outcome: "failed" as const, exitCode: 14 } : entry);
    expect(canonicalRunTranscript(left)).not.toBe(canonicalRunTranscript(changed));
  });

  it("rejects malformed event fields with a useful line number", () => {
    expect(() => validateRunEvent({ ...base, seq: 0, type: "run_finished", outcome: "succeeded", reason: "done", exitCode: -1 }, 9)).toThrow(/line 9|non-negative/);
  });

  it("rejects unknown fields in the event envelope", () => {
    expect(() => validateRunEvent({ ...base, seq: 0, type: "run_started", profile: "local", provider: { id: "x", location: "local" }, inputSource: "text", approvalMode: "deny", unknownField: true }, 1)).toThrow(/unknown field "unknownField"/);
  });

  it("rejects unknown fields in run_finished", () => {
    expect(() => validateRunEvent({ ...base, seq: 0, type: "run_finished", outcome: "succeeded", reason: "done", exitCode: 0, phantom: true }, 1)).toThrow(/unknown field "phantom"/);
  });

  it("accepts a context_handoff event and rejects one with a stray field", () => {
    const handoff = { ...base, seq: 0, type: "context_handoff", handoff: 1, reason: "context_pressure", style: "handoff",
      usedTokens: 158_136, contextSize: 196_608, removedMessages: 120, removedBytes: 460_000, text: "[LocalHarness host: context handoff]" };
    expect(validateRunEvent(handoff, 1).type).toBe("context_handoff");
    expect(() => validateRunEvent({ ...handoff, note: "x" }, 1)).toThrow(/unknown field "note"/);
    expect(() => validateRunEvent({ ...handoff, style: "summary" }, 1)).toThrow(/event.style/);
  });

  it("accepts optional mention metadata without an image payload", () => {
    const message = {
      ...base,
      seq: 0,
      type: "message",
      role: "user",
      text: "see @shot.png",
      mentions: {
        attached: [{ kind: "image", label: "shot.png", bytes: 8 }],
        skipped: [{ kind: "file", label: "../secret.txt", reason: "not a readable file in the workspace" }],
      },
    };
    expect(validateRunEvent(message, 1)).toMatchObject({ mentions: message.mentions });
    expect(() => validateRunEvent({
      ...message,
      mentions: { attached: [{ kind: "image", label: "shot.png", dataUrl: "data:image/png;base64,AA==" }], skipped: [] },
    }, 1)).toThrow(/unknown field "dataUrl"/);
  });

  it("rejects unknown fields in message events", () => {
    expect(() => validateRunEvent({ ...base, seq: 0, type: "message", role: "user", text: "hi", extra: 42 }, 1)).toThrow(/unknown field "extra"/);
  });

  it("rejects unknown fields in tool_finished", () => {
    expect(() => validateRunEvent({ ...base, seq: 0, type: "tool_finished", callId: "c1", outcome: { status: "succeeded", observations: [], changedPaths: [], verification: { status: "success", details: "ok" } }, bogus: true }, 1)).toThrow(/unknown field "bogus"/);
  });

  it("rejects unknown fields inside nested outcome objects", () => {
    expect(() => validateRunEvent({
      ...base,
      seq: 0,
      type: "tool_finished",
      callId: "c1",
      outcome: {
        status: "succeeded",
        observations: [{ timestamp: base.timestamp, message: "ok", source: "system", secret: true }],
        changedPaths: [],
        verification: { status: "success", details: "ok" },
      },
    }, 1)).toThrow(/observations\[0\].*unknown field "secret"/);
  });

  it("rejects fields from the wrong tool outcome union branch", () => {
    expect(() => validateRunEvent({
      ...base,
      seq: 0,
      type: "tool_finished",
      callId: "c1",
      outcome: {
        status: "succeeded",
        observations: [],
        changedPaths: [],
        verification: { status: "success", details: "ok" },
        error: { code: "IMPOSSIBLE", message: "must not coexist" },
      },
    }, 1)).toThrow(/outcome contains unknown field "error"/);
  });

  it("assigns append-only sequence numbers and rejects post-finish writes", () => {
    const stream = new RunEventBuffer("run-buffer", () => "2026-08-21T12:00:00.000Z");
    stream.append("run_started", { profile: "local", provider: { id: "llama.cpp", location: "local" }, inputSource: "stdin", approvalMode: "deny" });
    stream.append("run_finished", { outcome: "cancelled", reason: "SIGINT", exitCode: 11 });
    expect(stream.all().map((entry) => entry.seq)).toEqual([0, 1]);
    expect(stream.toJsonl().trim().split("\n")).toHaveLength(2);
    expect(() => stream.append("message", { role: "assistant", text: "late" })).toThrow(/after run_finished/);
  });
});
