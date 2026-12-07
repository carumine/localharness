/**
 * Rebuild provider-facing chat history from persisted transcript events.
 *
 * The transcript is the single source of truth, so resuming a chat derives
 * the model context from the same events the UI renders — a sidecar cache of
 * ChatMessages could silently disagree with the audit log; replay cannot.
 */

import type { ChatMessage, TranscriptEvent } from "@localharness/protocol";
import { outcomeForModel, userMessageContent } from "./turn/messages.js";
import type { ObservationProjectionPolicy } from "./turn/observationProjection.js";
import { projectObservations } from "./turn/observationProjection.js";
import { capToolMessage } from "./turn/resultCap.js";
import type { PlacedReminder } from "./tailReminder.js";
import { utf8Bytes } from "./bytes.js";

/**
 * Fold an ordered event stream back into the ChatMessage list the
 * orchestrator would have accumulated while producing those events.
 *
 * The orchestrator emits, per generation: `assistant_text` (only when the
 * message had content), `generation_metrics`, then an interleaved
 * proposed/finished pair per tool call. Tool results are therefore buffered
 * until the assistant message that requested them is complete, and a metrics
 * event arriving while the open assistant message already carries tool calls
 * marks the start of a new, text-less generation. The reasoning and the
 * reminder envelopes are left out: profile switches and undo rebuild without
 * them (see conversationFromEvents for a chat that keeps its endpoint). That
 * includes the reasoning of the messages a compaction kept verbatim
 * (`keptMessages`), so a history rebuilt this way carries no reasoning at all.
 */
export function historyFromEvents(
  events: readonly TranscriptEvent[],
  /**
   * The observation projection the session ran with. Replay must apply the
   * SAME policy the live loop applied, because the tool messages it rebuilds
   * are the ones the provider already has cached: resuming with a different
   * policy produces a different prefix and pays a full re-prefill once. Absent
   * (the default) rebuilds every observation verbatim.
   */
  observationProjection?: ObservationProjectionPolicy,
): ChatMessage[] {
  return foldEvents(events, observationProjection, false, false).history;
}

/** How conversationFromEvents treats what the chat's own endpoint wrote. */
export interface ConversationRebuildOptions {
  /**
   * Keep the reasoning of the messages a compaction kept verbatim
   * (`keptMessages`). Only for a history that goes back to the local endpoint
   * that produced it, where the cached prefix holds them; absent or false,
   * they come back without it, like every message of historyFromEvents.
   */
  keptReasoning?: boolean;
}

/** A chat rebuilt to continue on the same endpoint: see conversationFromEvents. */
export interface ResumedConversation {
  /** For `initialHistory`: the history with its reasoning, as it was sent. */
  history: ChatMessage[];
  /** For `initialReminders`: the envelopes the provider history carried. */
  reminders: PlacedReminder[];
  /** Assistant messages of `history` that carry reasoning. */
  reasoningMessages: number;
  /** UTF-8 bytes of that reasoning. */
  reasoningBytes: number;
  /**
   * Assistant messages of `history` rebuilt without the reasoning they were
   * sent with (`reasoning_withheld`: a secret in it, or the record off).
   */
  reasoningWithheld: number;
}

/**
 * The same fold as historyFromEvents, plus what the live provider history had
 * and canonical events alone do not say: each assistant message's reasoning
 * (`reasoning_replay`) and the reminder envelopes with their positions
 * (`reminder_placed`). A chat that continues on the same endpoint then sends
 * a request whose prefix is the last one it sent, and llama-server reuses its
 * cache instead of reading the whole conversation again.
 *
 * A transcript written before these events existed rebuilds exactly as
 * historyFromEvents does: no reasoning, no reminders. Reminder generations are
 * counted back from the next session's first generation, so the refresh
 * cadence goes on where it was.
 *
 * The rebuild follows what the live session held, not only what was sent:
 * a message with neither text nor calls on which a turn closed comes back
 * (`bare`), and after a rebuild without reasoning (`history_rebuilt` with
 * `exact: false`, or another profile in `chat_profile`) the reasoning and the
 * reminders gathered before it are dropped, as that session dropped them.
 */
export function conversationFromEvents(
  events: readonly TranscriptEvent[],
  observationProjection?: ObservationProjectionPolicy,
  options: ConversationRebuildOptions = {},
): ResumedConversation {
  const { history, reminders, withheld } = foldEvents(
    events,
    observationProjection,
    true,
    options.keptReasoning === true,
  );
  let reasoningMessages = 0;
  let reasoningBytes = 0;
  for (const message of history) {
    if (typeof message.reasoning_content !== "string" || message.reasoning_content === "") continue;
    reasoningMessages += 1;
    reasoningBytes += utf8Bytes(message.reasoning_content);
  }
  return { history, reminders, reasoningMessages, reasoningBytes, reasoningWithheld: withheld };
}

function foldEvents(
  events: readonly TranscriptEvent[],
  observationProjection: ObservationProjectionPolicy | undefined,
  exact: boolean,
  keptReasoning: boolean,
): { history: ChatMessage[]; reminders: PlacedReminder[]; withheld: number } {
  const history: ChatMessage[] = [];
  // Exact mode only. The reasoning of the generation being folded, until the
  // assistant message it belongs to opens; a generation starts with its
  // context_accounting, so one never leaks into the next.
  let pendingReasoning: string | undefined;
  // Exact mode only: each placement with the generations counted before it.
  const placed: Array<{ index: number; text: string; generationsBefore: number }> = [];
  let generationsSeen = 0;
  // Exact mode only: the next message opens without the reasoning it was sent
  // with (`reasoning_withheld`), and the messages rebuilt that way.
  let pendingWithheld = false;
  const withheldMessages = new Set<ChatMessage>();
  // Exact mode only: messages with neither text nor calls, which the live loop
  // keeps when a turn closes on them and drops when it continues.
  const bareMessages = new Set<ChatMessage>();
  // Exact mode only: messages whose reasoning came from `reasoning_replay`,
  // and the ones a compaction kept verbatim (`keptMessages`) when their
  // reasoning may stay (`keptReasoning`). Everywhere else a kept message comes
  // back without its reasoning, as historyFromEvents has it.
  const replayedReasoning = new Set<ChatMessage>();
  // Exact mode only: the profile of the last `chat_profile`.
  let chatProfile: string | undefined;
  const openAssistant = (content: string): ChatMessage => {
    const message: ChatMessage = { role: "assistant", content };
    if (pendingReasoning !== undefined && pendingReasoning !== "") {
      message.reasoning_content = pendingReasoning;
      replayedReasoning.add(message);
    }
    if (pendingWithheld) withheldMessages.add(message);
    pendingReasoning = undefined;
    pendingWithheld = false;
    return message;
  };
  let assistant: ChatMessage | undefined;
  let toolResults: ChatMessage[] = [];
  let generation = 0;
  let assistantGeneration: number | undefined;
  // Provider ids are unique only inside one generation. llama.cpp synthesizes
  // call_0, call_1, ... again whenever a later response omits ids, so replay
  // deduplicates by generation + id rather than silently dropping later work.
  const proposedIds = new Set<string>();
  // Which tool a call belongs to, keyed like proposedIds. The finished event
  // carries only the outcome, and the observation projection is per tool, so
  // the pairing the live loop had must be reconstructed here rather than
  // guessed from the outcome's shape.
  const proposedTools = new Map<string, string>();
  const answeredIds = new Set<string>();
  const replayIds = new Map<string, string>();
  const usedReplayIds = new Set<string>();
  const emittedAnswerIds = new Set<string>();
  // The tool message each call was last answered with. A `tool_result_capped`
  // event names the call by its provider id, and may arrive after the answer
  // was flushed: the live loop cuts a result again when the provider refuses
  // the request that carried it.
  const answers = new Map<string, ChatMessage>();
  const scopedId = (callId: string): string =>
    `${assistantGeneration ?? generation}\0${callId}`;
  const replayId = (key: string, providerId: string): string => {
    const existing = replayIds.get(key);
    if (existing) return existing;
    let candidate = providerId;
    if (usedReplayIds.has(candidate)) {
      const prefix = `generation-${assistantGeneration ?? generation}/${providerId}`;
      candidate = prefix;
      let suffix = 2;
      while (usedReplayIds.has(candidate)) {
        candidate = `${prefix}/${suffix}`;
        suffix += 1;
      }
    }
    replayIds.set(key, candidate);
    usedReplayIds.add(candidate);
    return candidate;
  };

  const flush = (): void => {
    if (assistant) {
      history.push(assistant);
      // A transcript can end — or lose a line — between a call being proposed
      // and its outcome being written: kill the host during a tool call and
      // that is exactly what is on disk. The live loop never leaves a call
      // unanswered, and a resumed chat must not either: an assistant message
      // whose tool_calls have no replies is rejected by strict chat
      // templates, so reopening the chat would fail instead of continuing.
      // The synthetic answer says what is true — no outcome was recorded —
      // rather than inventing one.
      for (const call of assistant.tool_calls ?? []) {
        if (emittedAnswerIds.has(call.id)) continue;
        emittedAnswerIds.add(call.id);
        toolResults.push({
          role: "tool",
          tool_call_id: call.id,
          content: outcomeForModel({
            status: "cancelled",
            observations: [],
            changedPaths: [],
            error: {
              code: "TRANSCRIPT_INCOMPLETE",
              message:
                "no outcome was recorded for this call: the transcript ends before it finished",
            },
          }),
        });
      }
    }
    history.push(...toolResults);
    assistant = undefined;
    assistantGeneration = undefined;
    toolResults = [];
  };

  /** Back to what historyFromEvents rebuilds, from this point on. */
  const forgetExact = (): void => {
    if (assistant && bareMessages.has(assistant)) assistant = undefined;
    flush();
    const plain = history.filter((message) => !bareMessages.has(message));
    history.length = 0;
    history.push(...plain);
    for (const message of history) {
      if (replayedReasoning.has(message)) delete message.reasoning_content;
    }
    bareMessages.clear();
    replayedReasoning.clear();
    withheldMessages.clear();
    placed.length = 0;
    pendingReasoning = undefined;
    pendingWithheld = false;
  };

  for (const event of events) {
    switch (event.type) {
      case "user_message":
        flush();
        history.push({
          role: "user",
          content: userMessageContent(event.text, event.images),
        });
        break;
      case "host_message":
      case "advisor_response":
        // Advisor compatibility is deliberately passive. These legacy events
        // remain in the transcript for rendering and audit, but must never
        // become input to a new model generation after resume.
        break;
      case "workspace_undo":
        if (event.status === "restored") {
          flush();
          history.push({
            role: "user",
            content:
              "[LocalHarness host: workspace undo]\n" +
              `${event.detail}. The workspace now contains the state before that verified mutation. ` +
              "Inspect the current files before making further changes.",
          });
        }
        break;
      case "assistant_text":
        flush();
        assistant = openAssistant(event.text);
        break;
      case "reasoning_replay":
      case "reasoning_withheld":
        if (!exact) break;
        // The previous generation is complete: its results all came before
        // this generation started, so the history up to here is final.
        flush();
        pendingReasoning = event.type === "reasoning_replay" ? event.text : undefined;
        pendingWithheld = event.type === "reasoning_withheld";
        if (event.bare) {
          // No text and no call will open this message: it stands as it is.
          assistant = openAssistant("");
          bareMessages.add(assistant);
        }
        break;
      case "reminder_placed":
        if (exact) {
          placed.push({ index: event.index, text: event.text, generationsBefore: generationsSeen });
        }
        break;
      case "context_accounting":
        generationsSeen += 1;
        pendingReasoning = undefined;
        pendingWithheld = false;
        break;
      case "context_epoch":
        // The live projection stopped sending the reasoning of every message
        // before the cutoff; the rebuilt history has exactly those messages.
        if (!exact) break;
        for (const message of history) delete message.reasoning_content;
        if (assistant) delete assistant.reasoning_content;
        withheldMessages.clear();
        break;
      case "history_rebuilt":
        // A rebuild without reasoning (undo, another profile) left the live
        // session with the plain history and no reminders: so does replay,
        // or a later exact rebuild would bring back what that session no
        // longer had and every later reminder would stand elsewhere.
        if (exact && !event.exact) forgetExact();
        break;
      case "chat_profile":
        if (exact && chatProfile !== undefined && event.profile !== chatProfile) forgetExact();
        chatProfile = event.profile;
        break;
      case "turn_continuation":
        // The live loop drops an assistant message with neither text nor a
        // call before it adds the nudge (continueWith in turnExecution.ts).
        if (assistant && bareMessages.has(assistant)) assistant = undefined;
        flush();
        history.push({ role: "user", content: event.message });
        break;
      case "context_handoff":
        // The live loop replaced the provider history here; so does replay,
        // or a resumed chat would come back with the window it handed off.
        flush();
        history.length = 0;
        // The live exchange forgets its reminders with the history it replaces.
        placed.length = 0;
        pendingReasoning = undefined;
        history.push({ role: "user", content: event.message });
        // A compaction kept the newest messages verbatim after it, with the
        // reasoning they were sent with: that stays only for the endpoint
        // that wrote it (exact mode with keptReasoning), and goes with the
        // rest of the exact state if a later rebuild drops it.
        for (const message of structuredClone(event.keptMessages ?? [])) {
          if (typeof message.reasoning_content === "string") {
            if (exact && keptReasoning) replayedReasoning.add(message);
            else delete message.reasoning_content;
          }
          history.push(message);
        }
        break;
      case "change_diagnostics":
        if (event.message) {
          flush();
          history.push({ role: "user", content: event.message });
        }
        break;
      case "generation_metrics":
        // Metrics for a text-bearing generation follow its assistant_text
        // before any tool call; metrics arriving after tool calls can only
        // belong to the NEXT generation, whose message had no content.
        if (assistant?.tool_calls?.length) flush();
        generation = event.generation ?? generation + 1;
        break;
      case "tool_call_proposed": {
        assistant ??= openAssistant("");
        assistantGeneration ??= generation;
        assistant.tool_calls ??= [];
        // A retried write can leave the same event twice. Two tool_calls with
        // one id is as unsendable as a call with no answer, so the id — not
        // the line count — decides.
        const key = scopedId(event.request.callId);
        if (proposedIds.has(key)) break;
        proposedIds.add(key);
        proposedTools.set(key, event.request.name);
        assistant.tool_calls.push({
          id: replayId(key, event.request.callId),
          type: "function",
          function: {
            name: event.request.name,
            arguments: JSON.stringify(event.request.arguments),
          },
        });
        break;
      }
      case "tool_call_finished":
        // Same reason as above, from the other side: one answer per call.
        {
          const key = scopedId(event.callId);
          if (answeredIds.has(key)) break;
          answeredIds.add(key);
          const id = replayId(key, event.callId);
          if (emittedAnswerIds.has(id)) break;
          emittedAnswerIds.add(id);
          const answer: ChatMessage = {
            role: "tool",
            tool_call_id: id,
            content: outcomeForModel(
              event.outcome,
              projectObservations(
                event.outcome,
                proposedTools.get(key),
                observationProjection,
              ),
            ),
          };
          toolResults.push(answer);
          answers.set(event.callId, answer);
        }
        break;
      case "tool_result_capped": {
        // The same cut the live loop made, from the ceiling it recorded: the
        // window the session ran against is not needed to rebuild the bytes.
        const answer = answers.get(event.callId);
        if (answer === undefined || typeof answer.content !== "string") break;
        const capped = capToolMessage(answer.content, event.capBytes, event.tool);
        if (capped) answer.content = capped.content;
        break;
      }
      case "turn_stopped":
        flush();
        break;
      default:
        break;
    }
  }
  flush();
  return {
    history,
    withheld: history.filter((message) => withheldMessages.has(message)).length,
    reminders: placed.map((entry) => ({
      index: entry.index,
      text: entry.text,
      // Generation 1 of the next session is the one after the last seen.
      generation: 1 - (generationsSeen - entry.generationsBefore),
    })),
  };
}

/** Last profile explicitly bound to a persisted chat, if the chat predates it. */
export function latestChatProfile(
  events: readonly TranscriptEvent[],
): Extract<TranscriptEvent, { type: "chat_profile" }> | undefined {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event?.type === "chat_profile") return event;
  }
  return undefined;
}
