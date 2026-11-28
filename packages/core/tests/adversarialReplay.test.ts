/**
 * Replay, against a transcript that is not intact.
 *
 * A JSONL file can lose its tail to a kill, gain a duplicate line from a
 * retried write, or arrive out of order from a merge. Replay reads it anyway,
 * because a chat the user can no longer open is a chat that is gone. What it
 * must never do is crash, and must never hand the provider a history that
 * cannot be sent — an assistant message whose tool calls have no answers
 * breaks strict chat templates, so a damaged transcript must degrade into a
 * shorter history, not an invalid one.
 *
 * The corruption is seeded, so any failure is reproducible.
 */

import type {
  ChatMessage,
  RawExecution,
  ToolAdapter,
  TranscriptEvent,
  Verification,
} from "@localharness/protocol";
import { describe, expect, it } from "vitest";
import { TurnOrchestrator, type GenerateFn } from "../src/orchestrator.js";
import { historyFromEvents } from "../src/replay.js";
import { Transcript } from "../src/transcript.js";

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const echoTool: ToolAdapter = {
  spec: {
    name: "echo",
    description: "test tool",
    parameters: { type: "object", properties: {} },
    readonly: true,
  },
  async execute(): Promise<RawExecution> {
    return {
      observations: [{ timestamp: "t", message: "ran", source: "system" }],
      changedPaths: [],
    };
  },
  async verify(): Promise<Verification> {
    return { status: "success", details: "postcondition met" };
  },
};

function scripted(script: ChatMessage[]): GenerateFn {
  return async () => {
    const message = script.shift();
    if (!message) throw new Error("script exhausted");
    return {
      message,
      finishReason: message.tool_calls ? "tool_calls" : "stop",
      metrics: { totalTokens: 10 },
    };
  };
}

const call = (id: string) => [
  { id, type: "function" as const, function: { name: "echo", arguments: "{}" } },
];

/** A session with the interleavings replay finds hardest: multi-call, text-less, plain. */
async function realTranscript(): Promise<readonly TranscriptEvent[]> {
  const transcript = new Transcript();
  const orchestrator = new TurnOrchestrator({
    generate: scripted([
      { role: "assistant", content: "looking", tool_calls: [...call("c1"), ...call("c2")] },
      { role: "assistant", content: "", tool_calls: call("c3") },
      { role: "assistant", content: "done" },
      { role: "assistant", content: "final answer" },
    ]),
    tools: [echoTool],
    transcript,
  });
  await orchestrator.runTurn("hello");
  await orchestrator.runTurn("again");
  return transcript.all();
}

/** Every tool call in the rebuilt history must have its answer. */
function danglingCalls(history: readonly ChatMessage[]): string[] {
  const answered = new Set(
    history
      .filter((message) => message.role === "tool")
      .map((message) => (message as { tool_call_id?: string }).tool_call_id),
  );
  return history
    .flatMap((message) => message.tool_calls ?? [])
    .map((toolCall) => toolCall.id)
    .filter((id) => !answered.has(id));
}

describe("replay of a damaged transcript", () => {
  it("never throws and never rebuilds an unsendable history", async () => {
    const events = await realTranscript();
    const random = mulberry32(20260815);

    for (let round = 0; round < 500; round += 1) {
      const damaged = [...events];
      const kind = Math.floor(random() * 4);
      if (kind === 0) {
        // Killed mid-write: the tail is simply gone.
        damaged.length = Math.floor(random() * damaged.length);
      } else if (kind === 1) {
        // A dropped line anywhere, which is what a partial flush looks like.
        damaged.splice(Math.floor(random() * damaged.length), 1);
      } else if (kind === 2) {
        // A retried write duplicating one event.
        const index = Math.floor(random() * damaged.length);
        damaged.splice(index, 0, damaged[index]!);
      } else {
        // Two events swapped: order damage rather than loss.
        const a = Math.floor(random() * damaged.length);
        const b = Math.floor(random() * damaged.length);
        [damaged[a], damaged[b]] = [damaged[b]!, damaged[a]!];
      }

      let history: ChatMessage[];
      try {
        history = historyFromEvents(damaged);
      } catch (error) {
        throw new Error(`round ${round} threw on a damaged transcript: ${error}`);
      }
      expect(Array.isArray(history), `round ${round}`).toBe(true);
      expect(danglingCalls(history), `round ${round} left a tool call unanswered`).toEqual([]);
      // One answer per call, and one call per id: a duplicated line must not
      // become a duplicated message.
      const ids = history.flatMap((message) => (message.tool_calls ?? []).map((c) => c.id));
      expect(new Set(ids).size, `round ${round} duplicated a tool call`).toBe(ids.length);
      const answers = history
        .filter((message) => message.role === "tool")
        .map((message) => (message as { tool_call_id?: string }).tool_call_id);
      expect(new Set(answers).size, `round ${round} duplicated a tool answer`).toBe(answers.length);
    }
  }, 60_000);

  it("survives events it has never seen", () => {
    // Forward compatibility is the same problem seen from the future: an older
    // build reading a transcript a newer one wrote must skip what it does not
    // know instead of refusing the chat.
    const alien = [
      { type: "user_message", text: "hello", seq: 1 },
      { type: "some_future_event", payload: { anything: true }, seq: 2 },
      { type: "assistant_text", text: "ok", seq: 3 },
    ] as unknown as TranscriptEvent[];
    const history = historyFromEvents(alien);
    expect(history.map((message) => message.role)).toEqual(["user", "assistant"]);
  });
});
