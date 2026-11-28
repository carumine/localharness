/**
 * P2 first-emission observation projection: heavy tool output enters the
 * provider history already compact, the canonical transcript keeps every byte,
 * and no message the provider has already seen is ever rewritten.
 */

import { describe, expect, it } from "vitest";
import type {
  ChatMessage,
  Observation,
  RawExecution,
  ToolAdapter,
  ToolOutcome,
  Verification,
} from "@localharness/protocol";
import { ConfigError } from "../src/config.js";
import { historyFromEvents } from "../src/replay.js";
import { Transcript } from "../src/transcript.js";
import { utf8Bytes } from "../src/bytes.js";
import {
  TurnOrchestrator,
  type GenerateFn,
  type ObservationProjectionPolicy,
} from "../src/orchestrator.js";
import {
  projectObservationMessage,
  projectObservations,
} from "../src/turn/observationProjection.js";

const BUDGET = 1024;
const POLICY: ObservationProjectionPolicy = {
  budgetsByTool: { big_reader: BUDGET },
};

/** Deterministic numbered lines, so an elision is visible by content. */
function lines(count: number, prefix = "line"): string {
  return Array.from({ length: count }, (_, i) => `${prefix} ${i + 1}`).join("\n");
}

function observation(
  message: string,
  source: Observation["source"] = "stdout",
): Observation {
  return { timestamp: "t", message, source };
}

function succeeded(observations: Observation[]): ToolOutcome {
  return {
    status: "succeeded",
    observations,
    changedPaths: [],
    verification: { status: "success", details: "postcondition met" },
  };
}

function bigReader(text: string, source: Observation["source"] = "stdout"): ToolAdapter {
  return {
    spec: {
      name: "big_reader",
      description: "Reads a lot.",
      parameters: { type: "object", properties: {}, required: [] },
      readonly: true,
    },
    async execute(): Promise<RawExecution> {
      return { observations: [observation(text, source)], changedPaths: [] };
    },
    async verify(): Promise<Verification> {
      return { status: "success", details: "postcondition met" };
    },
  };
}

function failingReader(text: string): ToolAdapter {
  return {
    ...bigReader(text),
    async execute(): Promise<RawExecution> {
      return {
        observations: [observation(text)],
        changedPaths: [],
        error: { code: "EXIT_NONZERO", message: "exit 1" },
      };
    },
  };
}

function toolCallMessage(id: string, name: string): ChatMessage {
  return {
    role: "assistant",
    content: "",
    tool_calls: [{ id, type: "function", function: { name, arguments: "{}" } }],
  };
}

async function runTurn(options: {
  adapter: ToolAdapter;
  projection?: ObservationProjectionPolicy;
}) {
  const script: ChatMessage[] = [
    toolCallMessage("c1", options.adapter.spec.name),
    { role: "assistant", content: "done" },
  ];
  const seen: ChatMessage[][] = [];
  const generate: GenerateFn = async (messages) => {
    seen.push(messages.map((message) => ({ ...message })));
    const message = script.shift();
    if (!message) throw new Error("script exhausted");
    return { message, finishReason: message.tool_calls ? "tool_calls" : "stop" };
  };
  const transcript = new Transcript();
  await new TurnOrchestrator({
    generate,
    tools: [options.adapter],
    transcript,
    systemMessage: "system",
    ...(options.projection ? { observationProjection: options.projection } : {}),
  }).runTurn("read it");
  const toolMessages = (seen.at(-1) ?? []).filter(
    (message) => message.role === "tool",
  );
  return { transcript, toolMessages };
}

describe("projectObservationMessage", () => {
  it("leaves text within budget completely alone", () => {
    expect(projectObservationMessage("short", BUDGET, "read_file")).toBeUndefined();
  });

  it("keeps a verbatim head and tail with the middle named, not silently cut", () => {
    const text = lines(400);
    const projected = projectObservationMessage(text, BUDGET, "read_file")!;
    expect(projected.startsWith("line 1\n")).toBe(true);
    expect(projected.endsWith("line 400")).toBe(true);
    expect(projected).toMatch(
      /\[\.\.\. localharness elided \d+ bytes \(\d+ lines\) between the kept head and tail; /,
    );
    expect(utf8Bytes(projected)).toBeLessThan(utf8Bytes(text));
    expect(utf8Bytes(projected)).toBeLessThanOrEqual(BUDGET);
  });

  it("names a retrieval route the tool can actually honor", () => {
    const text = lines(400);
    expect(projectObservationMessage(text, BUDGET, "read_file")).toContain(
      "re-read the missing region with read_file using start_line/end_line",
    );
    // run_command cannot hand back the middle of a past run, and says so
    // instead of implying a pointer that leads nowhere.
    expect(projectObservationMessage(text, BUDGET, "run_command")).toContain(
      "not stored",
    );
  });

  it("reports the elided bytes exactly", () => {
    const text = lines(400);
    const projected = projectObservationMessage(text, BUDGET, "read_file")!;
    const elided = Number(/elided (\d+) bytes/.exec(projected)![1]);
    const marker = /\[\.\.\. localharness elided[^\]]*\]/.exec(projected)![0];
    const kept = utf8Bytes(projected) - utf8Bytes(marker) - 2; // two \n
    expect(kept + elided).toBe(utf8Bytes(text));
  });

  it("never returns something longer than what it replaces", () => {
    // The marker costs bytes, so a projection that would not reclaim a real
    // share of the message is refused instead of being measured as a saving
    // afterwards. The byte where that flips moves with the marker's wording,
    // so assert the invariant across every budget under the text length
    // rather than pinning the single budget that used to sit on the margin.
    const text = lines(20);
    const total = utf8Bytes(text);
    expect(projectObservationMessage(text, 1, "read_file")).toBeUndefined();
    for (let budget = total - 1; budget > 0; budget -= 1) {
      const projected = projectObservationMessage(text, budget, "read_file");
      if (projected === undefined) continue;
      expect(utf8Bytes(projected)).toBeLessThanOrEqual(budget);
      expect(utf8Bytes(projected)).toBeLessThan(total);
    }
  });

  it("never splits a multi-byte character", () => {
    const text = `${"è".repeat(4000)}\n${"漢".repeat(4000)}`;
    const projected = projectObservationMessage(text, BUDGET, "read_file")!;
    expect(projected).not.toContain("�");
    expect(projected.startsWith("è")).toBe(true);
    expect(projected.endsWith("漢")).toBe(true);
  });

  it("still cuts a single enormous line with no boundary to snap to", () => {
    const text = "x".repeat(50_000);
    const projected = projectObservationMessage(text, BUDGET, "run_command")!;
    expect(utf8Bytes(projected)).toBeLessThan(utf8Bytes(text));
  });

  it("is deterministic for the same input and budget", () => {
    const text = lines(400);
    expect(projectObservationMessage(text, BUDGET, "read_file")).toBe(
      projectObservationMessage(text, BUDGET, "read_file"),
    );
  });
});

describe("projectObservations", () => {
  it("does nothing without a policy, or for a tool with no budget", () => {
    const outcome = succeeded([observation(lines(400))]);
    expect(projectObservations(outcome, "big_reader", undefined)).toBeUndefined();
    expect(projectObservations(outcome, "other_tool", POLICY)).toBeUndefined();
    expect(projectObservations(outcome, undefined, POLICY)).toBeUndefined();
  });

  it("never touches a failed outcome: error evidence stays verbatim", () => {
    const failed: ToolOutcome = {
      status: "failed",
      observations: [observation(lines(400))],
      changedPaths: [],
      error: { code: "EXIT_NONZERO", message: "exit 1" },
    };
    expect(projectObservations(failed, "big_reader", POLICY)).toBeUndefined();
  });

  it("never touches a cancelled outcome", () => {
    const cancelled: ToolOutcome = {
      status: "cancelled",
      observations: [observation(lines(400))],
      changedPaths: [],
      error: { code: "CANCELLED", message: "stopped" },
    };
    expect(projectObservations(cancelled, "big_reader", POLICY)).toBeUndefined();
  });

  it("never touches host-authored system or notice observations", () => {
    // edit_file anchors travel as `system`: eliding them would break the
    // next hunk, and a `notice` is the only record that the host changed the
    // request. Both are left whole even when they are long.
    for (const source of ["system", "notice"] as const) {
      const outcome = succeeded([observation(lines(400), source)]);
      expect(projectObservations(outcome, "big_reader", POLICY)).toBeUndefined();
    }
  });

  it("projects stdout while leaving a sibling notice intact", () => {
    const notice = "the host relaxed one hunk";
    const result = projectObservations(
      succeeded([observation(lines(400)), observation(notice, "notice")]),
      "big_reader",
      POLICY,
    )!;
    expect(result.messages[1]).toBe(notice);
    expect(result.sources).toEqual(["stdout"]);
    expect(result.reclaimedBytes).toBeGreaterThan(0);
    expect(result.projectedBytes).toBeLessThan(result.originalBytes);
  });
});

describe("first-emission projection inside a turn", () => {
  it("compacts the provider message and keeps the transcript complete", async () => {
    const text = lines(400);
    const { transcript, toolMessages } = await runTurn({
      adapter: bigReader(text),
      projection: POLICY,
    });
    expect(toolMessages).toHaveLength(1);
    expect(utf8Bytes(String(toolMessages[0].content))).toBeLessThan(
      utf8Bytes(text),
    );
    const finished = transcript
      .all()
      .find((event) => event.type === "tool_call_finished");
    // The audit log keeps every byte the tool produced.
    expect(finished?.outcome.observations[0]?.message).toBe(text);
  });

  it("records what was reclaimed, per tool and per stream", async () => {
    const { transcript } = await runTurn({
      adapter: bigReader(lines(400)),
      projection: POLICY,
    });
    const event = transcript
      .all()
      .find((item) => item.type === "observation_projected");
    expect(event).toMatchObject({
      callId: "c1",
      tool: "big_reader",
      sources: ["stdout"],
      budgetBytes: BUDGET,
    });
    expect(event!.reclaimedBytes).toBe(
      event!.originalBytes - event!.projectedBytes,
    );
    expect(event!.elidedLines).toBeGreaterThan(0);
  });

  it("emits nothing and changes nothing when the policy is absent", async () => {
    const text = lines(400);
    const { transcript, toolMessages } = await runTurn({
      adapter: bigReader(text),
    });
    expect(String(toolMessages[0].content)).toContain("line 200");
    expect(
      transcript.all().some((item) => item.type === "observation_projected"),
    ).toBe(false);
  });

  it("leaves a failed call verbatim even with the policy armed", async () => {
    const text = lines(400);
    const { transcript, toolMessages } = await runTurn({
      adapter: failingReader(text),
      projection: POLICY,
    });
    expect(String(toolMessages[0].content)).toContain("line 200");
    expect(
      transcript.all().some((item) => item.type === "observation_projected"),
    ).toBe(false);
  });

  it("replays byte-identically with the same policy", async () => {
    const { transcript, toolMessages } = await runTurn({
      adapter: bigReader(lines(400)),
      projection: POLICY,
    });
    const replayed = historyFromEvents(transcript.all(), POLICY).filter(
      (message) => message.role === "tool",
    );
    expect(replayed).toEqual(toolMessages);
  });

  it("replays the full text when the resumed session has no policy", async () => {
    const text = lines(400);
    const { transcript } = await runTurn({
      adapter: bigReader(text),
      projection: POLICY,
    });
    const replayed = historyFromEvents(transcript.all()).filter(
      (message) => message.role === "tool",
    );
    // The transcript never lost anything, so a host that drops the policy
    // rebuilds the complete observation — and pays one re-prefill for it.
    expect(String(replayed[0].content)).toContain("line 200");
  });

  it("refuses a budget naming a tool the host does not register", () => {
    expect(
      () =>
        new TurnOrchestrator({
          generate: async () => ({
            message: { role: "assistant", content: "done" },
            finishReason: "stop",
          }),
          tools: [bigReader("x")],
          transcript: new Transcript(),
          observationProjection: { budgetsByTool: { nope: BUDGET } },
        }),
    ).toThrow(ConfigError);
  });

  it("validates programmatic projection policies like parsed profiles", () => {
    for (const budgetsByTool of [{}, { big_reader: 511 }, { big_reader: 1.5 }]) {
      expect(
        () =>
          new TurnOrchestrator({
            generate: async () => ({
              message: { role: "assistant", content: "done" },
              finishReason: "stop",
            }),
            tools: [bigReader("x")],
            transcript: new Transcript(),
            observationProjection: { budgetsByTool },
          }),
      ).toThrow(ConfigError);
    }
  });
});
