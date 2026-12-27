/**
 * The changes a host's agent made to files, kept so a client on another
 * machine can see them and take the last ones back.
 *
 * The editor reviews a verified mutation before the turn goes on (Accept or
 * Undo). A web host has nobody to wait for: its changes are written when they
 * verify. What it can still offer is the same evidence afterwards. This
 * journal captures it with the editor's own snapshots — the complete state of
 * every named path before the tool runs, and after it verifies — so a client
 * can show a real before/after diff and restore the before-state.
 *
 * Rules, the same as the editor's Undo and the CLI's `/undo`:
 *
 * - **Conditional.** A restore happens only while every path still matches
 *   the after-state that was recorded; a newer change (by the user, another
 *   chat, a command) turns it into a conflict, never an overwrite. The restore
 *   is verified against the before-state, and a failed write rolls the
 *   after-state back.
 * - **Newest first.** Only the newest reversible change of a chat can be
 *   undone; "all" walks back from there and stops at the first one that does
 *   not restore.
 * - **Inside the workspace.** Every path was resolved inside the workspace
 *   when it was captured, and is resolved again before a restore writes it: a
 *   path that now leads elsewhere is a conflict.
 *
 * What it is not: a store. It lives in the host's memory, bounded, and is lost
 * when the host stops. Changes made before that are not listed (nothing holds
 * their before-state), and file contents never reach the disk through it, so
 * a profile that encrypts its chats at rest is not undermined by a plaintext
 * copy of the files they touched.
 */

import { randomUUID } from "node:crypto";
import { chmod, lstat, stat } from "node:fs/promises";
import { relative, resolve } from "node:path";
import type {
  PolicyDecision,
  RawExecution,
  ToolCallRequest,
  ToolOutcome,
} from "@localharness/protocol";
import {
  capturePatchReviewSnapshots,
  finalizeEditSnapshots,
  finalizePatchReviewSnapshots,
  resolveRealWithinWorkspace,
  undoEditSnapshots,
  undoPatchReviewSnapshots,
  type EditSnapshot,
  type EditSnapshotBefore,
  type PatchReviewSnapshot,
  type WorkspacePolicy,
} from "@localharness/tools-node";

/** The file tools whose changes are journaled: the ones the editor reviews. */
export const JOURNALED_FILE_TOOLS: ReadonlySet<string> = new Set([
  "edit_file",
  "write_file",
  "delete_file",
]);

/** The tools that name one file in `path` and may create or remove it. */
const SINGLE_FILE_TOOLS: ReadonlySet<string> = new Set(["edit_file", "write_file", "delete_file"]);

export interface ChangeJournalLimits {
  /** Before plus after of one change; above it the change is listed without diff or undo. */
  maxChangeBytes: number;
  /** All the contents held by the journal; the oldest are dropped first. */
  maxHeldBytes: number;
  /** Changes remembered at all, across chats; the oldest are forgotten first. */
  maxChanges: number;
  /** One side of one file served to a client. */
  maxServedFileBytes: number;
}

export const DEFAULT_CHANGE_JOURNAL_LIMITS: ChangeJournalLimits = {
  maxChangeBytes: 8 * 1024 * 1024,
  maxHeldBytes: 64 * 1024 * 1024,
  maxChanges: 500,
  maxServedFileBytes: 2 * 1024 * 1024,
};

/** How the most changes "Undo all" takes back in one request. */
export const MAX_UNDO_ALL = 100;

export type ChangeKind = "added" | "modified" | "deleted";

export interface ChangeFileView {
  path: string;
  change: ChangeKind;
  beforeBytes: number;
  afterBytes: number;
}

/** One verified mutation, as a client lists it. */
export interface ChangeView {
  /** Journal id, unique in this host process. */
  id: string;
  /** The tool call that made it: where a client hangs its card. */
  callId: string;
  tool: string;
  /** ISO-8601, when it verified. */
  at: string;
  files: ChangeFileView[];
  /** Whether before and after are held, so a diff can be shown. */
  diff: boolean;
  /**
   * `next`: the change "Undo" takes back now. `earlier`: reversible, after the
   * newer ones. `none`: not reversible, with `reason`.
   */
  undo: "next" | "earlier" | "none";
  reason?: string;
}

/** What `GET /api/changes` answers. */
export type ChangesReply =
  | {
      available: true;
      /** When this host process started journaling: older changes are not listed. */
      since: string;
      changes: ChangeView[];
      /** Whether an Undo would be admitted right now, and why not. */
      undo: { allowed: boolean; reason?: string };
    }
  | { available: false; reason: string };

/** One side of one changed file. */
export type ChangeFileContent =
  | { status: "ok"; exists: boolean; content: string; bytes: number }
  | { status: "not_found" }
  | { status: "too_large"; bytes: number; limit: number };

/** The outcome of one undo, in the words of the transcript event it becomes. */
export interface ChangeUndoResult {
  id: string;
  status: "restored" | "conflict" | "failed";
  paths: string[];
  detail: string;
}

type Snapshots =
  | { kind: "patch"; snapshots: PatchReviewSnapshot[] }
  | { kind: "edit"; snapshots: EditSnapshot[] };

interface Entry {
  id: string;
  chat: string;
  callId: string;
  tool: string;
  at: string;
  files: ChangeFileView[];
  /** Absent when the change cannot be shown or undone; `reason` says why. */
  held?: Snapshots;
  heldBytes: number;
  reason?: string;
  /** Permission bits of each path that existed before, so a recreated file gets them back. */
  modes?: Map<string, number>;
}

/** What `prepare` hands to `record` through the orchestrator. */
interface Prepared {
  journal: true;
  snapshots?: Awaited<ReturnType<typeof capturePatchReviewSnapshots>>;
  /** Permission bits of the path before the write, when it existed. */
  mode?: number;
  error?: string;
}

/** The workspace refused a restore: the rule that refused it, for the client. */
export class ChangeUndoRefused extends Error {
  constructor(readonly code: "policy_denied", message: string) {
    super(message);
    this.name = "ChangeUndoRefused";
  }
}

export class ChangeJournal {
  private entries: Entry[] = [];
  private heldBytes = 0;
  /** When this journal started: changes older than this are not known to it. */
  readonly since = new Date().toISOString();

  constructor(
    private readonly workspaceRoot: string,
    private readonly limits: ChangeJournalLimits = DEFAULT_CHANGE_JOURNAL_LIMITS,
  ) {}

  /**
   * beforeExecute hook: the complete state of the path a single-file tool
   * names, before it writes. Never throws: a snapshot that cannot be taken
   * costs the diff and the undo of that change, not the change itself.
   */
  async prepare(request: ToolCallRequest): Promise<unknown> {
    if (!SINGLE_FILE_TOOLS.has(request.name)) return undefined;
    const path = request.arguments.path;
    if (typeof path !== "string" || path.trim() === "") return undefined;
    try {
      // Sized before it is read: a file the journal would not keep anyway is
      // not loaded into memory just to be dropped.
      const absolute = resolve(this.workspaceRoot, path);
      const info = await stat(absolute).catch(() => undefined);
      if (info?.isFile() && info.size > this.limits.maxChangeBytes) {
        return { journal: true, error: `the file is larger than the ${this.limits.maxChangeBytes} bytes the journal keeps` } satisfies Prepared;
      }
      return {
        journal: true,
        snapshots: await capturePatchReviewSnapshots(this.workspaceRoot, [path]),
        ...(info?.isFile() ? { mode: info.mode & 0o777 } : {}),
      } satisfies Prepared;
    } catch (error) {
      return { journal: true, error: firstLine(error) } satisfies Prepared;
    }
  }

  /**
   * reviewOutcome hook, after verification: record a succeeded mutation of a
   * journaled tool. Returns the entry when one was added, so the host can tell
   * its clients the list changed. Never throws and never alters the outcome.
   */
  async record(
    chat: string,
    request: ToolCallRequest,
    outcome: ToolOutcome,
    prepared: unknown,
    raw: RawExecution,
  ): Promise<ChangeView | undefined> {
    if (!JOURNALED_FILE_TOOLS.has(request.name)) return undefined;
    if (outcome.status !== "succeeded" || outcome.changedPaths.length === 0) return undefined;
    const entry: Entry = {
      id: randomUUID(),
      chat,
      callId: request.callId,
      tool: request.name,
      at: new Date().toISOString(),
      files: outcome.changedPaths.map((change) => ({
        path: normalize(this.workspaceRoot, change.path),
        change: change.operation === "create" ? "added" : change.operation === "delete" ? "deleted" : "modified",
        beforeBytes: 0,
        afterBytes: 0,
      })),
      heldBytes: 0,
    };
    try {
      const held = await this.finalize(request, prepared, raw);
      if (typeof held === "string") {
        entry.reason = held;
      } else {
        const covered = new Set(held.snapshots.map((snapshot) => normalize(this.workspaceRoot, snapshot.path)));
        const missing = entry.files.find((file) => !covered.has(file.path));
        if (missing) {
          entry.reason = `${missing.path} changed without a before-state the host could capture`;
        } else {
          entry.files = filesOf(this.workspaceRoot, held);
          const bytes = entry.files.reduce((total, file) => total + file.beforeBytes + file.afterBytes, 0);
          if (lossy(held)) {
            // Decoding replaced bytes with U+FFFD: a restore would write
            // something else and its verification (on the decoded text) would
            // still pass. No diff and no Undo rather than a false "restored".
            entry.reason = "a file is not UTF-8 text (binary or another encoding), so the host cannot restore it byte for byte";
          } else if (bytes > this.limits.maxChangeBytes) {
            entry.reason = `the change is larger than ${this.limits.maxChangeBytes} bytes, so the host did not keep it`;
          } else {
            entry.held = held;
            entry.heldBytes = bytes;
            const mode = (prepared as Prepared | undefined)?.mode;
            if (held.kind === "patch" && mode !== undefined && held.snapshots[0]?.before.exists) {
              entry.modes = new Map([[held.snapshots[0].absolutePath, mode]]);
            }
          }
        }
      }
    } catch (error) {
      entry.reason = `the after-state could not be read: ${firstLine(error)}`;
    }
    this.entries.push(entry);
    this.heldBytes += entry.heldBytes;
    this.enforceLimits();
    return this.view(entry, this.nextUndo(chat));
  }

  /** Drop every change of a chat, contents included: the chat was deleted. */
  forget(chat: string): void {
    for (const entry of this.entries) if (entry.chat === chat) this.heldBytes -= entry.heldBytes;
    this.entries = this.entries.filter((entry) => entry.chat !== chat);
  }

  /** The changes of one chat still in effect, oldest first. */
  list(chat: string): ChangeView[] {
    const next = this.nextUndo(chat);
    return this.entries.filter((entry) => entry.chat === chat).map((entry) => this.view(entry, next));
  }

  /** The id "Undo" would take back in this chat now, if any. */
  next(chat: string): string | undefined {
    return this.nextUndo(chat)?.id;
  }

  /**
   * One side of one file of one change of this chat. Served from the snapshot
   * in memory, never from the disk: the path must be one the change recorded,
   * so a client cannot name any other file.
   */
  file(chat: string, id: string, path: string, side: "before" | "after"): ChangeFileContent {
    const entry = this.entries.find((candidate) => candidate.id === id && candidate.chat === chat);
    if (!entry?.held) return { status: "not_found" };
    const state = stateOf(this.workspaceRoot, entry.held, normalize(this.workspaceRoot, path), side);
    if (!state) return { status: "not_found" };
    const bytes = Buffer.byteLength(state.content, "utf8");
    if (bytes > this.limits.maxServedFileBytes) {
      return { status: "too_large", bytes, limit: this.limits.maxServedFileBytes };
    }
    return { status: "ok", exists: state.exists, content: state.content, bytes };
  }

  /**
   * Restore the before-state of the newest reversible change of this chat.
   * `id`, when given, must be that change: a client that drew an older list
   * cannot take back something other than what it showed. The workspace
   * policy, when there is one, judges every restore as the write it is.
   */
  async undo(chat: string, id: string, policy?: WorkspacePolicy): Promise<ChangeUndoResult> {
    const entry = this.nextUndo(chat);
    if (!entry || entry.id !== id || !entry.held) {
      return { id, status: "conflict", paths: [], detail: "that change is no longer the next one to undo; reload the list" };
    }
    const paths = entry.files.map((file) => file.path);
    const label = paths.length === 1 ? paths[0]! : `${paths.length} files (${paths.join(", ")})`;
    if (policy) await this.checkPolicy(entry, policy);
    for (const snapshot of entry.held.snapshots) {
      // Captured inside the workspace; must still lead to the same place now.
      let current: string;
      try {
        current = await resolveRealWithinWorkspace(this.workspaceRoot, snapshot.path);
      } catch (error) {
        return { id, status: "conflict", paths, detail: `${snapshot.path}: ${firstLine(error)}; undo not applied` };
      }
      // resolveRealWithinWorkspace returns the lexical path, and a dangling
      // link counts as missing to the snapshot functions: a link here,
      // dangling or not, is never written through.
      const link = await lstat(snapshot.absolutePath).then((info) => info.isSymbolicLink(), () => false);
      if (current !== snapshot.absolutePath || link) {
        return { id, status: "conflict", paths, detail: `${snapshot.path} is now a symbolic link or another file; undo not applied` };
      }
    }
    const result = entry.held.kind === "patch"
      ? await undoPatchReviewSnapshots(entry.held.snapshots)
      : await undoEditSnapshots(entry.held.snapshots);
    if (result.status !== "restored") return { id, status: result.status, paths, detail: result.message };
    // A file the change deleted comes back with the permission bits it had.
    if (process.platform !== "win32") {
      for (const [absolutePath, mode] of entry.modes ?? []) await chmod(absolutePath, mode).catch(() => undefined);
    }
    this.entries = this.entries.filter((candidate) => candidate !== entry);
    this.heldBytes -= entry.heldBytes;
    return { id, status: "restored", paths, detail: `reverted ${entry.tool} · ${label}` };
  }

  private async checkPolicy(entry: Entry, policy: WorkspacePolicy): Promise<void> {
    if (!entry.held) return;
    for (const file of entry.files) {
      const before = stateOf(this.workspaceRoot, entry.held, file.path, "before");
      const request: ToolCallRequest = before?.exists
        ? { callId: `undo-${entry.id}`, name: "write_file", arguments: { path: file.path, content: before.content } }
        : { callId: `undo-${entry.id}`, name: "delete_file", arguments: { path: file.path } };
      const decision: PolicyDecision | undefined = await policy.evaluate(request, undefined);
      if (decision?.ruling === "denied") {
        throw new ChangeUndoRefused("policy_denied", `the workspace policy refuses to restore ${file.path}: ${decision.reason}`);
      }
    }
  }

  private nextUndo(chat: string): Entry | undefined {
    for (let index = this.entries.length - 1; index >= 0; index--) {
      const entry = this.entries[index]!;
      if (entry.chat === chat && entry.held) return entry;
    }
    return undefined;
  }

  private view(entry: Entry, next: Entry | undefined): ChangeView {
    return {
      id: entry.id,
      callId: entry.callId,
      tool: entry.tool,
      at: entry.at,
      files: entry.files.map((file) => ({ ...file })),
      diff: entry.held !== undefined,
      undo: !entry.held ? "none" : entry === next ? "next" : "earlier",
      ...(entry.reason ? { reason: entry.reason } : {}),
    };
  }

  private async finalize(request: ToolCallRequest, prepared: unknown, raw: RawExecution): Promise<Snapshots | string> {
    if (SINGLE_FILE_TOOLS.has(request.name)) {
      const ready = prepared as Prepared | undefined;
      if (ready?.journal !== true) return "no before-state was captured";
      if (ready.error || !ready.snapshots?.length) return `no before-state was captured: ${ready.error ?? "no path"}`;
      return { kind: "patch", snapshots: await finalizePatchReviewSnapshots(ready.snapshots) };
    }
    // Legacy edit tools, including old transcripts, report their own baselines
    // through private raw evidence.
    const baselines = raw.verificationHint?.reviewSnapshots;
    if (!Array.isArray(baselines) || baselines.length === 0) return "the tool reported no before-state";
    return { kind: "edit", snapshots: await finalizeEditSnapshots(baselines as EditSnapshotBefore[]) };
  }

  /** Oldest first: forget whole changes past the count, then drop contents past the bytes. */
  private enforceLimits(): void {
    while (this.entries.length > this.limits.maxChanges) {
      const dropped = this.entries.shift()!;
      this.heldBytes -= dropped.heldBytes;
    }
    for (const entry of this.entries) {
      if (this.heldBytes <= this.limits.maxHeldBytes) break;
      if (!entry.held) continue;
      this.heldBytes -= entry.heldBytes;
      entry.held = undefined;
      entry.heldBytes = 0;
      entry.reason = "dropped to keep the host's memory bounded";
    }
  }
}

/**
 * Why an Undo would be refused by the session's own policy, or undefined.
 * A profile that denies file writes denies the restore too: an Undo writes
 * files, and a deny is the profile's promise that nothing here writes any.
 * The session's deny mode refuses it the same way. `profile`, when given, is
 * the profile as written, so the answer can say which of the two refused.
 * The CLI's `/undo` applies the same rule.
 */
export function undoRefusedByPolicy(
  effective: { fileWritesPolicy: string },
  profile?: { fileWritesPolicy: string },
): string | undefined {
  if (effective.fileWritesPolicy !== "deny") return undefined;
  if (profile?.fileWritesPolicy === "deny") {
    return "the profile denies file writes, and an Undo writes files: it is refused too";
  }
  if (profile) {
    return "the session's deny mode denies file writes, and an Undo writes files: switch the permissions back to undo";
  }
  return "file writes are denied (by the profile or the session's deny mode), and an Undo writes files: it is refused too";
}

/** A decoded snapshot that lost bytes: U+FFFD marks what UTF-8 could not read. */
function lossy(held: Snapshots): boolean {
  const texts = held.kind === "patch"
    ? held.snapshots.flatMap((snapshot) => [snapshot.before.content, snapshot.after.content])
    : held.snapshots.flatMap((snapshot) => [snapshot.beforeContent, snapshot.afterContent]);
  return texts.some((text) => text.includes("\uFFFD"));
}

function filesOf(root: string, held: Snapshots): ChangeFileView[] {
  if (held.kind === "patch") {
    return held.snapshots.map((snapshot) => ({
      path: normalize(root, snapshot.path),
      change: !snapshot.before.exists ? "added" : !snapshot.after.exists ? "deleted" : "modified",
      beforeBytes: Buffer.byteLength(snapshot.before.content, "utf8"),
      afterBytes: Buffer.byteLength(snapshot.after.content, "utf8"),
    }));
  }
  return held.snapshots.map((snapshot) => ({
    path: normalize(root, snapshot.path),
    change: "modified",
    beforeBytes: Buffer.byteLength(snapshot.beforeContent, "utf8"),
    afterBytes: Buffer.byteLength(snapshot.afterContent, "utf8"),
  }));
}

function stateOf(
  root: string,
  held: Snapshots,
  path: string,
  side: "before" | "after",
): { exists: boolean; content: string } | undefined {
  if (held.kind === "patch") {
    const snapshot = held.snapshots.find((candidate) => normalize(root, candidate.path) === path);
    return snapshot?.[side];
  }
  const snapshot = held.snapshots.find((candidate) => normalize(root, candidate.path) === path);
  if (!snapshot) return undefined;
  return { exists: true, content: side === "before" ? snapshot.beforeContent : snapshot.afterContent };
}

/** A path as the workspace names it: relative, forward slashes, whatever spelling the tool was given. */
function normalize(root: string, path: string): string {
  return relative(root, resolve(root, path)).replaceAll("\\", "/");
}

function firstLine(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.split(/\r?\n/u, 1)[0] ?? text;
}
