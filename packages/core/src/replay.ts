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

/**
 * Fold an ordered event stream back into the ChatMessage list the
 * orchestrator would have accumulated while producing those events.
 *
 * The orchestrator emits, per generation: `assistant_text` (only when the
 * message had content), `generation_metrics`, then an interleaved
 * proposed/finished pair per tool call. Tool results are therefore buffered
 * until the assistant message that requested them is complete, and a metrics
 * event arriving while the open assistant message already carries tool calls
 * marks the start of a new, text-less generation. Reasoning content is not
 * persisted and is intentionally absent from a resumed history.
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
  const history: ChatMessage[] = [];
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
        assistant = { role: "assistant", content: event.text };
        break;
      case "turn_continuation":
        flush();
        history.push({ role: "user", content: event.message });
        break;
      case "context_handoff":
        // The live loop replaced the provider history here; so does replay,
        // or a resumed chat would come back with the window it handed off.
        flush();
        history.length = 0;
        history.push({ role: "user", content: event.message });
        // A compaction kept the newest messages verbatim after it.
        if (event.keptMessages) history.push(...structuredClone(event.keptMessages));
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
        assistant ??= { role: "assistant", content: "" };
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
  return history;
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
