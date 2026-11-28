import { describe, expect, it } from "vitest";
import type { ChatMessage } from "@localharness/protocol";
import { utf8Bytes } from "../src/bytes.js";
import { ContextEpochController } from "../src/turn/contextEpoch.js";

const pressured = {
  metrics: { promptTokens: 92, completionTokens: 1 },
  contextSize: 100,
  safe: true,
};

describe("ContextEpochController", () => {
  it("accepts only emergency thresholds below the hard stop", () => {
    for (const triggerRatio of [0.1, 0.6, 0.89, 0.95]) {
      expect(
        () =>
          new ContextEpochController({
            triggerRatio,
            minimumReclaimBytes: 1,
          }),
      ).toThrow("triggerRatio");
    }
    expect(
      () =>
        new ContextEpochController({
          triggerRatio: 0.9,
          minimumReclaimBytes: 1,
          minimumGenerationGap: 0,
        }),
    ).toThrow("minimumGenerationGap");
  });

  it("strips only reasoning covered by a completed epoch", () => {
    const controller = new ContextEpochController({
      triggerRatio: 0.9,
      minimumReclaimBytes: 1,
      minimumGeneration: 1,
      minimumGenerationGap: 8,
    });
    const history: ChatMessage[] = [
      { role: "user", content: "work" },
      {
        role: "assistant",
        content: "",
        reasoning_content: "old reasoning è",
      },
      { role: "tool", content: "verified", tool_call_id: "c1" },
    ];
    const canonical = structuredClone(history);
    const beforeBytes = utf8Bytes(JSON.stringify(controller.project(history)));

    const event = controller.checkpoint(
      { generation: 1, ...pressured },
      history,
    );

    const afterBytes = utf8Bytes(JSON.stringify(controller.project(history)));
    expect(event).toMatchObject({
      type: "context_epoch",
      epoch: 1,
      generation: 1,
      reasoningCutoffMessageCount: 3,
      reasoningMessagesRemoved: 1,
      reasoningBytesRemoved: utf8Bytes("old reasoning è"),
      reclaimedContextBytes: beforeBytes - afterBytes,
      usedTokens: 93,
    });
    expect(controller.project(history)[1]?.reasoning_content).toBeUndefined();
    expect(history).toEqual(canonical);

    history.push({
      role: "assistant",
      content: "new",
      reasoning_content: "new reasoning",
    });
    expect(controller.project(history)[3]?.reasoning_content).toBe(
      "new reasoning",
    );
    expect(
      controller.checkpoint({ generation: 2, ...pressured }, history),
    ).toBeUndefined();
    expect(
      controller.checkpoint({ generation: 9, ...pressured }, history),
    ).toMatchObject({ epoch: 2, reasoningMessagesRemoved: 1 });
  });

  it("does nothing below pressure, at unsafe checkpoints or without reasoning", () => {
    const controller = new ContextEpochController({
      triggerRatio: 0.9,
      minimumReclaimBytes: 1,
      minimumGeneration: 1,
    });
    const reasoning: ChatMessage[] = [
      { role: "assistant", content: "", reasoning_content: "keep me" },
    ];

    expect(
      controller.checkpoint(
        { generation: 1, ...pressured, safe: false },
        reasoning,
      ),
    ).toBeUndefined();
    expect(
      controller.checkpoint(
        {
          generation: 1,
          metrics: { promptTokens: 80 },
          contextSize: 100,
          safe: true,
        },
        reasoning,
      ),
    ).toBeUndefined();
    expect(
      controller.checkpoint(
        { generation: 1, ...pressured },
        [{ role: "assistant", content: "no reasoning" }],
      ),
    ).toBeUndefined();
    expect(controller.project(reasoning)[0]?.reasoning_content).toBe(
      "keep me",
    );
  });

  it("defaults to one epoch across an ordinary long coding turn", () => {
    const controller = new ContextEpochController({
      triggerRatio: 0.9,
      minimumReclaimBytes: 1,
      minimumGeneration: 1,
    });
    const history: ChatMessage[] = [
      { role: "assistant", content: "", reasoning_content: "first" },
    ];
    expect(
      controller.checkpoint({ generation: 1, ...pressured }, history),
    ).toMatchObject({ epoch: 1 });

    history.push({
      role: "assistant",
      content: "",
      reasoning_content: "second",
    });
    expect(
      controller.checkpoint({ generation: 9, ...pressured }, history),
    ).toBeUndefined();
    expect(
      controller.checkpoint({ generation: 65, ...pressured }, history),
    ).toMatchObject({ epoch: 2, reasoningMessagesRemoved: 1 });
  });

  it("keeps the reusable prefix when the exact reclaim is below the floor", () => {
    const controller = new ContextEpochController({
      triggerRatio: 0.9,
      minimumReclaimBytes: 30,
      minimumGeneration: 1,
    });
    const history: ChatMessage[] = [
      { role: "assistant", content: "", reasoning_content: "small" },
    ];

    expect(
      controller.checkpoint({ generation: 1, ...pressured }, history),
    ).toBeUndefined();
    expect(controller.project(history)[0]?.reasoning_content).toBe("small");

    history.push({
      role: "assistant",
      content: "",
      reasoning_content: "large enough",
    });
    expect(
      controller.checkpoint({ generation: 2, ...pressured }, history),
    ).toMatchObject({
      epoch: 1,
      reasoningMessagesRemoved: 2,
      minimumReclaimBytes: 30,
    });
  });
});
