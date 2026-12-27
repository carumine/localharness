import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TurnOrchestrator, Transcript, type GenerateFn } from "@localharness/core";
import type { ChatMessage } from "@localharness/protocol";
import { viewImageTool } from "@localharness/tools-node";

describe("view_image failures in a turn", () => {
  it("returns a clear error to the model and lets the turn finish", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "localharness-view-image-turn-"));
    try {
      const sent: ChatMessage[][] = [];
      let generation = 0;
      const generate: GenerateFn = async (messages) => {
        sent.push(structuredClone(messages));
        generation += 1;
        if (generation === 1) {
          return {
            message: {
              role: "assistant",
              content: "",
              tool_calls: [{
                id: "c1",
                type: "function",
                function: { name: "view_image", arguments: JSON.stringify({ path: "../outside.png" }) },
              }],
            },
            finishReason: "tool_calls",
          };
        }
        return { message: { role: "assistant", content: "done" }, finishReason: "stop" };
      };
      const result = await new TurnOrchestrator({
        generate,
        tools: [viewImageTool(workspace)],
        transcript: new Transcript(),
      }).runTurn("look outside");

      expect(result.stopReason).toBe("completed");
      expect(sent[1]?.at(-1)?.content).toEqual(expect.stringContaining("PATH_OUTSIDE_WORKSPACE"));
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });
});
