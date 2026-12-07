/**
 * The reasoning record (`transcripts.reasoning`): what is written, how it is
 * masked and bounded, and — the part that must not move — that recording it
 * changes nothing the model is sent, nothing replay rebuilds and nothing a
 * compaction composes.
 */

import { describe, expect, it } from "vitest";
import type {
  ChatMessage,
  RawExecution,
  ToolAdapter,
  TranscriptEvent,
  Verification,
} from "@localharness/protocol";
import { validateConfig } from "../src/config/validate.js";
import { TurnOrchestrator, type GenerateFn } from "../src/orchestrator.js";
import {
  DEFAULT_REASONING_MAX_BYTES,
  hasStrongSecret,
  recordReasoning,
  redactSecretText,
} from "../src/reasoningRecord.js";
import { historyFromEvents } from "../src/replay.js";
import { Transcript } from "../src/transcript.js";
import { ContextHandoffController } from "../src/turn/contextHandoff.js";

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

const THOUGHT_1 = "I should call echo first. The token: hunter2hunter2 must not leak.";
const THOUGHT_2 = "echo ran, so I can answer.";

/** A model that reasons, calls a tool, reasons again and answers. */
function reasoningModel(): { generate: GenerateFn; sent: ChatMessage[][] } {
  const sent: ChatMessage[][] = [];
  const replies: ChatMessage[] = [
    {
      role: "assistant",
      content: "Let me check.",
      reasoning_content: THOUGHT_1,
      tool_calls: [{ id: "call_0", type: "function", function: { name: "echo", arguments: "{}" } }],
    },
    { role: "assistant", content: "Done.", reasoning_content: THOUGHT_2 },
  ];
  let index = 0;
  const generate: GenerateFn = async (messages) => {
    sent.push(structuredClone(messages));
    const message = replies[Math.min(index, replies.length - 1)]!;
    index += 1;
    return {
      message: structuredClone(message),
      finishReason: message.tool_calls ? "tool_calls" : "stop",
      metrics: { promptTokens: 10, completionTokens: 5 },
    };
  };
  return { generate, sent };
}

async function runTurn(record: boolean): Promise<{ events: readonly TranscriptEvent[]; sent: ChatMessage[][] }> {
  const { generate, sent } = reasoningModel();
  const transcript = new Transcript();
  const orchestrator = new TurnOrchestrator({
    generate,
    tools: [echoTool],
    transcript,
    policy: () => ({ ruling: "allowed", reason: "test" }),
    ...(record ? { transcriptReasoning: { maxBytes: DEFAULT_REASONING_MAX_BYTES } } : {}),
  });
  const result = await orchestrator.runTurn("check with echo");
  expect(result.stopReason).toBe("completed");
  return { events: transcript.all(), sent };
}

describe("secret masking", () => {
  it("masks credential assignments, URL credentials, bearer tokens, keys and token shapes", () => {
    const text = [
      "password: hunter2hunter2",
      'DB_PASSWORD="s3cr3t-value"',
      '"apiKey": "abcdefgh12345678"',
      "postgres://admin:pa55word@db.example:5432/app",
      "Authorization: Bearer abcdefghijklmnop123",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----",
      "use ghp_abcdefghijklmnopqrstuvwxyz0123456789 here",
      "and sk-proj-abcdefghijklmnopqrstuvwx",
    ].join("\n");
    const { text: masked, redactions } = redactSecretText(text);
    for (const secret of [
      "hunter2hunter2",
      "s3cr3t-value",
      "abcdefgh12345678",
      "pa55word",
      "abcdefghijklmnop123",
      "MIIEow",
      "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      "sk-proj-abcdefghijklmnopqrstuvwx",
    ]) {
      expect(masked).not.toContain(secret);
    }
    expect(masked).toContain("postgres://<redacted>@db.example:5432/app");
    expect(masked).toContain("Authorization: Bearer <redacted>");
    expect(redactions).toBe(8);
  });

  it("masks the host's own secret values and leaves ordinary reasoning alone", () => {
    const value = "local-key-0123456789";
    const { text, redactions } = redactSecretText(
      `The command printed ${value}; max_tokens: 32768 and the token count is fine.`,
      [value, "short"],
    );
    expect(text).toBe("The command printed <redacted>; max_tokens: 32768 and the token count is fine.");
    expect(redactions).toBe(1);
  });
});

describe("bounding", () => {
  it("keeps short reasoning whole and reports its original size", () => {
    expect(recordReasoning("plan: read the file", { maxBytes: 4096 })).toEqual({
      text: "plan: read the file",
      originalBytes: 19,
      truncated: false,
      redactions: 0,
    });
  });

  it("cuts long reasoning to head and tail without splitting a character", () => {
    const raw = `${"è".repeat(2000)}MIDDLE${"ü".repeat(2000)}`;
    const recorded = recordReasoning(raw, { maxBytes: 2048 });
    expect(recorded.truncated).toBe(true);
    expect(recorded.originalBytes).toBe(8006);
    expect(recorded.text.startsWith("è".repeat(512))).toBe(true);
    expect(recorded.text.endsWith("ü".repeat(512))).toBe(true);
    expect(recorded.text).not.toContain("MIDDLE");
    expect(recorded.text).not.toContain("�");
    expect(recorded.text).toMatch(/\[\.\.\. \d+ bytes of reasoning cut by LocalHarness/u);
    const [head, tail] = recorded.text.split(/\n\[\.\.\.[^\n]*\]\n/u);
    expect(new TextEncoder().encode(head! + tail!).byteLength).toBeLessThanOrEqual(2048);
  });

  it("masks before cutting, so a cut cannot leave half a secret behind", () => {
    const raw = `${"a".repeat(600)} password: hunter2hunter2 ${"b".repeat(600)}`;
    const recorded = recordReasoning(raw, { maxBytes: 1024 });
    expect(recorded.redactions).toBe(1);
    expect(recorded.text).not.toMatch(/hunter/u);
  });
});

describe("the reasoning record in a turn", () => {
  it("is absent unless the profile asks for it", async () => {
    const { events } = await runTurn(false);
    expect(events.some((event) => event.type === "assistant_reasoning")).toBe(false);
  });

  it("records each generation's reasoning, masked, linked by generation", async () => {
    const { events } = await runTurn(true);
    const records = events.filter((event) => event.type === "assistant_reasoning");
    expect(records.map(({ generation }) => generation)).toEqual([1, 2]);
    expect(records[0]).toMatchObject({ truncated: false, redactions: 1 });
    expect(records[0]?.text).not.toContain("hunter2hunter2");
    expect(records[1]?.text).toBe(THOUGHT_2);
    // Order inside a generation: ledger, reasoning, answer, metrics, calls.
    const firstGeneration = events
      .map(({ type }) => type)
      .filter((type) =>
        ["context_accounting", "assistant_reasoning", "assistant_text", "generation_metrics", "tool_call_proposed"].includes(type),
      )
      .slice(0, 5);
    expect(firstGeneration).toEqual([
      "context_accounting",
      "assistant_reasoning",
      "assistant_text",
      "generation_metrics",
      "tool_call_proposed",
    ]);
    const ledger = events.find((event) => event.type === "context_accounting");
    const metrics = events.find((event) => event.type === "generation_metrics");
    expect(ledger?.generation).toBe(records[0]?.generation);
    expect(metrics?.generation).toBe(records[0]?.generation);
  });

  it("does not change a single byte of what the model is sent", async () => {
    const off = await runTurn(false);
    const on = await runTurn(true);
    expect(on.sent).toEqual(off.sent);
    // Today's live behaviour, unchanged and stated: the second request still
    // carries the first answer's reasoning as the provider sent it (unmasked);
    // the chat template decides whether the model sees it.
    const assistant = on.sent[1]?.find((message) => message.role === "assistant");
    expect(assistant?.reasoning_content).toBe(THOUGHT_1);
  });

  it("is skipped by replay: a resumed history is the same with or without it", async () => {
    const off = await runTurn(false);
    const on = await runTurn(true);
    const replayed = historyFromEvents(on.events);
    expect(replayed).toEqual(historyFromEvents(off.events));
    expect(JSON.stringify(replayed)).not.toContain("echo first");
  });

  it("is not read by a compaction", async () => {
    const { events } = await runTurn(true);
    const controller = new ContextHandoffController({ triggerRatio: 0.8 });
    controller.collect(events);
    const message = controller.compose("Goal: answer.", { used: 80, contextSize: 100 });
    expect(message).not.toContain("echo first");
    expect(message).not.toContain("so I can answer");
  });

  it("uses a provider's readable reasoning over opaque replay data, and records none when it is empty", async () => {
    const transcript = new Transcript();
    let call = 0;
    const generate: GenerateFn = async () => {
      call += 1;
      return {
        message: { role: "assistant", content: `answer ${call}`, reasoning_content: "⁣opaque:[{...}]" },
        reasoning: call === 1 ? "readable thinking" : "",
        finishReason: "stop",
      };
    };
    const orchestrator = new TurnOrchestrator({
      generate,
      tools: [],
      transcript,
      transcriptReasoning: { maxBytes: 4096 },
    });
    await orchestrator.runTurn("first");
    await orchestrator.runTurn("second");
    const records = transcript.all().filter((event) => event.type === "assistant_reasoning");
    expect(records.map(({ text }) => text)).toEqual(["readable thinking"]);
  });
});

describe("transcripts.reasoning in the profile", () => {
  const base = { model: { apiBase: "http://127.0.0.1:8080" } };

  it("is absent from a profile that does not mention it", () => {
    expect(validateConfig(base).transcripts).toEqual({ maxTotalBytes: 268_435_456 });
    expect(validateConfig({ ...base, transcripts: { maxTotalBytes: 67_108_864 } }).transcripts).toEqual({
      maxTotalBytes: 67_108_864,
    });
  });

  it("accepts the switch and its bound", () => {
    expect(
      validateConfig({
        ...base,
        transcripts: { maxTotalBytes: 67_108_864, reasoning: true, reasoningMaxBytes: 131_072 },
      }).transcripts,
    ).toEqual({ maxTotalBytes: 67_108_864, reasoning: true, reasoningMaxBytes: 131_072 });
    expect(
      validateConfig({ ...base, transcripts: { maxTotalBytes: 67_108_864, reasoning: false } }).transcripts,
    ).toEqual({ maxTotalBytes: 67_108_864, reasoning: false });
  });

  it("rejects a bound without the switch, a tiny bound and a wrong type", () => {
    expect(() =>
      validateConfig({ ...base, transcripts: { maxTotalBytes: 67_108_864, reasoningMaxBytes: 131_072 } }),
    ).toThrow(/only meaningful/u);
    expect(() =>
      validateConfig({ ...base, transcripts: { maxTotalBytes: 67_108_864, reasoning: true, reasoningMaxBytes: 10 } }),
    ).toThrow(/>= 1024/u);
    expect(() =>
      validateConfig({ ...base, transcripts: { maxTotalBytes: 67_108_864, reasoning: "yes" } }),
    ).toThrow();
    expect(() => validateConfig({ ...base, transcripts: { maxTotalBytes: 67_108_864, reasonin: true } })).toThrow();
  });
});

describe("strong secret rules (what keeps a reasoning off the disk)", () => {
  // Every value below is made up for the test.
  it("a credential assignment in code is not one, though redactSecretText still masks it", () => {
    for (const text of [
      "I will write `token: x` in the fixture.",
      "const config = { token: 'abc123xyz', apiKey: \"placeholder-value\" };",
      "DB_PASSWORD=changeme-later in the example .env",
    ]) {
      expect(hasStrongSecret(text)).toBe(false);
      expect(redactSecretText(text).redactions).toBeGreaterThan(0);
    }
    expect(hasStrongSecret("The token count is fine; Bearer tokens are covered by the middleware.")).toBe(false);
  });

  it("a private key, a real Bearer value, URL credentials, a token shape and an environment value are", () => {
    expect(hasStrongSecret("-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\n-----END OPENSSH PRIVATE KEY-----")).toBe(true);
    expect(hasStrongSecret("curl -H 'Authorization: Bearer abcdefghijklmnop123' ...")).toBe(true);
    expect(hasStrongSecret("connect to postgres://admin:pa55word@db.example:5432/app")).toBe(true);
    expect(hasStrongSecret("the key ghp_abcdefghijklmnopqrstuvwxyz0123456789 is in the log")).toBe(true);
    expect(hasStrongSecret("and AIzaabcdefghijklmnopqrstuvwxyz0123456 for maps")).toBe(true);
    const envValue = "fake-env-value-0123456789";
    expect(hasStrongSecret(`the command printed ${envValue}`)).toBe(false);
    expect(hasStrongSecret(`the command printed ${envValue}`, [envValue, "short"])).toBe(true);
    // Short values are ignored, as redactSecretText ignores them.
    expect(hasStrongSecret("short words here", ["short"])).toBe(false);
  });

  it("gives the same answer when called again (no regex state between calls)", () => {
    const text = "Authorization: Bearer abcdefghijklmnop123";
    expect([hasStrongSecret(text), hasStrongSecret(text), hasStrongSecret(text)]).toEqual([true, true, true]);
  });
});
