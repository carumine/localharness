/**
 * The lifecycle rules of RunEventV1, stated as the streams they must reject.
 *
 * A format check ("is this valid JSON with the right fields?") cannot tell a
 * finished run from an abandoned one, and it was the abandoned shapes that
 * mattered: a tool that started and never finished, a mutation applied and
 * never verified, an outcome of `succeeded` next to a non-zero exit code. Each
 * test below is one of those shapes, written as the event sequence a broken
 * host would actually emit.
 */

import { describe, expect, it } from "vitest";
import {
  allowedExitCodes,
  canonicalRunTranscript,
  parseRunJsonl,
  runExitCode,
  runFinished,
  RunContractValidationError,
  validateRunTranscript,
  type RunEventV1,
  type RunEventType,
} from "../src/index.js";

const RUN = "run-1";

/**
 * Assemble a transcript from bare payloads, adding the envelope fields the
 * buffer would add. Tests can then say what the stream contains without
 * repeating schemaVersion/runId/seq/timestamp thirteen times.
 */
function transcript(
  ...events: ReadonlyArray<{ type: RunEventType } & Record<string, unknown>>
): RunEventV1[] {
  return events.map(
    (event, index) =>
      ({
        schemaVersion: 1,
        runId: RUN,
        seq: index,
        timestamp: new Date(Date.UTC(2026, 7, 22, 12, 0, index)).toISOString(),
        ...event,
      }) as unknown as RunEventV1,
  );
}

const START = {
  type: "run_started" as const,
  profile: "local",
  provider: { id: "llama.cpp", location: "local" as const },
  inputSource: "text" as const,
  approvalMode: "policy" as const,
};

const propose = (callId: string, tool = "edit_file") => ({
  type: "tool_proposed" as const,
  generationId: "generation-1",
  callId,
  tool,
  arguments: {},
});

const policy = (callId: string, ruling: "allowed" | "denied" | "ask") => ({
  type: "tool_policy" as const,
  callId,
  ruling,
  reason: "test",
});

const succeededOutcome = {
  status: "succeeded" as const,
  observations: [],
  changedPaths: [],
  verification: { status: "success" as const, details: "exit code 0" },
};

const cancelledOutcome = {
  status: "cancelled" as const,
  observations: [],
  changedPaths: [],
  error: { code: "DENIED", message: "policy denied the call" },
};

const finish = (outcome: string, reason = "completed") => ({
  type: "run_finished" as const,
  ...runFinished(outcome as never, reason),
});

/** Assert the transcript is rejected, and that the message says why. */
function rejects(events: readonly unknown[], expected: RegExp): void {
  expect(() => validateRunTranscript(events)).toThrow(RunContractValidationError);
  expect(() => validateRunTranscript(events)).toThrow(expected);
}

describe("run lifecycle: shapes that must be rejected", () => {
  it("rejects a tool that started and never finished", () => {
    rejects(
      transcript(
        START,
        propose("c1"),
        policy("c1", "allowed"),
        { type: "tool_started", callId: "c1" },
        finish("succeeded"),
      ),
      /still running/u,
    );
  });

  it("rejects a proposal that never received a policy decision", () => {
    rejects(
      transcript(
        START,
        propose("c1"),
        { type: "tool_started", callId: "c1" },
        finish("succeeded"),
      ),
      /without admission/u,
    );
  });

  it("rejects an approval that was requested and never resolved", () => {
    rejects(
      transcript(
        START,
        propose("c1"),
        policy("c1", "ask"),
        { type: "approval_requested", callId: "c1", tool: "edit_file" },
        finish("failed", "provider_error"),
      ),
      /still unresolved/u,
    );
  });

  it("rejects an asking policy that never asked", () => {
    rejects(
      transcript(START, propose("c1"), policy("c1", "ask"), finish("failed", "provider_error")),
      /no approval was requested/u,
    );
  });

  it("rejects a tool that started after being denied", () => {
    rejects(
      transcript(
        START,
        propose("c1"),
        policy("c1", "denied"),
        { type: "tool_started", callId: "c1" },
        finish("denied", "policy_denied"),
      ),
      /without admission/u,
    );
  });

  it("rejects a mutation applied and never verified", () => {
    rejects(
      transcript(
        START,
        propose("c1"),
        policy("c1", "allowed"),
        { type: "tool_started", callId: "c1" },
        { type: "tool_finished", callId: "c1", outcome: succeededOutcome },
        { type: "mutation_applied", callId: "c1", transactionId: "t1", paths: ["a.txt"] },
        finish("succeeded"),
      ),
      /without verifying or rolling back/u,
    );
  });

  it("rejects a succeeded run whose mutation could not be verified", () => {
    rejects(
      transcript(
        START,
        propose("c1"),
        policy("c1", "allowed"),
        { type: "tool_started", callId: "c1" },
        { type: "tool_finished", callId: "c1", outcome: succeededOutcome },
        { type: "mutation_applied", callId: "c1", transactionId: "t1", paths: ["a.txt"] },
        {
          type: "mutation_verified",
          callId: "c1",
          transactionId: "t1",
          status: "unavailable",
          paths: ["a.txt"],
          detail: "no verifier for this path",
        },
        finish("succeeded"),
      ),
      /unverified mutation/u,
    );
  });

  it("rejects a succeeded run whose rollback failed", () => {
    rejects(
      transcript(
        START,
        propose("c1"),
        policy("c1", "allowed"),
        { type: "tool_started", callId: "c1" },
        { type: "tool_finished", callId: "c1", outcome: succeededOutcome },
        { type: "mutation_applied", callId: "c1", transactionId: "t1", paths: ["a.txt"] },
        {
          type: "mutation_verified",
          callId: "c1",
          transactionId: "t1",
          status: "success",
          paths: ["a.txt"],
          detail: "hash matched",
        },
        {
          type: "rollback_finished",
          callId: "c1",
          transactionId: "t1",
          status: "failure",
          paths: ["a.txt"],
          detail: "could not restore",
        },
        finish("succeeded"),
      ),
      /failed rollback/u,
    );
  });

  it("rejects a succeeded run that denied a call", () => {
    rejects(
      transcript(
        START,
        propose("c1"),
        policy("c1", "denied"),
        { type: "tool_finished", callId: "c1", outcome: cancelledOutcome },
        finish("succeeded"),
      ),
      /succeeded run denied/u,
    );
  });

  it("rejects outcome succeeded with a non-zero exit code", () => {
    rejects(
      transcript(START, {
        type: "run_finished",
        outcome: "succeeded",
        reason: "completed",
        exitCode: 14,
      }),
      /does not match outcome succeeded/u,
    );
  });

  it("rejects outcome failed with exit code zero", () => {
    rejects(
      transcript(START, {
        type: "run_finished",
        outcome: "failed",
        reason: "provider_error",
        exitCode: 0,
      }),
      /does not match outcome failed/u,
    );
  });

  it("rejects an event appended after run_finished", () => {
    rejects(
      transcript(START, finish("succeeded"), {
        type: "message",
        role: "assistant",
        text: "one more thing",
      }),
      /must be the final event/u,
    );
  });

  it("rejects a second run_finished", () => {
    rejects(
      transcript(START, finish("succeeded"), finish("failed", "provider_error")),
      /must be the final event/u,
    );
  });

  it("rejects a transcript that does not start with run_started", () => {
    rejects(
      transcript({ type: "message", role: "user", text: "hello" }, finish("succeeded")),
      /must start with run_started/u,
    );
  });

  it("rejects a second run_started", () => {
    rejects(transcript(START, START, finish("succeeded")), /only once/u);
  });

  it("rejects an event carrying another runId", () => {
    const events = transcript(START, finish("succeeded"));
    (events[1] as { runId: string }).runId = "run-2";
    rejects(events, /belongs to another run/u);
  });

  it("rejects a gap in the sequence", () => {
    const events = transcript(START, finish("succeeded"));
    (events[1] as { seq: number }).seq = 5;
    rejects(events, /expected 1/u);
  });

  it("rejects a call proposed twice", () => {
    rejects(
      transcript(START, propose("c1"), propose("c1"), finish("failed", "provider_error")),
      /proposed twice/u,
    );
  });

  it("rejects a call given a policy twice", () => {
    rejects(
      transcript(
        START,
        propose("c1"),
        policy("c1", "allowed"),
        policy("c1", "denied"),
        finish("failed", "provider_error"),
      ),
      /policy twice/u,
    );
  });

  it("rejects a tool started twice", () => {
    rejects(
      transcript(
        START,
        propose("c1"),
        policy("c1", "allowed"),
        { type: "tool_started", callId: "c1" },
        { type: "tool_started", callId: "c1" },
        finish("failed", "provider_error"),
      ),
      /started twice/u,
    );
  });

  it("rejects a tool finished twice", () => {
    rejects(
      transcript(
        START,
        propose("c1"),
        policy("c1", "allowed"),
        { type: "tool_started", callId: "c1" },
        { type: "tool_finished", callId: "c1", outcome: succeededOutcome },
        { type: "tool_finished", callId: "c1", outcome: succeededOutcome },
        finish("succeeded"),
      ),
      /finished twice/u,
    );
  });

  it("rejects a mutation verified twice", () => {
    const verified = {
      type: "mutation_verified" as const,
      callId: "c1",
      transactionId: "t1",
      status: "success" as const,
      paths: ["a.txt"],
      detail: "hash matched",
    };
    rejects(
      transcript(
        START,
        propose("c1"),
        policy("c1", "allowed"),
        { type: "tool_started", callId: "c1" },
        { type: "tool_finished", callId: "c1", outcome: succeededOutcome },
        { type: "mutation_applied", callId: "c1", transactionId: "t1", paths: ["a.txt"] },
        verified,
        verified,
        finish("succeeded"),
      ),
      /verified twice/u,
    );
  });

  it("rejects a mutation verified before it was applied", () => {
    rejects(
      transcript(
        START,
        propose("c1"),
        policy("c1", "allowed"),
        { type: "tool_started", callId: "c1" },
        {
          type: "mutation_verified",
          callId: "c1",
          transactionId: "t1",
          status: "success",
          paths: ["a.txt"],
          detail: "hash matched",
        },
        { type: "tool_finished", callId: "c1", outcome: succeededOutcome },
        finish("succeeded"),
      ),
      /before it was applied/u,
    );
  });
});

describe("run lifecycle: shapes that must be accepted", () => {
  it("accepts a run with no tools at all", () => {
    const events = transcript(
      START,
      { type: "message", role: "user", text: "hello" },
      { type: "message", role: "assistant", text: "hello to you", generationId: "generation-1" },
      finish("succeeded"),
    );
    expect(validateRunTranscript(events)).toHaveLength(4);
  });

  it("accepts provider model time in generation metrics", () => {
    const events = transcript(
      START,
      {
        type: "generation_metrics",
        generationId: "generation-1",
        generation: 1,
        metrics: { elapsedMs: 1200, modelTimeMs: 840, promptTokens: 10 },
      },
      finish("succeeded"),
    );
    expect(validateRunTranscript(events)).toHaveLength(3);
    expect(canonicalRunTranscript(events)).not.toContain("modelTimeMs");
  });

  it("accepts prompt cache metrics in generation metrics", () => {
    const events = transcript(
      START,
      {
        type: "generation_metrics",
        generationId: "generation-1",
        generation: 1,
        metrics: {
          promptTokens: 1200,
          cachedPromptTokens: 960,
          processedPromptTokens: 240,
        },
      },
      finish("succeeded"),
    );
    expect(validateRunTranscript(events)).toHaveLength(3);
    expect(canonicalRunTranscript(events)).toContain("cachedPromptTokens");
    expect(canonicalRunTranscript(events)).toContain("processedPromptTokens");
  });

  it("accepts a denial that never started the tool", () => {
    const events = transcript(
      START,
      propose("c1"),
      policy("c1", "denied"),
      { type: "tool_finished", callId: "c1", outcome: cancelledOutcome },
      finish("denied", "policy_denied"),
    );
    expect(validateRunTranscript(events)).toHaveLength(5);
  });

  it("accepts an applied mutation that was rolled back instead of verified", () => {
    const events = transcript(
      START,
      propose("c1"),
      policy("c1", "allowed"),
      { type: "tool_started", callId: "c1" },
      { type: "tool_finished", callId: "c1", outcome: cancelledOutcome },
      { type: "mutation_applied", callId: "c1", transactionId: "t1", paths: ["a.txt"] },
      {
        type: "rollback_finished",
        callId: "c1",
        transactionId: "t1",
        status: "success",
        paths: ["a.txt"],
        detail: "restored from journal",
      },
      finish("failed", "rollback_failed"),
    );
    expect(validateRunTranscript(events)).toHaveLength(8);
  });

  it("accepts a call the turn closed before it was ever adjudicated", () => {
    // A batch where the first proposal ends the turn leaves the rest exactly
    // here: proposed, never given a policy, never run, closed as cancelled so
    // the model's history has a result for every call it made. The first
    // version of this rule demanded a denial and rejected this shape, which a
    // real run against a real model produced within minutes.
    const events = transcript(
      START,
      propose("c1", "run_command"),
      policy("c1", "denied"),
      { type: "tool_finished", callId: "c1", outcome: cancelledOutcome },
      propose("c2", "run_command"),
      { type: "tool_finished", callId: "c2", outcome: cancelledOutcome },
      finish("denied", "policy_denied"),
    );
    expect(validateRunTranscript(events)).toHaveLength(7);
  });

  it("accepts a call the host rejected before it could start", () => {
    // A truncated tool call: the model emitted arguments that are not valid
    // JSON, the host adjudicated the request itself and closed it as failed
    // without ever running it. Nothing was claimed and nothing was changed.
    //
    // The rule here used to read `failed` as a claim of effect and rejected
    // this. The GPU campaign produced it on a hard task within minutes — the
    // second time a rule written here was stricter than the behaviour it was
    // meant to describe.
    const events = transcript(
      START,
      propose("c1"),
      {
        type: "tool_finished",
        callId: "c1",
        outcome: {
          status: "failed",
          observations: [],
          changedPaths: [],
          error: { code: "INVALID_ARGS", message: "arguments are not valid JSON" },
        },
      },
      finish("failed", "provider_error"),
    );
    expect(validateRunTranscript(events)).toHaveLength(4);
  });

  it("rejects a call that never started but reports changed paths", () => {
    // The shape the narrower rule exists to catch, and that the old one let
    // through: a lost `tool_started` behind a result that really did change
    // the workspace.
    rejects(
      transcript(
        START,
        propose("c1"),
        policy("c1", "allowed"),
        {
          type: "tool_finished",
          callId: "c1",
          outcome: {
            status: "failed",
            observations: [],
            changedPaths: [
              { path: "a.txt", expectedKind: "file", operation: "update" },
            ],
            error: { code: "EXIT_NONZERO", message: "the tool broke halfway" },
          },
        },
        finish("failed", "provider_error"),
      ),
      /never started but reports 1 changed path/u,
    );
  });

  it("still rejects a call that succeeded without ever starting", () => {
    rejects(
      transcript(
        START,
        propose("c1"),
        policy("c1", "allowed"),
        { type: "tool_finished", callId: "c1", outcome: succeededOutcome },
        finish("succeeded"),
      ),
      /finished as succeeded without ever starting/u,
    );
  });

  it("rejects a call that finished without ever being proposed", () => {
    rejects(
      transcript(
        START,
        { type: "tool_finished", callId: "ghost", outcome: cancelledOutcome },
        finish("failed", "provider_error"),
      ),
      /without being proposed/u,
    );
  });

  it("accepts an unfinished tool when the run itself never finished", () => {
    // A killed process leaves exactly this: the closing rules are about a run
    // that closed, and this one did not.
    const events = transcript(
      START,
      propose("c1"),
      policy("c1", "allowed"),
      { type: "tool_started", callId: "c1" },
    );
    expect(validateRunTranscript(events)).toHaveLength(4);
    expect(() => validateRunTranscript(events, { requireFinished: true })).toThrow(
      /ended without run_finished/u,
    );
  });
});

describe("outcome and exit code come from one table", () => {
  it("maps every outcome to the documented code", () => {
    expect(runExitCode("succeeded", "completed")).toBe(0);
    expect(runExitCode("denied", "policy_denied")).toBe(10);
    expect(runExitCode("cancelled", "cancelled")).toBe(11);
    expect(runExitCode("timed_out", "timeout")).toBe(12);
    expect(runExitCode("aborted", "internal_error")).toBe(17);
  });

  it("separates the three failure kinds by reason", () => {
    expect(runExitCode("failed", "provider_error")).toBe(13);
    expect(runExitCode("failed", "context_exhausted")).toBe(13);
    expect(runExitCode("failed", "mutation_verification_failed")).toBe(15);
    expect(runExitCode("failed", "rollback_failed")).toBe(15);
    expect(runExitCode("failed", "unresolved_warnings")).toBe(15);
    expect(runExitCode("failed", "tool_error")).toBe(14);
  });

  it("treats an unknown failure reason as the generic tool failure", () => {
    expect(runExitCode("failed", "something nobody has written yet")).toBe(14);
  });

  it("allows exactly one code per single-valued outcome", () => {
    expect(allowedExitCodes("succeeded")).toEqual([0]);
    expect(allowedExitCodes("cancelled")).toEqual([11]);
    expect(allowedExitCodes("failed")).toEqual([13, 14, 15]);
  });
});

describe("JSONL fixtures", () => {
  const valid = transcript(
    START,
    { type: "message", role: "user", text: "hello" },
    finish("succeeded"),
  )
    .map((event) => JSON.stringify(event))
    .join("\n");

  it("parses a valid stream", () => {
    expect(parseRunJsonl(`${valid}\n`)).toHaveLength(3);
  });

  it("rejects a blank line in the middle", () => {
    const [first, ...rest] = valid.split("\n");
    expect(() => parseRunJsonl(`${first}\n\n${rest.join("\n")}\n`)).toThrow(/blank JSONL line/u);
  });

  it("rejects a truncated final record, the way a killed writer leaves one", () => {
    expect(() => parseRunJsonl(`${valid.slice(0, valid.length - 12)}\n`)).toThrow(/invalid JSON/u);
  });

  it("reports the line number of the offending record", () => {
    try {
      parseRunJsonl(`${valid}\nnot json\n`);
      expect.unreachable("the parser accepted a malformed record");
    } catch (error) {
      expect(error).toBeInstanceOf(RunContractValidationError);
      expect((error as RunContractValidationError).line).toBe(4);
    }
  });

  it("keeps the canonical form free of wall-clock time and run identity", () => {
    const canonical = canonicalRunTranscript(parseRunJsonl(`${valid}\n`));
    expect(canonical).not.toContain("2026-08-22");
    expect(canonical).not.toContain(RUN);
  });
});
