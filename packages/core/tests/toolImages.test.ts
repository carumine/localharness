import { describe, expect, it } from "vitest";
import type {
  ChatMessage,
  RawExecution,
  ToolAdapter,
  ToolDefinition,
} from "@localharness/protocol";
import { TurnOrchestrator, type GenerateFn } from "../src/orchestrator.js";
import { historyFromEvents } from "../src/replay.js";
import { Transcript } from "../src/transcript.js";

const IMAGE_URL = "data:image/png;base64,AAAA";

function imageAdapter(
  available: () => boolean = () => true,
  output = "image observation",
): ToolAdapter {
  return {
    spec: {
      name: "view_image",
      description: "test image reader",
      parameters: { type: "object", properties: { path: { type: "string" } } },
      readonly: true,
    },
    isAvailable: available,
    async execute(args): Promise<RawExecution> {
      const path = String(args.path ?? "pixel.png");
      return {
        observations: [{ timestamp: "t", message: output, source: "system" }],
        changedPaths: [],
        images: [
          {
            path,
            dataUrl: IMAGE_URL,
            sizeBytes: 3,
            sha256: "abc123",
            mimeType: "image/png",
          },
        ],
      };
    },
    async verify() {
      return { status: "success", details: "image verified" };
    },
  };
}

function call(id: string, path = "pixel.png"): ChatMessage["tool_calls"] {
  return [
    {
      id,
      type: "function",
      function: { name: "view_image", arguments: JSON.stringify({ path }) },
    },
  ];
}

function scripted(steps: ChatMessage[]): {
  generate: GenerateFn;
  sent: { messages: ChatMessage[]; tools: ToolDefinition[] }[];
} {
  const sent: { messages: ChatMessage[]; tools: ToolDefinition[] }[] = [];
  const generate: GenerateFn = async (messages, tools) => {
    sent.push({ messages: structuredClone(messages), tools: structuredClone(tools) });
    const message = steps.shift();
    if (!message) throw new Error("script exhausted");
    return { message, finishReason: message.tool_calls ? "tool_calls" : "stop" };
  };
  return { generate, sent };
}

const finalAnswer: ChatMessage = { role: "assistant", content: "done" };

describe("tool images", () => {
  it("offers view_image only with vision and sends text plus image_url to the next request", async () => {
    const { generate, sent } = scripted([
      { role: "assistant", content: "", tool_calls: call("c1") },
      finalAnswer,
    ]);
    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [imageAdapter()],
      transcript,
    }).runTurn("look");

    expect(result.stopReason).toBe("completed");
    expect(sent[0]!.tools.map((tool) => tool.function.name)).toContain("view_image");
    const toolMessage = sent[1]!.messages.at(-1)!;
    expect(toolMessage.role).toBe("tool");
    expect(toolMessage.content).toEqual([
      { type: "text", text: expect.stringContaining("image observation") },
      { type: "image_url", image_url: { url: IMAGE_URL } },
    ]);
    expect(JSON.stringify(transcript.all())).not.toContain(IMAGE_URL);
    const replayed = historyFromEvents(transcript.all());
    expect(replayed.find((message) => message.role === "tool")?.content).toEqual(
      expect.stringContaining("image observation"),
    );
    expect(JSON.stringify(replayed)).not.toContain(IMAGE_URL);
  });

  it("does not offer or execute view_image on a text-only server, and the turn continues", async () => {
    const { generate, sent } = scripted([
      { role: "assistant", content: "", tool_calls: call("c1") },
      finalAnswer,
    ]);
    const result = await new TurnOrchestrator({
      generate,
      tools: [imageAdapter(() => false)],
      transcript: new Transcript(),
    }).runTurn("look");

    expect(result.stopReason).toBe("completed");
    expect(sent[0]!.tools.map((tool) => tool.function.name)).not.toContain("view_image");
    expect(sent[1]!.messages.at(-1)?.content).toEqual(expect.stringContaining("UNKNOWN_TOOL"));
  });

  it("keeps two images from one tool batch on their respective tool messages", async () => {
    const { generate, sent } = scripted([
      {
        role: "assistant",
        content: "",
        tool_calls: [...call("c1", "one.png"), ...call("c2", "two.png")],
      },
      finalAnswer,
    ]);
    const transcript = new Transcript();
    await new TurnOrchestrator({
      generate,
      tools: [imageAdapter()],
      transcript,
    }).runTurn("look at both");

    const tools = sent[1]!.messages.filter((message) => message.role === "tool");
    expect(tools).toHaveLength(2);
    for (const message of tools) {
      expect(message.content).toEqual([
        { type: "text", text: expect.stringContaining("image observation") },
        { type: "image_url", image_url: { url: IMAGE_URL } },
      ]);
    }
    expect(JSON.stringify(transcript.all())).not.toContain(IMAGE_URL);
  });

  it("caps only the textual outcome, never the base64 image payload", async () => {
    const largeImage = `data:image/png;base64,${"A".repeat(100_000)}`;
    const adapter = imageAdapter(() => true, "x".repeat(10_000));
    const originalExecute = adapter.execute;
    adapter.execute = async (args, context) => {
      const raw = await originalExecute(args, context);
      return { ...raw, images: raw.images?.map((image) => ({ ...image, dataUrl: largeImage })) };
    };
    const { generate, sent } = scripted([
      { role: "assistant", content: "", tool_calls: call("c1") },
      finalAnswer,
    ]);
    const transcript = new Transcript();
    await new TurnOrchestrator({
      generate,
      tools: [adapter],
      transcript,
      getContextSize: () => 4_096,
      toolResultContextShare: 0.2,
    }).runTurn("look");

    const capped = transcript.all().find((event) => event.type === "tool_result_capped");
    expect(capped).toBeDefined();
    if (capped?.type === "tool_result_capped") {
      expect(capped.originalBytes).toBeLessThan(largeImage.length);
    }
    const toolMessage = sent[1]!.messages.at(-1)!;
    expect(toolMessage.content).toEqual([
      { type: "text", text: expect.stringContaining("LocalHarness host") },
      { type: "image_url", image_url: { url: largeImage } },
    ]);
    expect(JSON.stringify(transcript.all())).not.toContain(largeImage);
  });

  it("drops a retained tool image during compaction and replay", async () => {
    const summary: ChatMessage = {
      role: "assistant",
      content: "Goal: inspect the image.\nNext: finish.",
    };
    const { generate, sent } = scripted([summary, finalAnswer]);
    const transcript = new Transcript();
    const orchestrator = new TurnOrchestrator({
      generate,
      tools: [imageAdapter()],
      transcript,
      initialHistory: [
        { role: "user", content: "look" },
        { role: "assistant", content: "before" },
        { role: "assistant", content: "", tool_calls: call("c1") },
        {
          role: "tool",
          tool_call_id: "c1",
          content: [
            { type: "text", text: "image observation" },
            { type: "image_url", image_url: { url: IMAGE_URL } },
          ],
        },
      ],
      getContextSize: () => 100_000,
      contextHandoff: {
        triggerRatio: 0.8,
        style: "compact",
        keepRecentRatio: 0.3,
        restoreRatio: 0,
      },
    });

    const compacted = await orchestrator.compact();
    expect(compacted.compacted).toBe(true);
    const event = transcript.all().find((entry) => entry.type === "context_handoff");
    expect(event).toBeDefined();
    if (event?.type === "context_handoff") {
      expect(event.keptMessages).toHaveLength(2);
      expect(event.keptMessages?.every((message) =>
        !JSON.stringify(message.content).includes(IMAGE_URL),
      )).toBe(true);
    }
    await orchestrator.runTurn("after compaction");
    expect(JSON.stringify(sent[1]!.messages)).not.toContain(IMAGE_URL);
    expect(JSON.stringify(transcript.all())).not.toContain(IMAGE_URL);
    expect(JSON.stringify(historyFromEvents(transcript.all()))).not.toContain(IMAGE_URL);
  });
});
