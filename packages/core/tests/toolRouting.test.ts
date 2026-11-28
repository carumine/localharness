/**
 * P1A deterministic tool routing: an opt-in allowlist narrows ONLY the
 * provider-visible schema for the whole session. The host registry, admission
 * policy and execution stay on the full catalog, the selection is stable
 * across generations, and the canonical transcript/history are untouched.
 */

import { describe, expect, it } from "vitest";
import type {
  ChatMessage,
  RawExecution,
  ToolAdapter,
  ToolDefinition,
  Verification,
} from "@localharness/protocol";
import { ConfigError } from "../src/config.js";
import { Transcript } from "../src/transcript.js";
import {
  TurnOrchestrator,
  type GenerateFn,
  type ToolRoutingGroup,
} from "../src/orchestrator.js";
import { utf8Bytes } from "../src/bytes.js";

function fakeAdapter(name: string, description: string): ToolAdapter {
  return {
    spec: {
      name,
      description,
      parameters: {
        type: "object",
        properties: { arg: { type: "string" } },
        required: ["arg"],
      },
      readonly: true,
    },
    async execute(): Promise<RawExecution> {
      return {
        observations: [
          { timestamp: "t", message: `${name} ran`, source: "system" },
        ],
        changedPaths: [],
      };
    },
    async verify(): Promise<Verification> {
      return { status: "success", details: "postcondition met" };
    },
  };
}

/** Catalog order is alpha..epsilon; the orchestrator appends update_plan. */
function catalog(): ToolAdapter[] {
  return [
    fakeAdapter("alpha", "Alpha tool."),
    fakeAdapter("beta", "Beta tool."),
    fakeAdapter("gamma", "Gamma tool."),
    fakeAdapter("delta", "Delta tool."),
    fakeAdapter("epsilon", "Epsilon tool."),
  ];
}

interface RecordedCall {
  messages: ChatMessage[];
  tools: ToolDefinition[];
}

/** Scripted model: each generation records what it was sent, then pops a reply. */
function recording(script: ChatMessage[]): {
  generate: GenerateFn;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const generate: GenerateFn = async (messages, tools) => {
    calls.push({ messages: [...messages], tools: [...tools] });
    const message = script.shift();
    if (!message) throw new Error("script exhausted");
    return {
      message,
      finishReason: message.tool_calls ? "tool_calls" : "stop",
    };
  };
  return { generate, calls };
}

function toolCallMessage(id: string, name: string): ChatMessage {
  return {
    role: "assistant",
    content: "",
    tool_calls: [
      { id, type: "function", function: { name, arguments: "{}" } },
    ],
  };
}

function finalMessage(text = "done"): ChatMessage {
  return { role: "assistant", content: text };
}

async function runTurn(options: {
  tools: ToolAdapter[];
  script: ChatMessage[];
  include?: string[];
  groups?: ToolRoutingGroup[];
  /** The opening request; conditional groups are matched against it. */
  userText?: string;
  initialHistory?: ChatMessage[];
}) {
  const { generate, calls } = recording([...options.script]);
  const transcript = new Transcript();
  const orchestrator = new TurnOrchestrator({
    generate,
    tools: options.tools,
    transcript,
    systemMessage: "system",
    ...(options.initialHistory
      ? { initialHistory: options.initialHistory }
      : {}),
    ...(options.include
      ? {
          toolRouting: {
            include: options.include,
            ...(options.groups ? { groups: options.groups } : {}),
          },
        }
      : {}),
  });
  const result = await orchestrator.runTurn(options.userText ?? "inspect");
  return { calls, transcript, result, orchestrator };
}

function ledgers(transcript: Transcript) {
  return transcript
    .all()
    .filter((event) => event.type === "context_accounting");
}

const toolNames = (tools: readonly ToolDefinition[]): string[] =>
  tools.map((tool) => tool.function.name);

describe("deterministic tool routing (P1A)", () => {
  it("absent routing keeps the full catalog in its original order", async () => {
    const { calls } = await runTurn({
      tools: catalog(),
      script: [finalMessage()],
    });
    expect(toolNames(calls[0].tools)).toEqual([
      "alpha",
      "beta",
      "gamma",
      "delta",
      "epsilon",
      "update_plan",
    ]);
  });

  it("a valid include hands the provider exactly the configured subset", async () => {
    const { calls } = await runTurn({
      tools: catalog(),
      script: [finalMessage()],
      include: ["gamma", "alpha"],
    });
    expect(toolNames(calls[0].tools)).toEqual(["alpha", "gamma"]);
  });

  it("follows the original catalog order, never the allowlist order", async () => {
    const { calls } = await runTurn({
      tools: catalog(),
      script: [finalMessage()],
      include: ["epsilon", "gamma", "alpha"],
    });
    expect(toolNames(calls[0].tools)).toEqual(["alpha", "gamma", "epsilon"]);
  });

  it("refuses to construct when the allowlist names an unregistered tool", () => {
    expect(
      () =>
        new TurnOrchestrator({
          generate: async () => ({
            message: finalMessage(),
            finishReason: "stop",
          }),
          tools: catalog(),
          transcript: new Transcript(),
          toolRouting: { include: ["alpha", "nonexistent_tool"] },
        }),
    ).toThrow(ConfigError);
    expect(
      () =>
        new TurnOrchestrator({
          generate: async () => ({
            message: finalMessage(),
            finishReason: "stop",
          }),
          tools: catalog(),
          transcript: new Transcript(),
          toolRouting: { include: ["alpha", "nonexistent_tool"] },
        }),
    ).toThrow(/nonexistent_tool/);
  });

  it("rejects an empty programmatic allowlist at the orchestrator boundary", () => {
    expect(
      () =>
        new TurnOrchestrator({
          generate: async () => ({
            message: finalMessage(),
            finishReason: "stop",
          }),
          tools: catalog(),
          transcript: new Transcript(),
          toolRouting: { include: [] },
        }),
    ).toThrow(/include must not be empty/);
  });

  it("rejects duplicate names at the programmatic orchestrator boundary", () => {
    expect(
      () =>
        new TurnOrchestrator({
          generate: async () => ({
            message: finalMessage(),
            finishReason: "stop",
          }),
          tools: catalog(),
          transcript: new Transcript(),
          toolRouting: { include: ["alpha", "alpha"] },
        }),
    ).toThrow(/lists "alpha" more than once/);
  });

  it("keeps the selection identical across every generation of a turn", async () => {
    const { calls } = await runTurn({
      tools: catalog(),
      script: [
        toolCallMessage("c1", "alpha"),
        toolCallMessage("c2", "gamma"),
        finalMessage(),
      ],
      include: ["gamma", "alpha"],
    });
    expect(calls).toHaveLength(3);
    for (const call of calls) {
      expect(toolNames(call.tools)).toEqual(["alpha", "gamma"]);
    }
  });

  it("keeps the same selection across multiple turns of one session", async () => {
    const { generate, calls } = recording([
      finalMessage("first done"),
      finalMessage("second done"),
    ]);
    const orchestrator = new TurnOrchestrator({
      generate,
      tools: catalog(),
      transcript: new Transcript(),
      toolRouting: { include: ["gamma", "alpha"] },
    });

    await orchestrator.runTurn("first");
    await orchestrator.runTurn("second");

    expect(calls).toHaveLength(2);
    expect(toolNames(calls[0].tools)).toEqual(["alpha", "gamma"]);
    expect(toolNames(calls[1].tools)).toEqual(["alpha", "gamma"]);
  });

  it("preserves assistant/tool-call pairing under routing", async () => {
    const { calls } = await runTurn({
      tools: catalog(),
      script: [
        toolCallMessage("c1", "alpha"),
        toolCallMessage("c2", "gamma"),
        finalMessage(),
      ],
      include: ["gamma", "alpha"],
    });
    const last = calls[2].messages;
    expect(
      last.flatMap((message) => message.tool_calls ?? []).map((c) => c.id),
    ).toEqual(["c1", "c2"]);
    expect(
      last
        .filter((message) => message.role === "tool")
        .map((message) => message.tool_call_id),
    ).toEqual(["c1", "c2"]);
  });

  it("leaves the canonical transcript sequence and history untouched", async () => {
    const script = [toolCallMessage("c1", "alpha"), finalMessage()];
    const full = await runTurn({ tools: catalog(), script });
    const routed = await runTurn({
      tools: catalog(),
      script,
      include: ["alpha"],
    });
    // One audit event is added and nothing else moves: the routed transcript
    // opens with the resolution record, and the conversation that follows is
    // the same sequence a session without routing produced.
    const routedTypes = routed.transcript.all().map((event) => event.type);
    expect(routedTypes[0]).toBe("tool_routing_resolved");
    expect(routedTypes.filter((type) => type === "tool_routing_resolved"))
      .toHaveLength(1);
    expect(routedTypes.slice(1)).toEqual(
      full.transcript.all().map((event) => event.type),
    );
    // Same canonical history reached the provider; only the schema differed.
    expect(routed.calls.at(-1)?.messages).toEqual(
      full.calls.at(-1)?.messages,
    );
  });

  it("keeps a hidden tool executable through the coherent host registry", async () => {
    const { calls } = await runTurn({
      tools: catalog(),
      script: [toolCallMessage("c1", "beta"), finalMessage()],
      include: ["alpha"],
    });
    // The provider never sees beta...
    expect(toolNames(calls[0].tools)).toEqual(["alpha"]);
    // ...yet a call naming it still executes and its result reaches history.
    expect(
      calls[1].messages
        .filter((message) => message.role === "tool")
        .map((message) => message.tool_call_id),
    ).toEqual(["c1"]);
  });

  it("reports toolSchemaBytesByTool for the visible tools only", async () => {
    const { transcript } = await runTurn({
      tools: catalog(),
      script: [finalMessage()],
      include: ["gamma", "alpha"],
    });
    const ledger = ledgers(transcript)[0];
    expect(Object.keys(ledger.toolSchemaBytesByTool)).toEqual([
      "alpha",
      "gamma",
    ]);
    expect(ledger.toolCount).toBe(2);
  });

  it("counts exact UTF-8 schema bytes even with Unicode descriptions", async () => {
    const { calls, transcript } = await runTurn({
      tools: [
        fakeAdapter("unicode_tool", "Legge i file è ✓ 日本語 — descrizione"),
        fakeAdapter("plain_tool", "plain"),
      ],
      script: [finalMessage()],
      include: ["unicode_tool"],
    });
    const ledger = ledgers(transcript)[0];
    const sent = calls[0].tools;
    expect(ledger.toolSchemaBytesByTool.unicode_tool).toBe(
      utf8Bytes(JSON.stringify(sent[0])),
    );
    expect(ledger.toolSchemaBytes).toBe(utf8Bytes(JSON.stringify(sent)));
    expect(ledger.toolSchemaBytesByTool.plain_tool).toBeUndefined();
  });

  it("E2E: routing measurably reduces toolSchemaBytes without a real model", async () => {
    const verbose = (name: string) =>
      fakeAdapter(name, `${name}: ${"schema payload ".repeat(20)}`);
    const tools = [
      verbose("alpha"),
      verbose("beta"),
      verbose("gamma"),
      verbose("delta"),
      verbose("epsilon"),
    ];
    const full = await runTurn({ tools, script: [finalMessage()] });
    const routed = await runTurn({
      tools,
      script: [finalMessage()],
      include: ["alpha", "gamma"],
    });
    const fullLedger = ledgers(full.transcript)[0];
    const routedLedger = ledgers(routed.transcript)[0];

    expect(fullLedger.toolCount).toBe(6); // five tools + update_plan
    expect(routedLedger.toolCount).toBe(2);
    expect(routedLedger.toolSchemaBytes).toBeLessThan(
      fullLedger.toolSchemaBytes,
    );
    // Per-tool values exclude array delimiters/commas, so they stay below the
    // total; the total is the full JSON.stringify(tools).
    const routedSum = Object.values(
      routedLedger.toolSchemaBytesByTool,
    ).reduce((a, b) => a + b, 0);
    expect(routedLedger.toolSchemaBytes).toBeGreaterThan(routedSum);
    expect(routedLedger.toolSchemaBytes).toBe(
      utf8Bytes(JSON.stringify(routed.calls[0].tools)),
    );
  });
});

/**
 * P1B conditional groups: "load extra tool groups only when the task needs
 * them", resolved once before the first generation and frozen afterwards.
 */
describe("conditional tool groups (P1B)", () => {
  const gitGroup: ToolRoutingGroup = {
    name: "git",
    include: ["gamma", "delta"],
    when: ["git", "commit"],
  };

  it("keeps a group hidden when the opening request never mentions it", async () => {
    const { calls, transcript } = await runTurn({
      tools: catalog(),
      script: [finalMessage()],
      include: ["alpha"],
      groups: [gitGroup],
      userText: "rename the helper in src/app.ts",
    });
    expect(toolNames(calls[0].tools)).toEqual(["alpha"]);
    const resolved = transcript
      .all()
      .find((event) => event.type === "tool_routing_resolved");
    expect(resolved).toMatchObject({
      activatedGroups: [],
      visibleToolCount: 1,
      catalogToolCount: 6,
    });
  });

  it("adds the group when a trigger word appears, in catalog order", async () => {
    const { calls, transcript } = await runTurn({
      tools: catalog(),
      script: [finalMessage()],
      include: ["alpha"],
      groups: [gitGroup],
      userText: "check the git history before editing",
    });
    // Catalog order, not allowlist order and not group order.
    expect(toolNames(calls[0].tools)).toEqual(["alpha", "gamma", "delta"]);
    expect(
      transcript.all().find((event) => event.type === "tool_routing_resolved"),
    ).toMatchObject({ activatedGroups: ["git"], visibleToolCount: 3 });
  });

  it("matches whole words only, so 'git' does not fire on 'legitimate'", async () => {
    const { calls } = await runTurn({
      tools: catalog(),
      script: [finalMessage()],
      include: ["alpha"],
      groups: [gitGroup],
      userText: "this is a legitimate refactor of digits",
    });
    expect(toolNames(calls[0].tools)).toEqual(["alpha"]);
  });

  it("ignores case and punctuation around the trigger word", async () => {
    const { calls } = await runTurn({
      tools: catalog(),
      script: [finalMessage()],
      include: ["alpha"],
      groups: [gitGroup],
      userText: "Please COMMIT, then stop.",
    });
    expect(toolNames(calls[0].tools)).toEqual(["alpha", "gamma", "delta"]);
  });

  it("freezes the catalog: a later turn cannot widen or narrow it", async () => {
    const { generate, calls } = recording([
      finalMessage("first"),
      finalMessage("second"),
    ]);
    const orchestrator = new TurnOrchestrator({
      generate,
      tools: catalog(),
      transcript: new Transcript(),
      systemMessage: "system",
      toolRouting: { include: ["alpha"], groups: [gitGroup] },
    });
    await orchestrator.runTurn("rename the helper");
    // The second turn names the trigger word; the schema must not move,
    // because re-shaping it would invalidate the whole reusable prefix.
    await orchestrator.runTurn("now inspect the git log");
    expect(toolNames(calls[0].tools)).toEqual(["alpha"]);
    expect(toolNames(calls[1].tools)).toEqual(["alpha"]);
  });

  it("a resumed chat reproduces the catalog its opening request earned", async () => {
    const { calls } = await runTurn({
      tools: catalog(),
      script: [finalMessage()],
      include: ["alpha"],
      groups: [gitGroup],
      // The resumed conversation opened with the trigger word; the new turn
      // does not mention it, and the catalog still has to match the cached one.
      initialHistory: [
        { role: "user", content: "review the git history" },
        { role: "assistant", content: "done" },
      ],
      userText: "now rename the helper",
    });
    expect(toolNames(calls[0].tools)).toEqual(["alpha", "gamma", "delta"]);
  });

  it("records the resolution once per session, never per turn", async () => {
    const { generate } = recording([finalMessage(), finalMessage()]);
    const transcript = new Transcript();
    const orchestrator = new TurnOrchestrator({
      generate,
      tools: catalog(),
      transcript,
      systemMessage: "system",
      toolRouting: { include: ["alpha"], groups: [gitGroup] },
    });
    await orchestrator.runTurn("first");
    await orchestrator.runTurn("second");
    expect(
      transcript
        .all()
        .filter((event) => event.type === "tool_routing_resolved"),
    ).toHaveLength(1);
  });

  it("rejects a group naming a tool the host does not register", () => {
    expect(
      () =>
        new TurnOrchestrator({
          generate: async () => ({
            message: finalMessage(),
            finishReason: "stop",
          }),
          tools: catalog(),
          transcript: new Transcript(),
          toolRouting: {
            include: ["alpha"],
            groups: [{ name: "git", include: ["nope"], when: ["git"] }],
          },
        }),
    ).toThrow(ConfigError);
  });

  it("rejects an empty trigger list, which could never activate", () => {
    expect(
      () =>
        new TurnOrchestrator({
          generate: async () => ({
            message: finalMessage(),
            finishReason: "stop",
          }),
          tools: catalog(),
          transcript: new Transcript(),
          toolRouting: {
            include: ["alpha"],
            groups: [{ name: "git", include: ["gamma"], when: [] }],
          },
        }),
    ).toThrow(ConfigError);
  });

  it("rejects an explicitly empty group list at the programmatic boundary", () => {
    expect(
      () =>
        new TurnOrchestrator({
          generate: async () => ({
            message: finalMessage(),
            finishReason: "stop",
          }),
          tools: catalog(),
          transcript: new Transcript(),
          toolRouting: { include: ["alpha"], groups: [] },
        }),
    ).toThrow(/groups must not be empty/);
  });

  it("rejects duplicate triggers at the programmatic boundary", () => {
    expect(
      () =>
        new TurnOrchestrator({
          generate: async () => ({
            message: finalMessage(),
            finishReason: "stop",
          }),
          tools: catalog(),
          transcript: new Transcript(),
          toolRouting: {
            include: ["alpha"],
            groups: [
              {
                name: "git",
                include: ["gamma"],
                when: ["commit", "commit"],
              },
            ],
          },
        }),
    ).toThrow(/when.*lists "commit" more than once/);
  });

  it("rejects two groups with the same name", () => {
    expect(
      () =>
        new TurnOrchestrator({
          generate: async () => ({
            message: finalMessage(),
            finishReason: "stop",
          }),
          tools: catalog(),
          transcript: new Transcript(),
          toolRouting: {
            include: ["alpha"],
            groups: [gitGroup, { ...gitGroup, include: ["epsilon"] }],
          },
        }),
    ).toThrow(ConfigError);
  });

  it("keeps a hidden group tool executable when the model names it", async () => {
    const { calls } = await runTurn({
      tools: catalog(),
      script: [toolCallMessage("c1", "gamma"), finalMessage()],
      include: ["alpha"],
      groups: [gitGroup],
      userText: "rename the helper",
    });
    expect(toolNames(calls[0].tools)).toEqual(["alpha"]);
    const answer = calls[1].messages.find(
      (message) => message.role === "tool",
    );
    expect(answer?.content).toContain("gamma ran");
  });
});
