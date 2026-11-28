/**
 * The change journal of a web host: what a remote client lists, diffs and
 * undoes. A tool call is simulated the way the orchestrator drives the hooks:
 * prepare before the write, record after a verified outcome.
 */

import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PathChange, RawExecution, ToolCallRequest, ToolOutcome } from "@localharness/protocol";
import type { WorkspacePolicy } from "@localharness/tools-node";
import {
  ChangeJournal,
  ChangeUndoRefused,
  DEFAULT_CHANGE_JOURNAL_LIMITS,
  undoRefusedByPolicy,
} from "../src/changeJournal.js";

let root: string;
let callIndex = 0;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lh-change-journal-"));
  callIndex = 0;
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function succeeded(changes: PathChange[]): ToolOutcome {
  return {
    status: "succeeded",
    observations: [],
    changedPaths: changes,
    verification: { status: "success", details: "content verified" },
  };
}

const RAW: RawExecution = { observations: [], changedPaths: [] };

/** One write_file, or a delete when `content` is undefined, through the journal hooks. */
async function tool(
  journal: ChangeJournal,
  chat: string,
  path: string,
  content: string | undefined,
): Promise<string> {
  const request: ToolCallRequest = {
    callId: `call_${callIndex++}`,
    name: content === undefined ? "delete_file" : "write_file",
    arguments: content === undefined ? { path } : { path, content },
  };
  const prepared = await journal.prepare(request);
  let operation: PathChange["operation"];
  if (content === undefined) {
    await rm(join(root, path));
    operation = "delete";
  } else {
    const existed = await readFile(join(root, path), "utf8").then(() => true, () => false);
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), content, "utf8");
    operation = existed ? "update" : "create";
  }
  const view = await journal.record(chat, request, succeeded([{ path, expectedKind: "file", operation }]), prepared, RAW);
  if (!view) throw new Error("not recorded");
  return view.id;
}

describe("ChangeJournal", () => {
  it("lists a chat's changes with their diff and only the newest as next", async () => {
    await writeFile(join(root, "a.txt"), "one\n");
    const journal = new ChangeJournal(root);
    const first = await tool(journal, "chat-1", "a.txt", "two\n");
    const second = await tool(journal, "chat-1", "src/b.txt", "new\n");
    await tool(journal, "chat-2", "c.txt", "other chat\n");

    const list = journal.list("chat-1");
    expect(list.map((change) => change.id)).toEqual([first, second]);
    expect(list[0]).toMatchObject({
      callId: "call_0",
      tool: "write_file",
      diff: true,
      undo: "earlier",
      files: [{ path: "a.txt", change: "modified", beforeBytes: 4, afterBytes: 4 }],
    });
    expect(list[1]).toMatchObject({ undo: "next", files: [{ path: "src/b.txt", change: "added", beforeBytes: 0 }] });
    expect(journal.next("chat-1")).toBe(second);

    expect(journal.file("chat-1", first, "a.txt", "before")).toEqual({ status: "ok", exists: true, content: "one\n", bytes: 4 });
    expect(journal.file("chat-1", first, "a.txt", "after")).toMatchObject({ content: "two\n" });
    expect(journal.file("chat-1", second, "src/b.txt", "before")).toMatchObject({ exists: false, content: "" });
  });

  it("serves only paths a change recorded, of the asking chat", async () => {
    await writeFile(join(root, "secret.txt"), "not changed\n");
    const journal = new ChangeJournal(root);
    const id = await tool(journal, "chat-1", "a.txt", "x\n");
    expect(journal.file("chat-1", id, "secret.txt", "before")).toEqual({ status: "not_found" });
    expect(journal.file("chat-1", id, "../outside.txt", "before")).toEqual({ status: "not_found" });
    expect(journal.file("chat-1", id, "/etc/passwd", "after")).toEqual({ status: "not_found" });
    expect(journal.file("chat-2", id, "a.txt", "after")).toEqual({ status: "not_found" });
    expect(journal.file("chat-1", "no-such-id", "a.txt", "after")).toEqual({ status: "not_found" });
    // The same file under another spelling is the same file.
    expect(journal.file("chat-1", id, "./a.txt", "after")).toMatchObject({ status: "ok", content: "x\n" });
  });

  it("undoes newest first, restoring created, modified and deleted files", async () => {
    await writeFile(join(root, "a.txt"), "one\n");
    await writeFile(join(root, "gone.txt"), "keep me\n");
    const journal = new ChangeJournal(root);
    const modified = await tool(journal, "chat-1", "a.txt", "two\n");
    const created = await tool(journal, "chat-1", "new.txt", "hello\n");
    const deleted = await tool(journal, "chat-1", "gone.txt", undefined);

    // Only the newest is admitted.
    expect((await journal.undo("chat-1", modified)).status).toBe("conflict");
    expect(await journal.undo("chat-1", deleted)).toMatchObject({ status: "restored", paths: ["gone.txt"] });
    expect(await readFile(join(root, "gone.txt"), "utf8")).toBe("keep me\n");
    expect(await journal.undo("chat-1", created)).toMatchObject({ status: "restored" });
    await expect(readFile(join(root, "new.txt"), "utf8")).rejects.toThrow();
    expect(await journal.undo("chat-1", modified)).toMatchObject({ status: "restored", detail: "reverted write_file · a.txt" });
    expect(await readFile(join(root, "a.txt"), "utf8")).toBe("one\n");
    expect(journal.list("chat-1")).toEqual([]);
    expect(journal.next("chat-1")).toBeUndefined();
  });

  it("never overwrites a newer change: conflict, file untouched, still next", async () => {
    const journal = new ChangeJournal(root);
    const id = await tool(journal, "chat-1", "a.txt", "agent\n");
    await writeFile(join(root, "a.txt"), "user edit\n");
    const result = await journal.undo("chat-1", id);
    expect(result.status).toBe("conflict");
    expect(result.detail).toMatch(/changed after/);
    expect(await readFile(join(root, "a.txt"), "utf8")).toBe("user edit\n");
    expect(journal.next("chat-1")).toBe(id);
  });

  it("refuses a restore through a path that now leads outside the workspace", async () => {
    const outside = await mkdtemp(join(tmpdir(), "lh-change-outside-"));
    try {
      const journal = new ChangeJournal(root);
      const id = await tool(journal, "chat-1", "dir/a.txt", "agent\n");
      await rm(join(root, "dir"), { recursive: true });
      await writeFile(join(outside, "a.txt"), "agent\n");
      await symlink(outside, join(root, "dir"));
      const result = await journal.undo("chat-1", id);
      expect(result.status).toBe("conflict");
      expect(await readFile(join(outside, "a.txt"), "utf8")).toBe("agent\n");
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("never restores through a dangling link that now stands where a deleted file was", async () => {
    const outside = await mkdtemp(join(tmpdir(), "lh-change-dangling-"));
    try {
      await writeFile(join(root, "gone.txt"), "keep me\n");
      const journal = new ChangeJournal(root);
      const id = await tool(journal, "chat-1", "gone.txt", undefined);
      await symlink(join(outside, "planted.txt"), join(root, "gone.txt"));
      const result = await journal.undo("chat-1", id);
      expect(result.status).toBe("conflict");
      await expect(readFile(join(outside, "planted.txt"), "utf8")).rejects.toThrow();
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("never restores through a link to another file of the workspace", async () => {
    await writeFile(join(root, "a.txt"), "before\n");
    const journal = new ChangeJournal(root);
    const id = await tool(journal, "chat-1", "a.txt", "after\n");
    // Another file with the same content as the after-state, and a.txt now a link to it.
    await writeFile(join(root, "other.txt"), "after\n");
    await rm(join(root, "a.txt"));
    await symlink(join(root, "other.txt"), join(root, "a.txt"));
    const result = await journal.undo("chat-1", id);
    expect(result.status).toBe("conflict");
    expect(result.detail).toMatch(/symbolic link/);
    expect(await readFile(join(root, "other.txt"), "utf8")).toBe("after\n");
  });

  it("lists a change to a file that is not UTF-8 without diff or undo, instead of a false restore", async () => {
    await writeFile(join(root, "image.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00, 0x80]));
    const journal = new ChangeJournal(root);
    const id = await tool(journal, "chat-1", "image.bin", "text now\n");
    const change = journal.list("chat-1").find((candidate) => candidate.id === id);
    expect(change).toMatchObject({ diff: false, undo: "none" });
    expect(change?.reason).toMatch(/not UTF-8/);
    expect(journal.next("chat-1")).toBeUndefined();
  });

  it("does not read a file larger than the journal keeps", async () => {
    await writeFile(join(root, "big.txt"), "x".repeat(64));
    const journal = new ChangeJournal(root, { ...DEFAULT_CHANGE_JOURNAL_LIMITS, maxChangeBytes: 16 });
    const prepared = await journal.prepare({ callId: "c", name: "write_file", arguments: { path: "big.txt", content: "y" } });
    expect(prepared).toMatchObject({ journal: true });
    expect((prepared as { snapshots?: unknown }).snapshots).toBeUndefined();
    expect((prepared as { error?: string }).error).toMatch(/larger than the 16 bytes/);
  });

  it.skipIf(process.platform === "win32")("gives a recreated file its permission bits back", async () => {
    await writeFile(join(root, "run.sh"), "#!/bin/sh\n");
    await chmod(join(root, "run.sh"), 0o750);
    const journal = new ChangeJournal(root);
    const id = await tool(journal, "chat-1", "run.sh", undefined);
    expect(await journal.undo("chat-1", id)).toMatchObject({ status: "restored" });
    expect((await stat(join(root, "run.sh"))).mode & 0o777).toBe(0o750);
  });

  it("forgets every change of a deleted chat, and only of that chat", async () => {
    const journal = new ChangeJournal(root);
    const gone = await tool(journal, "chat-1", "a.txt", "x\n");
    const kept = await tool(journal, "chat-2", "b.txt", "y\n");
    journal.forget("chat-1");
    expect(journal.list("chat-1")).toEqual([]);
    expect(journal.file("chat-1", gone, "a.txt", "after")).toEqual({ status: "not_found" });
    expect(journal.list("chat-2").map((change) => change.id)).toEqual([kept]);
  });

  it("lets the workspace policy refuse a restore as the write it is", async () => {
    await writeFile(join(root, "a.txt"), "before\n");
    const journal = new ChangeJournal(root);
    const id = await tool(journal, "chat-1", "a.txt", "after\n");
    const seen: ToolCallRequest[] = [];
    const policy: WorkspacePolicy = {
      path: "localharness.policy.yaml",
      ruleCount: 1,
      unstructuredTools: "deny",
      evaluate: async (request) => {
        seen.push(request);
        return { ruling: "denied", reason: "a.txt is protected" };
      },
    };
    await expect(journal.undo("chat-1", id, policy)).rejects.toBeInstanceOf(ChangeUndoRefused);
    expect(seen[0]).toMatchObject({ name: "write_file", arguments: { path: "a.txt", content: "before\n" } });
    expect(await readFile(join(root, "a.txt"), "utf8")).toBe("after\n");
  });

  it("lists an oversized change without diff or undo, and does not block the ones before it", async () => {
    const journal = new ChangeJournal(root, { ...DEFAULT_CHANGE_JOURNAL_LIMITS, maxChangeBytes: 16 });
    const small = await tool(journal, "chat-1", "small.txt", "ok\n");
    const large = await tool(journal, "chat-1", "large.txt", "x".repeat(64));
    const list = journal.list("chat-1");
    expect(list.find((change) => change.id === large)).toMatchObject({ diff: false, undo: "none" });
    expect(list.find((change) => change.id === large)?.reason).toMatch(/larger than 16 bytes/);
    expect(journal.next("chat-1")).toBe(small);
    expect(journal.file("chat-1", large, "large.txt", "after")).toEqual({ status: "not_found" });
  });

  it("caps what it serves and what it holds", async () => {
    const journal = new ChangeJournal(root, {
      ...DEFAULT_CHANGE_JOURNAL_LIMITS,
      maxServedFileBytes: 8,
      maxHeldBytes: 30,
      maxChanges: 3,
    });
    const first = await tool(journal, "chat-1", "a.txt", "0123456789\n");
    expect(journal.file("chat-1", first, "a.txt", "after")).toEqual({ status: "too_large", bytes: 11, limit: 8 });
    await tool(journal, "chat-1", "b.txt", "0123456789\n");
    await tool(journal, "chat-1", "c.txt", "0123456789\n");
    // The fourth pushes the count past 3 (a is forgotten) and the bytes past 30 (b loses its contents).
    await tool(journal, "chat-1", "d.txt", "0123456789\n");
    const list = journal.list("chat-1");
    expect(list.map((change) => change.files[0]!.path)).toEqual(["b.txt", "c.txt", "d.txt"]);
    expect(list.map((change) => change.diff)).toEqual([false, true, true]);
    expect(list.find((change) => !change.diff)?.reason).toMatch(/memory bounded/);
  });

  it("records nothing for a failed call, a read-only tool or an unchanged write", async () => {
    const journal = new ChangeJournal(root);
    const request: ToolCallRequest = { callId: "c", name: "write_file", arguments: { path: "a.txt", content: "x" } };
    const prepared = await journal.prepare(request);
    const failed: ToolOutcome = {
      status: "failed",
      observations: [],
      changedPaths: [],
      error: { code: "X", message: "no" },
    };
    expect(await journal.record("chat-1", request, failed, prepared, RAW)).toBeUndefined();
    expect(await journal.record("chat-1", request, succeeded([]), prepared, RAW)).toBeUndefined();
    const read: ToolCallRequest = { callId: "r", name: "read_file", arguments: { path: "a.txt" } };
    expect(await journal.prepare(read)).toBeUndefined();
    expect(await journal.record("chat-1", read, succeeded([{ path: "a.txt", expectedKind: "file", operation: "update" }]), undefined, RAW)).toBeUndefined();
    expect(journal.list("chat-1")).toEqual([]);
  });

  it("never fails the tool when the before-state cannot be captured", async () => {
    const journal = new ChangeJournal(root);
    const request: ToolCallRequest = { callId: "c", name: "write_file", arguments: { path: "../escape.txt", content: "x" } };
    const prepared = await journal.prepare(request);
    expect(prepared).toMatchObject({ journal: true });
    const view = await journal.record(
      "chat-1",
      request,
      succeeded([{ path: "../escape.txt", expectedKind: "file", operation: "create" }]),
      prepared,
      RAW,
    );
    expect(view).toMatchObject({ diff: false, undo: "none" });
    expect(view?.reason).toMatch(/no before-state/);
  });
});

describe("undoRefusedByPolicy", () => {
  it("refuses an undo where file writes are denied, and only there", () => {
    expect(undoRefusedByPolicy({ fileWritesPolicy: "deny" })).toMatch(/file writes are denied/);
    expect(undoRefusedByPolicy({ fileWritesPolicy: "deny" }, { fileWritesPolicy: "deny" })).toMatch(/the profile denies/);
    expect(undoRefusedByPolicy({ fileWritesPolicy: "deny" }, { fileWritesPolicy: "ask" })).toMatch(/session's deny mode/);
    expect(undoRefusedByPolicy({ fileWritesPolicy: "ask" })).toBeUndefined();
    expect(undoRefusedByPolicy({ fileWritesPolicy: "allow" })).toBeUndefined();
  });
});
