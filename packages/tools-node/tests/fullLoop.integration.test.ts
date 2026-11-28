/**
 * Full-loop integration: orchestrator + llama.cpp provider + a real tool,
 * against a scripted OpenAI-compatible server over REAL HTTP/SSE. Unit
 * tests prove each piece; this proves the seams — the streamed tool call
 * is assembled from fragments, executed, verified, and its outcome travels
 * back to the server inside the next request's messages.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Transcript, TurnOrchestrator, type GenerateFn } from "@localharness/core";
import { LlamaCppClient } from "@localharness/provider-llamacpp";
import { readFileTool } from "../src/filesystem/readFile.js";

/** Chat request bodies the fake server received, in order. */
const requests: Array<Record<string, any>> = [];
let server: Server;
let apiBase: string;

/** SSE chunks for turn 1: one read_file call, arguments split mid-JSON. */
const TOOL_CALL_TURN = [
  {
    choices: [
      {
        delta: {
          tool_calls: [
            {
              index: 0,
              id: "call_1",
              function: { name: "read_file", arguments: '{"pa' },
            },
          ],
        },
        finish_reason: null,
      },
    ],
  },
  {
    choices: [
      {
        delta: {
          tool_calls: [{ index: 0, function: { arguments: 'th":"hello.txt"}' } }],
        },
        finish_reason: null,
      },
    ],
  },
  {
    choices: [{ delta: {}, finish_reason: "tool_calls" }],
    usage: { prompt_tokens: 120, completion_tokens: 15 },
  },
];

/** SSE chunks for turn 2: the final streamed answer. */
const FINAL_TEXT_TURN = [
  { choices: [{ delta: { content: "The file" }, finish_reason: null }] },
  { choices: [{ delta: { content: " says: hi from disk" }, finish_reason: null }] },
  {
    choices: [{ delta: {}, finish_reason: "stop" }],
    usage: { prompt_tokens: 200, completion_tokens: 8 },
  },
];

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      if (req.url !== "/v1/chat/completions") {
        res.writeHead(404).end();
        return;
      }
      requests.push(JSON.parse(body));
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const script = requests.length === 1 ? TOOL_CALL_TURN : FINAL_TEXT_TURN;
      for (const event of script) res.write(`data: ${JSON.stringify(event)}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
});

describe("full loop over real HTTP", () => {
  it("streams a fragmented tool call, executes it and feeds the verified outcome back", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "localharness-fullloop-"));
    await writeFile(join(workspace, "hello.txt"), "hi from disk\n", "utf8");

    const client = new LlamaCppClient({ apiBase });
    const generate: GenerateFn = async (messages, tools, signal) => {
      for await (const event of client.streamChat({
        messages,
        tools,
        maxTokens: 512,
        signal,
      })) {
        if (event.type === "done") {
          return {
            message: event.turn.message,
            finishReason: event.turn.finishReason,
            metrics: event.turn.metrics,
          };
        }
      }
      throw new Error("stream ended without a done event");
    };

    const transcript = new Transcript();
    const result = await new TurnOrchestrator({
      generate,
      tools: [readFileTool(workspace)],
      transcript,
      systemMessage: "You are a test assistant.",
    }).runTurn("what does hello.txt say?");

    expect(result.stopReason).toBe("completed");
    expect(result.finalText).toBe("The file says: hi from disk");

    // The fragmented call was assembled and executed with verified success.
    const finished = transcript
      .all()
      .find((event) => event.type === "tool_call_finished") as {
      outcome: { status: string };
    };
    expect(finished.outcome.status).toBe("succeeded");

    // Both generations reached the HTTP server, tools declared on each.
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request.stream).toBe(true);
      expect(
        request.tools?.some(
          (tool: any) => tool?.function?.name === "read_file",
        ),
      ).toBe(true);
    }

    // The seam under test: the verified tool outcome (with the REAL file
    // content) came back to the server inside the second request.
    const toolMessages = (requests[1]!.messages as Array<Record<string, any>>).filter(
      (message) => message.role === "tool",
    );
    expect(toolMessages).toHaveLength(1);
    expect(toolMessages[0]!.tool_call_id).toBe("call_1");
    const payload = JSON.parse(toolMessages[0]!.content as string);
    expect(payload.status).toBe("succeeded");
    expect(payload.output).toContain("hi from disk");

    // The assistant message that proposed the call is replayed verbatim.
    const assistantWithCall = (requests[1]!.messages as Array<Record<string, any>>).find(
      (message) => Array.isArray(message.tool_calls),
    );
    expect(assistantWithCall?.tool_calls?.[0]?.function).toEqual({
      name: "read_file",
      arguments: '{"path":"hello.txt"}',
    });
  }, 15_000);
});
