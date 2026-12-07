/**
 * The exact rebuild must give back the history the live session held, not
 * only what it sent, or the reminder positions recorded after that point stand
 * somewhere else:
 *
 * - a turn that closes on a generation with neither text nor a call keeps that
 *   message in the live history (continueWith drops it, stopTurn does not);
 * - after a rebuild without reasoning (undo, another profile) the live session
 *   has no reasoning and no reminders from before it;
 * - a reasoning with a secret in it by the strong rules, or with the record
 *   switched off, is not written, and the rebuild says so; a credential
 *   assignment in code the model writes (`token: x`) is written;
 * - the messages a compaction kept verbatim keep their reasoning only in an
 *   exact rebuild toward the endpoint that wrote it.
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
import { TurnOrchestrator, type GenerateFn, type OrchestratorOptions } from "../src/orchestrator.js";
import { conversationFromEvents, historyFromEvents } from "../src/replay.js";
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

const plan = (id: string, status: string): ChatMessage => ({
  role: "assistant",
  content: "",
  reasoning_content: `plan ${id} ${status}`,
  tool_calls: [call(`plan-${id}-${status}`, "update_plan", { items: [{ id, title: `work ${id}`, status }] })],
});
const echo = (id: string): ChatMessage => ({
  role: "assistant",
  content: "",
  reasoning_content: `echo ${id}`,
  tool_calls: [call(`echo-${id}`, "echo", { id })],
});
const empty = (reasoning: string): ChatMessage => ({ role: "assistant", content: "", reasoning_content: reasoning });
const answer = (text: string): ChatMessage => ({ role: "assistant", content: text, reasoning_content: `about ${text}` });

/**
 * Turn 1 closes on an empty generation: the first empty one is nudged (and
 * dropped from the history), the second one spends the allowance and stays.
 * Turns 2 and 3 move the plan, so new reminders are placed after it.
 */
function turns(secret = ""): ChatMessage[][] {
  return [
    [echo("a"), empty("lost the thread"), empty(`gave up${secret}`)],
    [plan("b", "in_progress"), echo("b"), answer("b done")],
    [plan("b", "completed"), echo("c"), answer("c done")],
    [plan("d", "in_progress"), echo("d"), echo("e"), answer("d done")],
  ];
}

function scripted(script: ChatMessage[]): { generate: GenerateFn; calls: ChatMessage[][] } {
  const calls: ChatMessage[][] = [];
  const generate: GenerateFn = async (messages) => {
    calls.push(structuredClone(messages));
    const message = script.shift();
    if (!message) throw new Error("script exhausted");
    return {
      message: structuredClone(message),
      finishReason: message.tool_calls ? "tool_calls" : "stop",
      metrics: { promptTokens: 100, completionTokens: 10 },
    };
  };
  return { generate, calls };
}

function session(
  generate: GenerateFn,
  transcript: Transcript,
  extra: Partial<OrchestratorOptions> = {},
): TurnOrchestrator {
  return new TurnOrchestrator({
    generate,
    tools: [echoTool],
    transcript,
    systemMessage: "be honest",
    tailReminder: "host policy",
    ...extra,
  });
}

const isEnvelope = (message: ChatMessage | undefined): boolean =>
  typeof message?.content === "string" && message.content.includes("<host-policy-reminder>");

/** No envelope between an assistant message with calls and the answers to them. */
function envelopeInsideCall(messages: readonly ChatMessage[]): boolean {
  let open = 0;
  for (const message of messages) {
    if (message.role === "assistant") open = message.tool_calls?.length ?? 0;
    else if (message.role === "tool") open = Math.max(0, open - 1);
    else if (isEnvelope(message) && open > 0) return true;
  }
  return false;
}

/** Live: one session, all turns. Rebuilt: a new session after `rebuildAfter` turns. */
async function liveAndRebuilt(
  script: ChatMessage[][],
  rebuildAfter: number,
  options: {
    extra?: Partial<OrchestratorOptions>;
    edit?: (events: TranscriptEvent[]) => TranscriptEvent[];
  } = {},
) {
  const live = scripted(script.flat());
  const liveSession = session(live.generate, new Transcript(), options.extra);
  const counts: number[] = [];
  for (let index = 0; index < script.length; index += 1) {
    await liveSession.runTurn(`turn ${index}`);
    counts.push(live.calls.length);
  }

  const before = scripted(script.slice(0, rebuildAfter).flat());
  const firstTranscript = new Transcript();
  const firstSession = session(before.generate, firstTranscript, options.extra);
  for (let index = 0; index < rebuildAfter; index += 1) await firstSession.runTurn(`turn ${index}`);
  const recorded = [...firstTranscript.all()];
  const events = options.edit ? options.edit(recorded) : recorded;
  const conversation = conversationFromEvents(events);
  const after = scripted(script.slice(rebuildAfter).flat());
  const plan = latestPlanFromEvents(events);
  const rebuiltSession = session(after.generate, new Transcript(undefined, recorded.at(-1)!.seq + 1), {
    ...options.extra,
    initialHistory: conversation.history,
    initialReminders: conversation.reminders,
    ...(plan ? { initialPlan: plan } : {}),
  });
  for (let index = rebuildAfter; index < script.length; index += 1) await rebuiltSession.runTurn(`turn ${index}`);
  return {
    liveAfter: live.calls.slice(counts[rebuildAfter - 1]),
    rebuiltAfter: after.calls,
    events: recorded,
    conversation,
  };
}

describe("a turn closed on a generation with neither text nor a call", () => {
  it("comes back in the rebuilt history, and every later reminder stays where it was", async () => {
    const { liveAfter, rebuiltAfter, events } = await liveAndRebuilt(turns(), 3);
    // The case is real: the turn closed on the empty generation, and the
    // marker for it is in the transcript.
    expect(events.filter((event) => event.type === "turn_continuation")).toHaveLength(1);
    // Both empty generations are marked; replay drops the nudged one at its
    // continuation, as the live loop did, and keeps the one the turn closed on.
    const bare = events.filter((event) => event.type === "reasoning_replay" && event.bare);
    expect(bare.map((event) => event.type === "reasoning_replay" && event.text)).toEqual([
      "lost the thread",
      "gave up",
    ]);

    expect(rebuiltAfter).toHaveLength(liveAfter.length);
    for (let index = 0; index < rebuiltAfter.length; index += 1) {
      expect(rebuiltAfter[index]).toEqual(liveAfter[index]);
      expect(envelopeInsideCall(rebuiltAfter[index]!)).toBe(false);
    }
    const kept = liveAfter[0]!.filter(
      (message) => message.role === "assistant" && message.content === "" && !message.tool_calls?.length,
    );
    expect(kept).toEqual([{ role: "assistant", content: "", reasoning_content: "gave up" }]);
  });

  it("without the marker the rebuilt history is one message short and an envelope lands inside a call", async () => {
    const { liveAfter, rebuiltAfter } = await liveAndRebuilt(turns(), 3, {
      // The replay as reviewed: no marker for a bare message.
      edit: (events) => events.filter((event) => !(event.type === "reasoning_replay" && event.bare)),
    });
    expect(rebuiltAfter[0]!.length).toBe(liveAfter[0]!.length - 1);
    expect(rebuiltAfter.some((request) => envelopeInsideCall(request))).toBe(true);
  });
});

describe("a reasoning that is not written", () => {
  it("a credential assignment in code (`token: x`) is not a strong secret: written, prefix whole", async () => {
    const { liveAfter, rebuiltAfter, events, conversation } = await liveAndRebuilt(
      turns(" const config = { token: 'fake-code-value', password = placeholder1 };"),
      3,
    );
    expect(events.some((event) => event.type === "reasoning_withheld")).toBe(false);
    expect(
      events.some((event) => event.type === "reasoning_replay" && event.text.includes("token: 'fake-code-value'")),
    ).toBe(true);
    expect(conversation.reasoningWithheld).toBe(0);
    expect(rebuiltAfter).toEqual(liveAfter);
  });

  it("with a secret in it: no event carries it, the message comes back without it, positions hold", async () => {
    const secret = " Authorization: Bearer hunter2correcthorse";
    const { liveAfter, rebuiltAfter, events, conversation } = await liveAndRebuilt(turns(secret), 3);
    expect(JSON.stringify(events)).not.toContain("hunter2");
    expect(events.filter((event) => event.type === "reasoning_withheld")).toEqual([
      expect.objectContaining({ reason: "secret", bare: true }),
    ]);
    expect(conversation.reasoningWithheld).toBe(1);
    // The one difference is that message's reasoning: the prefix ends there, once.
    const strip = (messages: ChatMessage[]) =>
      messages.map((message) =>
        message.role === "assistant" && message.reasoning_content?.includes("hunter2")
          ? { role: message.role, content: message.content }
          : message,
      );
    expect(rebuiltAfter[0]).not.toEqual(liveAfter[0]);
    for (let index = 0; index < rebuiltAfter.length; index += 1) {
      expect(rebuiltAfter[index]).toEqual(strip(liveAfter[index]!));
    }
  });

  it("with the record switched off: no reasoning on disk, reminders still in place", async () => {
    const { liveAfter, rebuiltAfter, events, conversation } = await liveAndRebuilt(turns(), 3, {
      extra: { reasoningReplay: false },
    });
    expect(events.some((event) => event.type === "reasoning_replay" && event.text !== "")).toBe(false);
    expect(events.some((event) => event.type === "reasoning_withheld" && event.reason === "disabled")).toBe(true);
    expect(conversation.reasoningMessages).toBe(0);
    const strip = (messages: ChatMessage[]) =>
      messages.map((message) => {
        if (message.role !== "assistant") return message;
        const { reasoning_content: _dropped, ...rest } = message;
        return rest;
      });
    for (let index = 0; index < rebuiltAfter.length; index += 1) {
      // Reasoning of the turns after the rebuild is live, so compare only the
      // messages the rebuild produced.
      const rebuiltPart = rebuiltAfter[index]!.slice(0, conversation.history.length + 1);
      expect(strip(rebuiltPart)).toEqual(strip(liveAfter[index]!.slice(0, conversation.history.length + 1)));
      expect(envelopeInsideCall(rebuiltAfter[index]!)).toBe(false);
    }
  });
});

describe("an exact rebuild after a rebuild without reasoning", () => {
  /**
   * Turn 1 live; then a rebuild without reasoning (undo, another profile) and
   * turn 2 in that session; then an exact rebuild and turn 3. Turn 3 must send
   * what the session of turn 2 would have sent.
   */
  async function afterPlainRebuild(marker: (seq: number) => TranscriptEvent[], firstProfile?: string) {
    const script = [
      [plan("a", "in_progress"), echo("a"), answer("a done")],
      [echo("b"), plan("a", "completed"), answer("b done")],
      [echo("c"), answer("c done")],
    ];
    const one = scripted(script[0]!);
    const t1 = new Transcript();
    if (firstProfile) t1.append({ type: "chat_profile", profile: firstProfile, location: "local" });
    await session(one.generate, t1).runTurn("turn 0");
    const firstEvents = [...t1.all()];
    // The host writes its trace, then builds the plain session.
    const markers = marker(firstEvents.at(-1)!.seq + 1);
    const t2 = new Transcript(undefined, firstEvents.at(-1)!.seq + 1 + markers.length);
    const plainEvents = [...firstEvents, ...markers];
    const plainPlan = latestPlanFromEvents(plainEvents);
    const two = scripted([...script[1]!, ...script[2]!]);
    const plainSession = session(two.generate, t2, {
      initialHistory: historyFromEvents(plainEvents),
      ...(plainPlan ? { initialPlan: plainPlan } : {}),
    });
    await plainSession.runTurn("turn 1");
    const turnTwoRequests = two.calls.length;
    await plainSession.runTurn("turn 2");
    const liveTurnThree = two.calls.slice(turnTwoRequests);

    const events = [...plainEvents, ...t2.all()];
    // Turn 2's events only: turn 3 above ran in the live session.
    const turnTwoEnd = events.findIndex(
      (event, index) => index > plainEvents.length && event.type === "turn_stopped",
    );
    const stored = events.slice(0, turnTwoEnd + 1);
    const conversation = conversationFromEvents(stored);
    const three = scripted([...script[2]!]);
    const storedPlan = latestPlanFromEvents(stored);
    await session(three.generate, new Transcript(undefined, 10_000), {
      initialHistory: conversation.history,
      initialReminders: conversation.reminders,
      ...(storedPlan ? { initialPlan: storedPlan } : {}),
    }).runTurn("turn 2");
    return { liveTurnThree, rebuiltTurnThree: three.calls, conversation, stored };
  }

  const at = (seq: number) => ({ seq, timestamp: "2026-12-07T10:00:00.000Z" });

  it("after an undo-like rebuild, gives back what that session had, not what the first one had", async () => {
    const { liveTurnThree, rebuiltTurnThree, conversation } = await afterPlainRebuild((seq) => [
      {
        ...at(seq),
        type: "history_rebuilt",
        surface: "web",
        cause: "undo",
        exact: false,
        messageCount: 0,
        reasoningMessages: 0,
        reasoningBytes: 0,
        reasoningWithheld: 0,
        reminders: 0,
      },
    ]);
    expect(rebuiltTurnThree).toEqual(liveTurnThree);
    // Turn 1's reasoning is gone, turn 2's is there.
    const reasoning = conversation.history.map((message) => message.reasoning_content).filter(Boolean);
    expect(reasoning).toEqual(["echo b", "plan a completed", "about b done"]);
  });

  it("after a change of profile, the same", async () => {
    const profile = (seq: number, name: string) => ({
      ...at(seq),
      type: "chat_profile" as const,
      profile: name,
      location: "local" as const,
    });
    const { liveTurnThree, rebuiltTurnThree } = await afterPlainRebuild(
      (seq) => [profile(seq, "remote-one")],
      "local-one",
    );
    expect(rebuiltTurnThree).toEqual(liveTurnThree);
    // The same profile written again changes nothing: turn 1 stays exact.
    const same = await afterPlainRebuild((seq) => [profile(seq, "local-one")], "local-one");
    expect(same.conversation.history.some((message) => message.reasoning_content === "plan a in_progress")).toBe(true);
  });

  it("without reading the trace, the exact rebuild would bring turn 1's reasoning back", async () => {
    const { stored } = await afterPlainRebuild((seq) => [
      {
        ...at(seq),
        type: "history_rebuilt",
        surface: "web",
        cause: "undo",
        exact: false,
        messageCount: 0,
        reasoningMessages: 0,
        reasoningBytes: 0,
        reasoningWithheld: 0,
        reminders: 0,
      },
    ]);
    const blind = conversationFromEvents(stored.filter((event) => event.type !== "history_rebuilt"));
    expect(blind.history.some((message) => message.reasoning_content === "plan a in_progress")).toBe(true);
  });
});

describe("right after a rebuild without reasoning", () => {
  it("the exact fold is the plain one: the messages a compaction kept verbatim lose their reasoning too", () => {
    let seq = 0;
    const at = <T extends object>(event: T) => ({ ...event, seq: seq++, timestamp: "2026-12-07T10:00:00.000Z" });
    const events = [
      at({ type: "user_message", text: "start" }),
      at({ type: "reasoning_replay", generation: 1, text: "first thought" }),
      at({ type: "assistant_text", text: "first" }),
      at({ type: "turn_stopped", reason: "completed", detail: "done" }),
      at({
        type: "context_handoff",
        reason: "threshold",
        message: "summary",
        keptMessages: [{ role: "assistant", content: "kept", reasoning_content: "kept thought" }],
      }),
      at({ type: "user_message", text: "again" }),
      at({ type: "reasoning_replay", generation: 2, text: "", bare: true }),
      at({ type: "turn_stopped", reason: "completed", detail: "empty answer" }),
      at({ type: "reasoning_replay", generation: 3, text: "second thought" }),
      at({ type: "assistant_text", text: "second" }),
      at({ type: "turn_stopped", reason: "completed", detail: "done" }),
      at({
        type: "history_rebuilt",
        surface: "cli",
        cause: "undo",
        exact: false,
        messageCount: 5,
        reasoningMessages: 1,
        reasoningBytes: 12,
        reasoningWithheld: 0,
        reminders: 0,
      }),
    ] as unknown as TranscriptEvent[];
    // Even where the kept reasoning may stay, the session rebuilt with
    // historyFromEvents did not have it: neither does the exact fold.
    const exact = conversationFromEvents(events, undefined, { keptReasoning: true });
    expect(exact.history).toEqual(historyFromEvents(events));
    expect(exact.history.find((message) => message.content === "kept")).toEqual({ role: "assistant", content: "kept" });
    expect(JSON.stringify(exact.history)).not.toContain("kept thought");
    expect(exact.reminders).toEqual([]);
  });
});
