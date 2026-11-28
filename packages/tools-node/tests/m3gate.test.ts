/**
 * M3 gate (the README's Architecture section): reproduce the failure shape
 * this project was built to rule out — a mutation on an already-conflicting
 * path, repeated, whose non-zero exit was historically swallowed — and prove
 * that telemetry (transcript), the LLM context, and the final turn result all
 * agree on `failed`. No layer may report success.
 *
 * Q2: the original vehicle was `create_directory` (mkdir EEXIST); after its
 * removal the gate used `apply_patch` Add File on an existing path (EEXIST).
 * Since apply_patch was removed it is `write_file`
 * onto a path that is a directory, refused with INVALID_PATH_KIND.
 */

import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  Transcript,
  TurnOrchestrator,
  type GenerateFn,
} from "@localharness/core";
import type { ChatMessage } from "@localharness/protocol";
import { createDefaultTools } from "../src/index.js";

function conflictingPatchCall(id: string): ChatMessage {
  return {
    role: "assistant",
    content: "",
    tool_calls: [
      {
        id,
        type: "function",
        function: {
          name: "write_file",
          arguments: JSON.stringify({ path: "src/existing", content: "hello\n" }),
        },
      },
    ],
  };
}

describe("M3 gate: repeated conflicting mutation on an existing path", () => {
  it("reports failed consistently across transcript, LLM context and turn result", async () => {
    const ws = await mkdtemp(join(tmpdir(), "localharness-m3-"));
    // The target already exists as a directory, so the write is refused.
    await mkdir(join(ws, "src", "existing"), { recursive: true });

    // Scripted model reproducing the incident: same conflicting write twice,
    // then it would happily claim success — it must never get that closing
    // turn.
    const script: ChatMessage[] = [
      conflictingPatchCall("c1"),
      conflictingPatchCall("c2"),
      { role: "assistant", content: "File created successfully!" },
    ];
    const generateCalls: ChatMessage[][] = [];
    const generate: GenerateFn = async (messages) => {
      generateCalls.push(messages.map((m) => ({ ...m })));
      const message = script.shift();
      if (!message) throw new Error("script exhausted");
      return {
        message,
        finishReason: message.tool_calls ? "tool_calls" : "stop",
      };
    };

    const transcript = new Transcript();
    const orchestrator = new TurnOrchestrator({
      generate,
      tools: createDefaultTools(ws),
      transcript,
      confirm: async () => true, // user approves the mutation attempts
      // Keep this gate focused on the repeated-failure stop itself rather than
      // coupling its two-call fixture to the more permissive product default.
      budget: { stopAfterRepeatedFailure: 2 },
    });

    const result = await orchestrator.runTurn("create src/existing");

    // 1. Turn result: the identical retry is refused without running, counts
    //    as the second failure in a row, and that ends the turn.
    expect(result.stopReason).toBe("budget_repeated_failures");
    expect(result.finalText).toBeUndefined();

    // 2. Transcript (UI/telemetry view): the real attempt failed with its code;
    //    the repeated proposal is closed honestly — failed, carrying the
    //    first failure — without another side effect.
    const finished = transcript
      .all()
      .filter((e) => e.type === "tool_call_finished");
    expect(finished.length).toBe(2);
    expect(finished[0]).toMatchObject({
      type: "tool_call_finished",
      outcome: {
        status: "failed",
        error: { code: "INVALID_PATH_KIND" },
      },
    });
    expect(finished[1]).toMatchObject({
      type: "tool_call_finished",
      outcome: {
        status: "failed",
        error: {
          code: "REPEATED_FAILED_CALL",
          message: expect.stringContaining("INVALID_PATH_KIND"),
        },
      },
    });

    // 3. LLM context view: the tool message fed back to the model on the
    //    second generate call says failed/INVALID_PATH_KIND, not succeeded.
    const secondCallMessages = generateCalls[1]!;
    const toolMessage = secondCallMessages.find((m) => m.role === "tool");
    expect(toolMessage).toBeDefined();
    expect(toolMessage!.content).toContain('"status":"failed"');
    expect(toolMessage!.content).toContain("INVALID_PATH_KIND");
    expect(toolMessage!.content).not.toContain("succeeded");

    // 4. The scripted success claim was never requested: only 2 generate calls.
    expect(generateCalls.length).toBe(2);
  });
});
