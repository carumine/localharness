/**
 * Accept/Undo over the two single-file tools. They reach disk through the same
 * transaction as a patch and are reviewed with the same snapshots — which, for
 * write_file, have to hold a path that did not exist a moment ago.
 */

import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ToolAdapter, ToolCallRequest, ToolOutcome } from "@localharness/protocol";
import { editFileTool, writeFileTool } from "@localharness/tools-node";
import { ReviewCoordinator, REVIEWED_FILE_TOOLS } from "../src/chat/review.js";

const workspaces = new Set<string>();

async function workspace(files: Record<string, string> = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "localharness-review-"));
  workspaces.add(root);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), content, "utf8");
  }
  return root;
}

afterEach(async () => {
  await Promise.all([...workspaces].map((root) => rm(root, { recursive: true, force: true })));
  workspaces.clear();
});

/**
 * One reviewed call the way the session runs it: snapshot, execute, verify,
 * then the review — answered by `decision` as soon as the card is posted.
 */
async function reviewed(
  root: string,
  tool: ToolAdapter,
  args: Record<string, unknown>,
  decision: "accept" | "undo",
): Promise<{ outcome: ToolOutcome; posted: Array<Record<string, unknown>> }> {
  const posted: Array<Record<string, unknown>> = [];
  const coordinator: ReviewCoordinator = new ReviewCoordinator(root, (message) => {
    const event = message as Record<string, unknown>;
    posted.push(event);
    if (event.type === "review_requested") {
      queueMicrotask(() => coordinator.decide(event.reviewId as string, decision));
    }
  });
  const request: ToolCallRequest = { callId: "call-1", name: tool.spec.name, arguments: args };

  const prepared = await coordinator.prepare(request);
  const raw = await tool.execute(args);
  expect(raw.error).toBeUndefined();
  const verification = await tool.verify(args, raw);
  expect(verification.status).toBe("success");
  const outcome = await coordinator.review(
    request,
    { status: "succeeded", observations: raw.observations, changedPaths: raw.changedPaths, verification },
    prepared,
    raw,
  );
  return { outcome, posted };
}

describe("review of write_file and edit_file", () => {
  it("counts both among the tools reviewed inline", () => {
    expect(REVIEWED_FILE_TOOLS.has("write_file")).toBe(true);
    expect(REVIEWED_FILE_TOOLS.has("edit_file")).toBe(true);
  });

  it("keeps a new file on Accept and shows its size on the card", async () => {
    const root = await workspace();
    const { outcome, posted } = await reviewed(
      root,
      writeFileTool(root),
      { path: "src/new.ts", content: "export const a = 1;\n" },
      "accept",
    );

    expect(outcome.status).toBe("succeeded");
    expect(await readFile(join(root, "src/new.ts"), "utf8")).toBe("export const a = 1;\n");
    expect(posted[0]).toMatchObject({
      type: "review_requested",
      files: [{ path: "src/new.ts", beforeBytes: 0, afterBytes: 20 }],
    });
  });

  it("removes a file write_file created when the user chooses Undo", async () => {
    const root = await workspace();
    const { outcome } = await reviewed(
      root,
      writeFileTool(root),
      { path: "src/new.ts", content: "export const a = 1;\n" },
      "undo",
    );

    expect(outcome).toMatchObject({ status: "cancelled", error: { code: "USER_UNDONE" } });
    expect(outcome.changedPaths).toEqual([]);
    await expect(stat(join(root, "src/new.ts"))).rejects.toThrow();
  });

  it("puts back the bytes edit_file replaced when the user chooses Undo", async () => {
    const original = "export const a = 1;\r\nexport const b = 2;\r\n";
    const root = await workspace({ "a.ts": original });
    const { outcome } = await reviewed(
      root,
      editFileTool(root),
      { path: "a.ts", old_string: "a = 1", new_string: "a = 10" },
      "undo",
    );

    expect(outcome).toMatchObject({ status: "cancelled" });
    expect((outcome as { error: { message: string } }).error.message).toContain(
      "user undid edit_file for a.ts",
    );
    expect(await readFile(join(root, "a.ts"), "utf8")).toBe(original);
  });

  it("fails the outcome rather than keeping an edit it has no snapshot for", async () => {
    const root = await workspace({ "a.ts": "export const a = 1;\n" });
    const tool = editFileTool(root);
    const args = { path: "a.ts", old_string: "a = 1", new_string: "a = 2" };
    const raw = await tool.execute(args);
    const verification = await tool.verify(args, raw);

    const outcome = await new ReviewCoordinator(root, () => {}).review(
      { callId: "call-1", name: "edit_file", arguments: args },
      { status: "succeeded", observations: raw.observations, changedPaths: raw.changedPaths, verification },
      undefined,
      raw,
    );

    expect(outcome).toMatchObject({ status: "failed", error: { code: "REVIEW_PREPARE_MISSING" } });
  });
});
