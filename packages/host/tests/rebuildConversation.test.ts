/**
 * The one seam every host uses to rebuild a chat from its transcript: which
 * causes keep the reasoning and the reminders, and the trace line it returns.
 */

import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, historyFromEvents, type LocalHarnessConfig } from "@localharness/core";
import type { TranscriptEvent } from "@localharness/protocol";
import {
  profileOrchestratorOptions,
  reasoningReplayPolicy,
  rebuildConversation,
  sameChatProfile,
  type HistoryRebuildCause,
} from "../src/orchestration.js";

let seq = 0;
const at = <T extends object>(event: T) => ({ ...event, seq: seq++, timestamp: "2026-12-07T10:00:00.000Z" });

const accounting = (generation: number) =>
  at({
    type: "context_accounting" as const,
    generation,
    turnGeneration: generation,
    historyMessageCount: 0,
    providerHistoryMessageCount: 0,
    messageCount: 0,
    messagesBytes: 0,
    messageBytesByRole: { system: 0, user: 0, assistant: 0, tool: 0 },
    contentBytesByRole: { system: 0, user: 0, assistant: 0, tool: 0 },
    assistantTextBytes: 0,
    assistantReasoningBytes: 0,
    assistantToolCallBytes: 0,
    toolArgumentBytes: 0,
    toolArgumentBytesByTool: {},
    systemPromptBytes: 0,
    transientHostMessageBytes: 0,
    imagePayloadBytes: 0,
    toolCount: 0,
    toolSchemaBytes: 0,
    toolSchemaBytesByTool: {},
    requestContextBytes: 0,
    toolObservationBytes: 0,
    toolObservationBytesByTool: {},
    unattributedToolObservationBytes: 0,
    transcriptBytesBefore: 0,
  });

const EVENTS = [
  at({ type: "user_message", text: "look at alpha" }),
  at({ type: "reminder_placed", generation: 1, index: 2, text: "policy" }),
  accounting(1),
  at({ type: "reasoning_replay", generation: 1, text: "alpha first" }),
  at({ type: "assistant_text", text: "alpha is fine" }),
  at({ type: "generation_metrics", generation: 1, metrics: { promptTokens: 10 } }),
  at({ type: "turn_stopped", reason: "completed", detail: "done" }),
] as unknown as TranscriptEvent[];

const config: LocalHarnessConfig = structuredClone(DEFAULT_CONFIG);

describe("rebuildConversation", () => {
  it.each(["reopen", "reload", "permission_mode", "ssh_policy"] as HistoryRebuildCause[])(
    "keeps the reasoning and the reminders on the same endpoint (%s)",
    (cause) => {
      const rebuilt = rebuildConversation(EVENTS, config, cause, "cli");
      expect(rebuilt.initialHistory).toEqual([
        { role: "user", content: "look at alpha" },
        { role: "assistant", content: "alpha is fine", reasoning_content: "alpha first" },
      ]);
      expect(rebuilt.initialReminders).toEqual([{ index: 2, text: "policy", generation: 0 }]);
      expect(rebuilt.event).toEqual({
        type: "history_rebuilt",
        surface: "cli",
        cause,
        exact: true,
        messageCount: 2,
        reasoningMessages: 1,
        reasoningBytes: "alpha first".length,
        reasoningWithheld: 0,
        reminders: 1,
      });
    },
  );

  it.each(["reopen", "reload", "permission_mode", "ssh_policy"] as HistoryRebuildCause[])(
    "puts no recorded reasoning back toward the same remote profile (%s)",
    (cause) => {
      const remote: LocalHarnessConfig = {
        ...structuredClone(DEFAULT_CONFIG),
        model: { ...structuredClone(DEFAULT_CONFIG.model), apiBase: "https://api.example.com/v1" },
      };
      const rebuilt = rebuildConversation(EVENTS, remote, cause, "cli");
      expect(rebuilt.initialHistory).toEqual(historyFromEvents(EVENTS));
      expect(JSON.stringify(rebuilt.initialHistory)).not.toContain("alpha first");
      expect(rebuilt.initialReminders).toBeUndefined();
      expect(rebuilt.event).toMatchObject({ cause, exact: false, reasoningMessages: 0, reminders: 0 });
      const hosted = { ...remote, model: { ...remote.model, apiBase: "http://127.0.0.1:8080/v1", provider: "anthropic" } } as LocalHarnessConfig;
      expect(JSON.stringify(rebuildConversation(EVENTS, hosted, cause, "cli").initialHistory)).not.toContain("alpha first");
    },
  );

  it.each(["profile_switch", "undo"] as HistoryRebuildCause[])("rebuilds as before on %s", (cause) => {
    const rebuilt = rebuildConversation(EVENTS, config, cause, "web");
    expect(rebuilt.initialHistory).toEqual(historyFromEvents(EVENTS));
    expect(rebuilt.initialReminders).toBeUndefined();
    expect(rebuilt.event).toMatchObject({ surface: "web", cause, exact: false, reasoningMessages: 0, reminders: 0 });
  });
});

describe("rebuildConversation: the messages a compaction kept verbatim", () => {
  const KEPT = [
    at({ type: "chat_profile", profile: "p", model: "m", location: "local" }),
    ...EVENTS,
    at({
      type: "context_handoff",
      reason: "context_pressure",
      style: "compact",
      message: "summary",
      keptMessages: [
        { role: "assistant", content: "", reasoning_content: "kept thought", tool_calls: [] },
        { role: "assistant", content: "kept answer" },
      ],
    }),
  ] as unknown as TranscriptEvent[];
  const at_ = (apiBase: string, extra: Record<string, unknown> = {}): LocalHarnessConfig => ({
    ...structuredClone(DEFAULT_CONFIG),
    model: { ...structuredClone(DEFAULT_CONFIG.model), apiBase, ...extra },
  });
  const kept = (history: readonly { reasoning_content?: string }[]) =>
    history.some((message) => message.reasoning_content === "kept thought");

  it.each(["http://127.0.0.1:8080/v1", "http://100.101.102.103:8080/v1", "http://z6.tail1234.ts.net:8080/v1", "http://[fd7a:115c:a1e0::1]:8080/v1"])(
    "keep their reasoning in an exact rebuild toward a local endpoint (%s)",
    (apiBase) => {
      const rebuilt = rebuildConversation(KEPT, at_(apiBase), "reopen", "web");
      expect(kept(rebuilt.initialHistory)).toBe(true);
      expect(rebuilt.event).toMatchObject({ exact: true, reasoningMessages: 1 });
    },
  );

  it.each(["https://api.example.com/v1", "http://fd-api.example.com/v1", "not a url"])(
    "lose it toward a remote endpoint, where no rebuild is exact (%s)",
    (apiBase) => {
      const rebuilt = rebuildConversation(KEPT, at_(apiBase), "reopen", "web");
      expect(kept(rebuilt.initialHistory)).toBe(false);
      expect(JSON.stringify(rebuilt.initialHistory)).not.toContain("kept thought");
      expect(rebuilt.initialHistory.some((message) => message.content === "kept answer")).toBe(true);
      expect(rebuilt.event).toMatchObject({ exact: false });
    },
  );

  it("lose it toward a hosted provider, whatever history.cloud says", () => {
    const anthropic = at_("http://127.0.0.1:8080/v1", { provider: "anthropic" });
    expect(kept(rebuildConversation(KEPT, anthropic, "reload", "cli").initialHistory)).toBe(false);
    const declared = { ...at_("https://api.example.com/v1"), history: { enabled: true, cloud: false } } as LocalHarnessConfig;
    expect(kept(rebuildConversation(KEPT, declared, "reload", "cli").initialHistory)).toBe(false);
  });

  it.each(["profile_switch", "undo"] as HistoryRebuildCause[])("lose it on %s, even toward a local endpoint", (cause) => {
    const rebuilt = rebuildConversation(KEPT, at_("http://127.0.0.1:8080/v1"), cause, "vscode");
    expect(JSON.stringify(rebuilt.initialHistory)).not.toContain("kept thought");
    expect(rebuilt.event).toMatchObject({ exact: false, reasoningMessages: 0 });
  });
});

describe("sameChatProfile: an exact rebuild only under the profile the chat ran on", () => {
  const stored = [
    at({ type: "chat_profile", profile: "local", model: "qwen", location: "local" }),
    ...EVENTS,
  ] as unknown as TranscriptEvent[];

  it("is true for the same profile at the same kind of endpoint", () => {
    expect(sameChatProfile(stored, { profile: "local", location: "local" })).toBe(true);
  });

  it("is false for another profile, the same profile now remote, or a chat that names none", () => {
    expect(sameChatProfile(stored, { profile: "qwen-remote", location: "remote" })).toBe(false);
    expect(sameChatProfile(stored, { profile: "local", location: "remote" })).toBe(false);
    expect(sameChatProfile(EVENTS, { profile: "local", location: "local" })).toBe(false);
  });

  it("reads the latest chat_profile, so a chat switched before is judged by its last profile", () => {
    const switched = [
      ...stored,
      at({ type: "chat_profile", profile: "qwen-remote", location: "remote" }),
    ] as unknown as TranscriptEvent[];
    expect(sameChatProfile(switched, { profile: "local", location: "local" })).toBe(false);
    expect(sameChatProfile(switched, { profile: "qwen-remote", location: "remote" })).toBe(true);
  });
});

describe("the exact reasoning record, from the host environment", () => {
  it("is on by default, with the credential values of the environment as extra secrets", () => {
    expect(reasoningReplayPolicy({})).toEqual({});
    expect(reasoningReplayPolicy({ MY_API_KEY: "abcdefgh12345", SHORT_TOKEN: "abc", PATH: "/usr/bin" })).toEqual({
      secretValues: ["abcdefgh12345"],
    });
  });

  it("is off with LOCALHARNESS_REASONING_REPLAY=0, and the orchestrator options carry it", () => {
    for (const value of ["0", "off", "false", "no", " OFF "]) {
      expect(reasoningReplayPolicy({ LOCALHARNESS_REASONING_REPLAY: value })).toBe(false);
    }
    expect(reasoningReplayPolicy({ LOCALHARNESS_REASONING_REPLAY: "1" })).toEqual({});
    expect(profileOrchestratorOptions(config, () => undefined, { LOCALHARNESS_REASONING_REPLAY: "0" }).reasoningReplay).toBe(false);
    expect(profileOrchestratorOptions(config, () => undefined, {}).reasoningReplay).toEqual({});
  });
});

describe("the trace says when a message came back without its reasoning", () => {
  it("counts reasoning_withheld messages", () => {
    const withheld = [
      at({ type: "user_message", text: "look at beta" }),
      accounting(1),
      at({ type: "reasoning_withheld", generation: 1, reason: "secret" }),
      at({ type: "assistant_text", text: "beta is fine" }),
      at({ type: "turn_stopped", reason: "completed", detail: "done" }),
    ] as unknown as TranscriptEvent[];
    const rebuilt = rebuildConversation(withheld, config, "reopen", "web");
    expect(rebuilt.initialHistory).toEqual([
      { role: "user", content: "look at beta" },
      { role: "assistant", content: "beta is fine" },
    ]);
    expect(rebuilt.event).toMatchObject({ exact: true, reasoningMessages: 0, reasoningWithheld: 1 });
  });
});
