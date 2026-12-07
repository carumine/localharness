import type { ChatMessage, ToolCall, ToolDefinition } from "@localharness/protocol";
import { describe, expect, it, vi } from "vitest";
import { Transcript } from "../src/transcript.js";
import { ProviderExchange } from "../src/turn/providerExchange.js";
import { SessionCost } from "../src/turn/sessionCost.js";

const TOOL: ToolDefinition = {
  type: "function",
  function: {
    name: "read_file",
    description: "read",
    parameters: { type: "object", properties: {} },
  },
};

function call(id: string, raw = "{}"): ToolCall {
  return {
    id,
    type: "function",
    function: { name: "read_file", arguments: raw },
  };
}

describe("ProviderExchange", () => {
  it("accounts, adopts and records one provider response in canonical order", async () => {
    const transcript = new Transcript();
    const history: ChatMessage[] = [{ role: "user", content: "inspect" }];
    const generate = vi.fn(async () => ({
      message: {
        role: "assistant" as const,
        content: "working",
        tool_calls: [call("c1"), call("c2")],
      },
      finishReason: "tool_calls",
      metrics: { promptTokens: 10, completionTokens: 3 },
    }));
    const exchange = new ProviderExchange(
      { generate, transcript, maxToolCallsPerGeneration: 1 },
      history,
    );
    const sessionCost = new SessionCost();

    const result = await exchange.generate({
      tools: [TOOL],
      turnGeneration: 1,
      tailReminder: "host reminder",
      sessionCost,
    });

    expect(result).toMatchObject({
      generation: 1,
      finishReason: "tool_calls",
      assistantText: "working",
    });
    expect(result.toolCalls).toHaveLength(1);
    expect(generate.mock.calls[0]?.[0]).toHaveLength(2);
    expect(history).toHaveLength(2);
    expect(history[1]?.role).toBe("assistant");
    expect(transcript.all().map(({ type }) => type)).toEqual([
      "reminder_placed",
      "context_accounting",
      "assistant_text",
      "generation_metrics",
      "tool_calls_deduplicated",
    ]);
    expect(sessionCost.snapshot()).toMatchObject({
      spent: 10,
      outputSpent: 3,
      generationCount: 1,
    });
  });

  it("sanitizes malformed arguments only in provider-facing history", async () => {
    const transcript = new Transcript();
    const history: ChatMessage[] = [];
    const exchange = new ProviderExchange(
      {
        transcript,
        generate: async () => ({
          message: {
            role: "assistant",
            content: "",
            tool_calls: [call("c1", "[1,2]")],
          },
          finishReason: "tool_calls",
        }),
      },
      history,
    );

    const result = await exchange.generate({
      tools: [TOOL],
      turnGeneration: 1,
      sessionCost: new SessionCost(),
    });

    expect(result.toolCalls[0]?.function.arguments).toBe("[1,2]");
    expect(history[0]?.tool_calls?.[0]?.function.arguments).toBe("{}");
  });

  it("accounts the projected provider history without mutating canonical state", async () => {
    const transcript = new Transcript();
    const history: ChatMessage[] = [
      { role: "user", content: "source user" },
      {
        role: "assistant",
        content: "source answer",
        reasoning_content: "source reasoning",
      },
    ];
    const generate = vi.fn(async () => ({
      message: { role: "assistant" as const, content: "done" },
      finishReason: "stop",
    }));
    const exchange = new ProviderExchange(
      {
        transcript,
        generate,
        prepareProviderMessages: (messages) =>
          messages
            .slice(1)
            .map(({ reasoning_content: _reasoning, ...message }) => message),
      },
      history,
    );

    await exchange.generate({
      tools: [],
      turnGeneration: 1,
      tailReminder: "provider tail",
      sessionCost: new SessionCost(),
    });

    expect(generate.mock.calls[0]?.[0]).toEqual([
      { role: "assistant", content: "source answer" },
      {
        role: "user",
        content:
          "<host-policy-reminder>\nprovider tail\n</host-policy-reminder>",
      },
    ]);
    expect(history[1]?.reasoning_content).toBe("source reasoning");
    const ledger = transcript
      .all()
      .find((event) => event.type === "context_accounting");
    expect(ledger).toMatchObject({
      historyMessageCount: 2,
      providerHistoryMessageCount: 1,
      assistantReasoningBytes: 0,
    });
  });

  it("keeps a session-wide generation sequence across human turns", async () => {
    const transcript = new Transcript();
    const history: ChatMessage[] = [];
    const exchange = new ProviderExchange(
      {
        transcript,
        generate: async () => ({
          message: { role: "assistant", content: "done" },
          finishReason: "stop",
        }),
      },
      history,
    );

    await exchange.generate({
      tools: [],
      turnGeneration: 1,
      sessionCost: new SessionCost(),
    });
    await exchange.generate({
      tools: [],
      turnGeneration: 1,
      sessionCost: new SessionCost(),
    });

    const contexts = transcript
      .all()
      .filter((event) => event.type === "context_accounting");
    expect(contexts.map(({ generation }) => generation)).toEqual([1, 2]);
    expect(contexts.map(({ turnGeneration }) => turnGeneration)).toEqual([1, 1]);
  });

  it("emits an epoch and accounts the next provider request after its cutoff", async () => {
    const transcript = new Transcript();
    const history: ChatMessage[] = [{ role: "user", content: "inspect" }];
    const seen: ChatMessage[][] = [];
    let callCount = 0;
    const exchange = new ProviderExchange(
      {
        transcript,
        contextEpoch: {
          triggerRatio: 0.9,
          minimumReclaimBytes: 1,
          minimumGeneration: 1,
          minimumGenerationGap: 8,
        },
        generate: async (messages) => {
          seen.push(messages);
          callCount += 1;
          return {
            message:
              callCount === 1
                ? {
                    role: "assistant",
                    content: "",
                    reasoning_content: "historical reasoning",
                  }
                : { role: "assistant", content: "done" },
            finishReason: "stop",
            metrics: { promptTokens: 92 },
          };
        },
      },
      history,
    );

    await exchange.generate({
      tools: [],
      turnGeneration: 1,
      sessionCost: new SessionCost(),
    });
    expect(
      exchange.checkpointContextEpoch({
        metrics: { promptTokens: 92 },
        contextSize: 100,
        safe: true,
      }),
    ).toBe(true);
    await exchange.generate({
      tools: [],
      turnGeneration: 2,
      sessionCost: new SessionCost(),
    });

    expect(history[1]?.reasoning_content).toBe("historical reasoning");
    expect(seen[1]?.[1]?.reasoning_content).toBeUndefined();
    expect(transcript.all()).toContainEqual(
      expect.objectContaining({
        type: "context_epoch",
        epoch: 1,
        reasoningMessagesRemoved: 1,
        minimumReclaimBytes: 1,
      }),
    );
    const ledgers = transcript
      .all()
      .filter((event) => event.type === "context_accounting");
    expect(ledgers.map((event) => event.assistantReasoningBytes)).toEqual([
      0, 0,
    ]);
  });
});
