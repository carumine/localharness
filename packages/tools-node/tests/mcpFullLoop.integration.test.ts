/**
 * MCP full-loop integration: orchestrator + connectMcpServers + the REAL
 * stdio client against a REAL scripted MCP server process. The HTTP/SSE seam
 * is already proven by fullLoop.integration.test.ts, so the model side is a
 * scripted GenerateFn here; what this file proves is the seam chain
 * config → spawn → handshake → tools/list → adapter → policy → tools/call →
 * verified outcome → tool message the next generation actually receives.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  policyFromConfig,
  Transcript,
  TurnOrchestrator,
  type GenerateFn,
} from "@localharness/core";
import { writeScriptedServer } from "./fixtures/scriptedMcpServer.js";
import type {
  ChatMessage,
  ToolCallRequest,
  TranscriptEvent,
} from "@localharness/protocol";
import { connectMcpServers, type McpRuntime } from "../src/mcp/tools.js";

let directory: string;
let runtime: McpRuntime;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "localharness-mcp-e2e-"));
  const serverPath = await writeScriptedServer(directory);
  runtime = await connectMcpServers(
    {
      servers: {
        fixture: {
          command: process.execPath,
          args: [serverPath],
          timeoutMs: 10_000,
        },
      },
    },
    { cwd: directory },
  );
});

afterAll(async () => {
  await runtime.close();
  await rm(directory, { recursive: true, force: true });
});

function assistantToolCall(name: string, argumentsJson: string): ChatMessage {
  return {
    role: "assistant",
    content: "",
    tool_calls: [
      {
        id: "call_1",
        type: "function",
        function: { name, arguments: argumentsJson },
      },
    ],
  };
}

interface LoopHarness {
  orchestrator: TurnOrchestrator;
  events: TranscriptEvent[];
  confirmed: ToolCallRequest[];
  /** Tool message (role "tool") received by the second generation. */
  toolMessageSeen: () => Record<string, unknown> | undefined;
}

/**
 * One-turn harness: generation 1 proposes the given call, generation 2
 * records the tool message it received and finishes. This mirrors how the
 * verified outcome must travel back into the model's context.
 */
function makeHarness(
  toolName: string,
  argumentsJson: string,
  mcpPolicy: "ask" | "allow" | "deny",
): LoopHarness {
  const events: TranscriptEvent[] = [];
  const confirmed: ToolCallRequest[] = [];
  let secondRequestMessages: ChatMessage[] | undefined;
  let generation = 0;

  const generate: GenerateFn = async (messages) => {
    generation += 1;
    if (generation === 1) {
      return {
        message: assistantToolCall(toolName, argumentsJson),
        finishReason: "tool_calls",
      };
    }
    secondRequestMessages = messages;
    return {
      message: { role: "assistant", content: "done" },
      finishReason: "stop",
    };
  };

  const orchestrator = new TurnOrchestrator({
    generate,
    tools: runtime.adapters,
    transcript: new Transcript((event) => events.push(event)),
    systemMessage: "test",
    policy: policyFromConfig({
      fileWritesPolicy: "ask",
      terminalPolicy: "ask",
      mcpPolicy,
      shell: "auto",
    }),
    confirm: async (request) => {
      confirmed.push(request);
      return true;
    },
  });

  return {
    orchestrator,
    events,
    confirmed,
    toolMessageSeen: () => {
      const toolMessage = secondRequestMessages?.find(
        (message) => message.role === "tool",
      );
      return toolMessage && typeof toolMessage.content === "string"
        ? (JSON.parse(toolMessage.content) as Record<string, unknown>)
        : undefined;
    },
  };
}

describe("MCP full loop over a real server process", () => {
  it("connected the fixture server and adapted its tools", () => {
    expect(runtime.failures).toEqual([]);
    expect(runtime.adapters.map((adapter) => adapter.spec.name)).toEqual([
      "mcp_fixture_echo_text",
      "mcp_fixture_always_fails",
      "mcp_fixture_slow_wait",
      "mcp_fixture_big_output",
    ]);
    for (const adapter of runtime.adapters) {
      expect(adapter.spec.category).toBe("mcp");
      expect(adapter.spec.readonly).toBe(false);
    }
  });

  it("reads resources through the runtime, typed failures for the rest", async () => {
    expect(
      runtime.summaries.some((line) => line.includes("2 resource(s)")),
    ).toBe(true);
    const alpha = await runtime.readResource("fixture", "mem://notes/alpha");
    expect(alpha.text).toBe("alpha resource text");
    await expect(
      runtime.readResource("ghost", "mem://notes/alpha"),
    ).rejects.toMatchObject({ code: "MCP_RPC_ERROR" });
    await expect(
      runtime.readResource("fixture", "mem://missing"),
    ).rejects.toMatchObject({ code: "MCP_RPC_ERROR" });
  });

  it("runs propose → ask → execute → verify → tool message end to end", async () => {
    const harness = makeHarness(
      "mcp_fixture_echo_text",
      '{"text":"e2e"}',
      "ask",
    );
    const result = await harness.orchestrator.runTurn("call the echo tool");
    expect(result.stopReason).toBe("completed");
    expect(result.finalText).toBe("done");

    // mcpPolicy=ask: the user was consulted exactly once for this call.
    expect(harness.confirmed.map((request) => request.name)).toEqual([
      "mcp_fixture_echo_text",
    ]);

    // The transcript records a verified, succeeded outcome.
    const finished = harness.events.find(
      (event) => event.type === "tool_call_finished",
    );
    expect(finished).toBeDefined();
    if (finished?.type !== "tool_call_finished") throw new Error("unreachable");
    expect(finished.outcome.status).toBe("succeeded");
    if (finished.outcome.status !== "succeeded") throw new Error("unreachable");
    expect(finished.outcome.verification.details).toContain(
      "NOT independently verified",
    );

    // And the SECOND generation received that outcome as its tool message.
    const seen = harness.toolMessageSeen();
    expect(seen).toMatchObject({ status: "succeeded", output: "echo: e2e" });
  });

  it("turns a server-declared tool failure into a failed outcome", async () => {
    const harness = makeHarness("mcp_fixture_always_fails", "{}", "allow");
    const result = await harness.orchestrator.runTurn("call the failing tool");
    expect(result.stopReason).toBe("completed");
    // allow: no confirmation prompt.
    expect(harness.confirmed).toEqual([]);
    const seen = harness.toolMessageSeen();
    expect(seen).toMatchObject({ status: "failed" });
    expect((seen?.error as { code?: string })?.code).toBe("MCP_TOOL_ERROR");
  });

  it("denies the call before it ever reaches the server", async () => {
    const harness = makeHarness("mcp_fixture_echo_text", '{"text":"x"}', "deny");
    const result = await harness.orchestrator.runTurn("try anyway");
    expect(result.stopReason).toBe("completed");
    expect(harness.confirmed).toEqual([]);
    const seen = harness.toolMessageSeen();
    expect(seen).toMatchObject({ status: "cancelled" });
    expect((seen?.error as { code?: string })?.code).toBe("POLICY_DENIED");
  });
});
