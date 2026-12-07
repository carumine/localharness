/**
 * A chat rebuilt from its transcript on the same endpoint (reopened, the host
 * reloaded, a session policy changed) must send the provider a request whose
 * prefix is the last request it sent: the reasoning of earlier generations and
 * the host's reminder envelopes included. Without them llama-server finds a
 * different prefix and reads the whole conversation again (130.9 s and 217.5 s
 * on 06/12, 166,385 tokens).
 */

import { describe, expect, it } from "vitest";
import type {
  ChatMessage,
  RawExecution,
  ToolAdapter,
  TranscriptEvent,
  Verification,
} from "@localharness/protocol";
import { Transcript } from "../src/transcript.js";
import { TurnOrchestrator, type GenerateFn } from "../src/orchestrator.js";
import { conversationFromEvents, historyFromEvents } from "../src/replay.js";
import { REMINDER_REFRESH_GENERATIONS } from "../src/tailReminder.js";
import { latestPlanFromEvents } from "../src/plan.js";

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

function call(id: string, name: string, args: unknown): NonNullable<ChatMessage["tool_calls"]>[number] {
  return { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

/** First turn: a plan, a text-and-call generation, tool-only generations, an answer. */
function firstTurn(): ChatMessage[] {
  return [
    {
      role: "assistant",
      content: "",
      reasoning_content: "plan the work",
      tool_calls: [call("p1", "update_plan", { items: [{ id: "a", title: "look", status: "in_progress" }] })],
    },
    {
      role: "assistant",
      content: "looking",
      reasoning_content: "read the first file",
      tool_calls: [call("e1", "echo", {})],
    },
    ...Array.from({ length: 6 }, (_, index): ChatMessage => ({
      role: "assistant",
      content: "",
      reasoning_content: `step ${index}`,
      tool_calls: [call(`e${index + 2}`, "echo", { step: index })],
    })),
    { role: "assistant", content: "first answer", reasoning_content: "wrap up" },
  ];
}

/** Second turn: long enough to cross the reminder refresh after the rebuild. */
function secondTurn(): ChatMessage[] {
  return [
    ...Array.from({ length: REMINDER_REFRESH_GENERATIONS }, (_, index): ChatMessage => ({
      role: "assistant",
      content: "",
      reasoning_content: `again ${index}`,
      tool_calls: [call(`s${index}`, "echo", { again: index })],
    })),
    { role: "assistant", content: "second answer", reasoning_content: "done" },
  ];
}

function scripted(script: ChatMessage[]): { generate: GenerateFn; calls: ChatMessage[][] } {
  const calls: ChatMessage[][] = [];
  const generate: GenerateFn = async (messages) => {
    calls.push(structuredClone(messages));
    const message = script.shift();
    if (!message) throw new Error("script exhausted");
    return {
      message,
      finishReason: message.tool_calls ? "tool_calls" : "stop",
      metrics: { promptTokens: 100, completionTokens: 10 },
    };
  };
  return { generate, calls };
}

const SYSTEM = "be honest";
const REMINDER = "host policy";

function session(
  generate: GenerateFn,
  transcript: Transcript,
  resume?: { conversation: ReturnType<typeof conversationFromEvents>; events: readonly TranscriptEvent[] },
) {
  const plan = resume ? latestPlanFromEvents(resume.events) : undefined;
  return new TurnOrchestrator({
    generate,
    tools: [echoTool],
    transcript,
    systemMessage: SYSTEM,
    tailReminder: REMINDER,
    // As every host does: the history, the reminders and the plan.
    ...(resume
      ? { initialHistory: resume.conversation.history, initialReminders: resume.conversation.reminders }
      : {}),
    ...(plan ? { initialPlan: plan } : {}),
  });
}

/** Run turn one, then turn two in a session rebuilt with `rebuild` from turn one's transcript. */
async function rebuiltRun(rebuild: (events: readonly TranscriptEvent[]) => ReturnType<typeof conversationFromEvents>) {
  const first = scripted(firstTurn());
  const firstTranscript = new Transcript();
  await session(first.generate, firstTranscript).runTurn("start");
  const events = [...firstTranscript.all()];
  const second = scripted(secondTurn());
  const secondTranscript = new Transcript(undefined, events.at(-1)!.seq + 1);
  await session(second.generate, secondTranscript, { conversation: rebuild(events), events }).runTurn("continue");
  return { before: first.calls, after: second.calls, events, secondTranscript };
}

describe("a chat rebuilt on the same endpoint", () => {
  it("sends, after the rebuild, a request whose prefix is the last one before it", async () => {
    const { before, after } = await rebuiltRun((events) => conversationFromEvents(events));
    const last = before.at(-1)!;
    // The live history kept the reasoning and the reminders: the test is
    // about something real.
    expect(last.some((message) => message.reasoning_content !== undefined)).toBe(true);
    expect(last.some((message) => typeof message.content === "string" && message.content.includes("<host-policy-reminder>"))).toBe(true);
    // The request after the rebuild: the last request, its answer, the new turn.
    expect(after[0]!.slice(0, last.length)).toEqual(last);
    expect(after[0]![last.length]).toEqual({ role: "assistant", content: "first answer", reasoning_content: "wrap up" });
  });

  it("goes on exactly as the same session would have, reminder refresh included", async () => {
    const live = scripted([...firstTurn(), ...secondTurn()]);
    const liveSession = session(live.generate, new Transcript());
    await liveSession.runTurn("start");
    const firstTurnRequests = live.calls.length;
    await liveSession.runTurn("continue");

    const { after } = await rebuiltRun((events) => conversationFromEvents(events));
    const liveSecondTurn = live.calls.slice(firstTurnRequests);
    expect(after).toHaveLength(liveSecondTurn.length);
    // Every request of the second turn, not just the first: the refresh of
    // the reminder lands on the same generation as in the live session.
    for (let index = 0; index < after.length; index += 1) {
      expect(after[index]).toEqual(liveSecondTurn[index]);
    }
    const envelopes = (messages: ChatMessage[]) =>
      messages.filter((message) => typeof message.content === "string" && message.content.includes("<host-policy-reminder>")).length;
    expect(envelopes(after.at(-1)!)).toBeGreaterThan(envelopes(after[0]!));
  });

  it("records what the rebuild needs, and nothing reaches the provider from it", async () => {
    const { events } = await rebuiltRun((events) => conversationFromEvents(events));
    const reasoning = events.filter((event) => event.type === "reasoning_replay");
    expect(reasoning.map((event) => event.type === "reasoning_replay" && event.text)).toEqual(
      firstTurn().map((message) => message.reasoning_content),
    );
    const placed = events.filter((event) => event.type === "reminder_placed");
    // One for the reminder alone, one when the plan joined it.
    expect(placed.map((event) => event.type === "reminder_placed" && [event.generation, event.index])).toEqual([
      [1, 2],
      [2, 4],
    ]);
    const resumed = conversationFromEvents(events);
    expect(resumed.reasoningMessages).toBe(firstTurn().length);
    // Counted back from the next session's first generation (8 + 1 seen).
    expect(resumed.reminders.map((entry) => entry.generation)).toEqual([1 - 9, 2 - 9]);
  });

  it("without the reasoning and the reminders (the old replay), the prefix is lost", async () => {
    const { before, after } = await rebuiltRun((events) => ({
      history: historyFromEvents(events),
      reminders: [],
      reasoningMessages: 0,
      reasoningBytes: 0,
      reasoningWithheld: 0,
    }));
    const last = before.at(-1)!;
    expect(after[0]!.slice(0, last.length)).not.toEqual(last);
  });
});

describe("historyFromEvents, for a profile switch and an undo", () => {
  it("rebuilds as before: the new events change nothing", async () => {
    const { events } = await rebuiltRun((events) => conversationFromEvents(events));
    const withoutNew = events.filter(
      (event) => event.type !== "reasoning_replay" && event.type !== "reminder_placed",
    );
    const replayed = historyFromEvents(events);
    expect(replayed).toEqual(historyFromEvents(withoutNew));
    expect(replayed.some((message) => message.reasoning_content !== undefined)).toBe(false);
  });

  it("an old transcript, without the new events, rebuilds exactly as historyFromEvents", async () => {
    const { events } = await rebuiltRun((events) => conversationFromEvents(events));
    const old = events.filter((event) => event.type !== "reasoning_replay" && event.type !== "reminder_placed");
    const resumed = conversationFromEvents(old);
    expect(resumed.history).toEqual(historyFromEvents(old));
    expect(resumed.reminders).toEqual([]);
    expect(resumed.reasoningMessages).toBe(0);
  });
});

describe("the normal case, same chat and same process", () => {
  it("sends the same requests whatever the transcript records", async () => {
    // The provider view is built from the in-memory history alone: two live
    // sessions on the same script send identical requests, and those requests
    // carry the reasoning as the model wrote it.
    const one = scripted(firstTurn());
    await session(one.generate, new Transcript()).runTurn("start");
    const two = scripted(firstTurn());
    await session(two.generate, new Transcript()).runTurn("start");
    expect(one.calls).toEqual(two.calls);
    const lastRequest = one.calls.at(-1)!;
    expect(lastRequest.filter((message) => message.role === "assistant").map((message) => message.reasoning_content)).toEqual(
      firstTurn().slice(0, -1).map((message) => message.reasoning_content),
    );
  });
});
