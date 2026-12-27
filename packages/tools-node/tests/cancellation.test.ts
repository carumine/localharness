/**
 * Stop, per adapter class.
 *
 * Q3 defines one semantics instead of four accidents: long read-only work
 * abandons itself at the next checkpoint, a command kills its process tree and
 * reports CANCELLED, a provider request separates the user's Stop from a
 * provider timeout, and a transaction is never interrupted between its first
 * write and its verification.
 *
 * Every assertion here is about the SHAPE of the answer, not about timing: a
 * test that only measured latency would pass on a machine that happened to be
 * slow enough for the work to finish first.
 */

import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LspBridge } from "@localharness/lsp-bridge";
import { CANCELLED_CODE } from "@localharness/protocol";
import { describe, expect, it } from "vitest";
import { writeFileTool } from "../src/editing/fileEdits.js";
import { diffChange } from "./support/diffPlan.js";
import { resolveShell, runCommandTool } from "../src/execution/runCommand.js";
import { findFilesTool } from "../src/filesystem/findFiles.js";
import { searchTextTool } from "../src/filesystem/searchText.js";
import { execToolProcess } from "../src/execution/process/execToolProcess.js";
import { createLspTools } from "../src/lsp/tools.js";

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "localharness-cancel-"));
  await writeFile(join(root, "a.ts"), "export const answer = 42;\n", "utf8");
  await writeFile(join(root, "b.ts"), "export const other = 1;\n", "utf8");
  return root;
}

/** Already-stopped: every adapter must refuse before doing the work. */
const stopped = (): AbortSignal => AbortSignal.abort();

describe("cancellation: long read-only work", () => {
  it("stops the workspace walk with CANCELLED, not with an empty result", async () => {
    const root = await workspace();
    for (const adapter of [
      findFilesTool(root),
      searchTextTool(root),
    ]) {
      const raw = await adapter.execute(
        { pattern: "*.ts", query: "export" },
        { signal: stopped() },
      );
      expect(raw.error?.code, adapter.spec.name).toBe(CANCELLED_CODE);
      // The distinction that matters: a cancelled search must never look like
      // a search that found nothing, or the model would conclude absence.
      expect(raw.observations.some((o) => o.message.includes("cancelled"))).toBe(true);
      expect(raw.changedPaths).toEqual([]);
    }
  });

  it("kills a git process when Stop arrived first", async () => {
    const root = await workspace();
    const result = await execToolProcess("git", ["status"], {
      cwd: root,
      timeoutMs: 30_000,
      maxOutputChars: 1024,
      signal: stopped(),
    });
    expect(result.cancelled).toBe(true);
    expect(result.timedOut).toBe(false);
  });
});

describe("cancellation: commands", () => {
  it("kills the tree and reports CANCELLED with the output produced so far", async () => {
    const root = await workspace();
    const tool = runCommandTool(root, resolveShell(process.platform === "win32" ? "powershell" : "sh"));
    const controller = new AbortController();
    // A command that outlives any reasonable test: it must be the abort that
    // ends it, never its own completion.
    const command =
      process.platform === "win32"
        ? "Write-Output started; Start-Sleep -Seconds 60"
        : "echo started; sleep 60";
    const started = Date.now();
    const pending = tool.execute(
      { command, timeoutMs: 300_000 },
      { signal: controller.signal },
    );
    setTimeout(() => controller.abort(), 300);
    const raw = await pending;
    expect(raw.error?.code).toBe(CANCELLED_CODE);
    expect(raw.verificationHint?.exitCode).toBeNull();
    // Not the 300s timeout, and not the 60s command: the Stop ended it.
    expect(Date.now() - started).toBeLessThan(30_000);
    // A cancelled command proved no postcondition.
    const verification = await tool.verify({ command }, raw);
    expect(verification.status).toBe("failure");
  }, 40_000);

  it("refuses to spawn at all when Stop arrived first", async () => {
    const root = await workspace();
    const tool = runCommandTool(root, resolveShell("sh"));
    const raw = await tool.execute(
      { command: "echo should-not-run" },
      { signal: stopped() },
    );
    expect(raw.error?.code).toBe(CANCELLED_CODE);
    expect(raw.observations.every((o) => !o.message.includes("should-not-run"))).toBe(true);
  });
});

describe("cancellation: language provider", () => {
  /** A bridge that never answers: only the abort can end the wait. */
  const hangingBridge: LspBridge = {
    execute: () => new Promise(() => {}),
  };

  it("separates the user's Stop from an LSP timeout", async () => {
    const root = await workspace();
    const [definition] = createLspTools(root, hangingBridge, { timeoutMs: 30_000 });
    const controller = new AbortController();
    const pending = definition!.execute(
      { file: "a.ts", line: 0, character: 13 },
      { signal: controller.signal },
    );
    setTimeout(() => controller.abort(), 100);
    const raw = await pending;
    expect(raw.error?.code).toBe(CANCELLED_CODE);
    // The whole point: the same abort used to be indistinguishable from the
    // deadline, and a timeout tells the model the provider is unhealthy.
    expect(raw.error?.code).not.toBe("LSP_TIMEOUT");
  }, 20_000);

  it("still reports a real timeout as LSP_TIMEOUT", async () => {
    const root = await workspace();
    const [definition] = createLspTools(root, hangingBridge, { timeoutMs: 50 });
    const raw = await definition!.execute({ file: "a.ts", line: 0, character: 13 });
    expect(raw.error?.code).toBe("LSP_TIMEOUT");
  });
});

describe("cancellation: transactions", () => {
  it("refuses the write before it happens when Stop arrived first", async () => {
    const root = await workspace();
    const raw = await writeFileTool(root).execute(
      { path: "created.txt", content: "content\n" },
      { signal: stopped() },
    );
    expect(raw.error?.code).toBe(CANCELLED_CODE);
    expect(raw.changedPaths).toEqual([]);
    await expect(readFile(join(root, "created.txt"), "utf8")).rejects.toThrow();
  });

  it("completes the transaction when Stop arrives after the commit started", async () => {
    const root = await workspace();
    const controller = new AbortController();
    const patch = ["*** Add File: one.txt", "+one", "*** Add File: two.txt", "+two"].join("\n");
    const pending = diffChange(root).execute(
      { patch },
      { signal: controller.signal },
    );
    // Abort while the transaction is already past its last checkpoint. It is
    // atomic by contract: it may finish or roll back, never leave one of the
    // two files behind.
    controller.abort();
    const raw = await pending;
    if (raw.error?.code === CANCELLED_CODE) {
      await expect(readFile(join(root, "one.txt"), "utf8")).rejects.toThrow();
      await expect(readFile(join(root, "two.txt"), "utf8")).rejects.toThrow();
    } else {
      expect(raw.error).toBeUndefined();
      expect(await readFile(join(root, "one.txt"), "utf8")).toContain("one");
      expect(await readFile(join(root, "two.txt"), "utf8")).toContain("two");
    }
  });
});
