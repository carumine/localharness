/**
 * The reasoning record at the host seams: the profile switch reaching the
 * orchestrator, the run contract projection, and the shared work history,
 * which must never read it.
 */

import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, type LocalHarnessConfig } from "@localharness/core";
import {
  canonicalRunTranscript,
  parseRunJsonl,
  RunEventBuffer,
  type TranscriptEvent,
} from "@localharness/protocol";
import { fallbackSessionEntry, sessionDigest } from "../src/history.js";
import { profileOrchestratorOptions, reasoningPolicy } from "../src/orchestration.js";
import { createRunProjectionState, projectTranscriptEvent } from "../src/runContract.js";

const stamp = { seq: 0, timestamp: "2026-11-20T12:00:00.000Z" };

function withReasoning(extra: Partial<NonNullable<LocalHarnessConfig["transcripts"]>> = {}): LocalHarnessConfig {
  return {
    ...structuredClone(DEFAULT_CONFIG),
    transcripts: { maxTotalBytes: 67_108_864, reasoning: true, ...extra },
  };
}

const EVENTS: TranscriptEvent[] = [
  { ...stamp, type: "user_message", text: "read alpha.txt" },
  {
    ...stamp,
    type: "assistant_reasoning",
    generation: 1,
    text: "The file is small, one read is enough.",
    originalBytes: 38,
    truncated: false,
    redactions: 0,
  },
  { ...stamp, type: "assistant_text", text: "Reading it." },
  { ...stamp, type: "generation_metrics", generation: 1, metrics: { completionTokens: 9 } },
  { ...stamp, type: "tool_call_proposed", request: { callId: "call_0", name: "read_file", arguments: { path: "alpha.txt" } } },
  { ...stamp, type: "tool_call_policy", callId: "call_0", decision: { ruling: "allowed", reason: "read-only" } },
  { ...stamp, type: "tool_call_started", callId: "call_0" },
  {
    ...stamp,
    type: "tool_call_finished",
    callId: "call_0",
    outcome: {
      status: "succeeded",
      observations: [{ timestamp: stamp.timestamp, message: "alpha", source: "stdout" }],
      changedPaths: [],
      verification: { status: "success", details: "read" },
    },
  },
  {
    ...stamp,
    type: "assistant_reasoning",
    generation: 2,
    text: "It says alpha. Done.",
    originalBytes: 20,
    truncated: false,
    redactions: 0,
  },
  { ...stamp, type: "assistant_text", text: "It contains alpha." },
  { ...stamp, type: "generation_metrics", generation: 2, metrics: { completionTokens: 4 } },
  { ...stamp, type: "turn_stopped", reason: "completed", detail: "done" },
];

describe("reasoning policy from the profile", () => {
  it("is absent by default and when the switch is off", () => {
    expect(reasoningPolicy(structuredClone(DEFAULT_CONFIG), {})).toBeUndefined();
    expect(reasoningPolicy(withReasoning({ reasoning: false }), {})).toBeUndefined();
    expect("transcriptReasoning" in profileOrchestratorOptions(structuredClone(DEFAULT_CONFIG), () => 1, {})).toBe(false);
  });

  it("reaches the orchestrator with the bound and the credential values of the environment", () => {
    const env = {
      LOCALHARNESS_API_KEY: "sk-local-0123456789",
      GITHUB_TOKEN: "short",
      DB_PASSWORD: "correct-horse-battery",
      PATH: "/usr/bin:/bin",
    };
    expect(profileOrchestratorOptions(withReasoning(), () => 1, env).transcriptReasoning).toEqual({
      maxBytes: 262_144,
      secretValues: ["sk-local-0123456789", "correct-horse-battery"],
    });
    expect(reasoningPolicy(withReasoning({ reasoningMaxBytes: 4096 }), {})).toEqual({ maxBytes: 4096 });
  });
});

describe("run contract projection", () => {
  it("emits a valid reasoning event per generation, and the answer carries that generation", () => {
    const stream = new RunEventBuffer("run-reasoning");
    stream.append("run_started", {
      profile: "alpha",
      provider: { id: "llama.cpp", location: "local" },
      inputSource: "text",
      approvalMode: "policy",
    });
    const state = createRunProjectionState();
    for (const event of EVENTS) projectTranscriptEvent(event, stream, state);
    stream.append("run_finished", { outcome: "succeeded", reason: "completed", exitCode: 0 });

    const events = parseRunJsonl(stream.toJsonl());
    const reasoning = events.filter((event) => event.type === "reasoning");
    expect(reasoning).toMatchObject([
      { generationId: "generation-1", generation: 1, text: "The file is small, one read is enough.", truncated: false },
      { generationId: "generation-2", generation: 2, text: "It says alpha. Done." },
    ]);
    const answers = events.filter((event) => event.type === "message" && event.role === "assistant");
    expect(answers.map((event) => (event.type === "message" ? event.generationId : ""))).toEqual([
      "generation-1",
      "generation-2",
    ]);
    // Deterministic content stays in the canonical form used for parity.
    expect(canonicalRunTranscript(events)).toContain("It says alpha. Done.");
  });

  it("rejects a malformed reasoning event", () => {
    const base = {
      schemaVersion: 1,
      runId: "r",
      timestamp: stamp.timestamp,
    };
    const started = {
      ...base,
      seq: 0,
      type: "run_started",
      profile: "p",
      provider: { id: "llama.cpp", location: "local" },
      inputSource: "text",
      approvalMode: "policy",
    };
    const good = {
      ...base,
      seq: 1,
      type: "reasoning",
      generationId: "generation-1",
      generation: 1,
      text: "",
      originalBytes: 12,
      truncated: true,
      redactions: 0,
    };
    const jsonl = (second: object) => `${JSON.stringify(started)}\n${JSON.stringify(second)}\n`;
    expect(() => parseRunJsonl(jsonl(good))).not.toThrow();
    expect(() => parseRunJsonl(jsonl({ ...good, truncated: "no" }))).toThrow(/truncated/u);
    expect(() => parseRunJsonl(jsonl({ ...good, extra: 1 }))).toThrow(/unknown field/u);
    expect(() => parseRunJsonl(jsonl({ ...good, originalBytes: -1 }))).toThrow(/originalBytes/u);
  });
});

describe("shared work history", () => {
  it("never reads the reasoning record", () => {
    const digest = sessionDigest(EVENTS);
    expect(digest).toContain("It contains alpha.");
    expect(digest).not.toContain("one read is enough");
    expect(digest).not.toContain("It says alpha. Done.");
    const entry = fallbackSessionEntry(
      EVENTS,
      { chatId: "chat", project: "workspace", folder: "~/workspace", config: {} } as unknown as Parameters<
        typeof fallbackSessionEntry
      >[1],
      "close",
    );
    expect(JSON.stringify(entry)).not.toContain("one read is enough");
  });
});
