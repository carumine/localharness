/**
 * The agent's file changes on a remote host, in the editor: a card on each
 * tool call that changed files, the before/after of each file in VS Code's
 * diff editor, and Undo of the newest change (or of all of them).
 *
 * In local mode the editor reviews a change before the turn goes on; on a web
 * host the change is already written when it verifies, so there is nothing to
 * accept. The card says so — "applied on <host>" — and keeps what still makes
 * sense: the diff, and an Undo the host performs with the same conditional
 * restore as the local one (see @localharness/host changeJournal.ts).
 *
 * Routes (apps/web/src/host/server.ts):
 *   GET  /api/changes                          the list for the current chat
 *   GET  /api/changes/file?id=&path=&side=     one side of one file
 *   POST /api/changes/undo  { id } | { all }   undo, refused during a turn
 * A host that answers 404 to the list predates them: the cards stay away and
 * the actions say the host needs updating.
 *
 * No VS Code import here: the editor plugs in through `RemoteChangesHost`, so
 * the tests drive this file against a fake host.
 */

import type { ChangesReply, ChangeView } from "@localharness/host";
import type { RemoteReply } from "./remoteClient.js";

/** The scheme of the read-only before/after documents. */
export const REMOTE_DIFF_SCHEME = "localharness-remote";

export interface RemoteChangesClient {
  get(path: string): Promise<RemoteReply>;
  post(path: string, body: Record<string, unknown>): Promise<RemoteReply>;
}

/** What the changes need from the editor. The two optional ones are VS Code's. */
export interface RemoteChangesHost {
  post(message: unknown): void;
  /** Open the diff editor on two `REMOTE_DIFF_SCHEME` documents. */
  openDiff?(left: string, right: string, title: string): Promise<void> | void;
  /** A modal question before an Undo: true goes ahead. */
  confirmUndo?(question: string, detail: string, action: string): Promise<boolean>;
}

export type DiffSide = "before" | "after";

/**
 * The URI of one side of one file, as a string: `localharness-remote:/<path>?id=…&side=…`.
 * The file's own path is the URI path, so the editor picks the language from
 * its extension and the tab shows its name.
 */
export function remoteDiffUri(id: string, path: string, side: DiffSide): string {
  const encoded = path.split("/").map(encodeURIComponent).join("/");
  return `${REMOTE_DIFF_SCHEME}:/${encoded}?${new URLSearchParams({ id, side }).toString()}`;
}

/** Back from the URI's path and query (as `vscode.Uri` splits them) to what to fetch. */
export function parseRemoteDiffUri(uri: { path: string; query: string }): { id: string; path: string; side: DiffSide } | undefined {
  const query = new URLSearchParams(uri.query);
  const id = query.get("id");
  const side = query.get("side");
  if (!id || (side !== "before" && side !== "after")) return undefined;
  const path = uri.path.replace(/^\/+/u, "");
  if (path === "") return undefined;
  return { id, path, side };
}

const TOO_OLD = (label: string) =>
  `${label} does not offer the changes of its chat (it predates them): update localharness-web there for diffs and Undo.`;

export class RemoteChanges {
  /** undefined until the host has answered once; false when it lacks the routes. */
  private supported: boolean | undefined;
  private changes: ChangeView[] = [];
  private undoState: { allowed: boolean; reason?: string } = { allowed: false };
  private timer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  /** The "host predates the changes" note is said once per connection to the editor. */
  private toldTooOld = false;

  constructor(
    private readonly client: RemoteChangesClient,
    private readonly host: RemoteChangesHost,
    private readonly label: string,
  ) {}

  /**
   * Ask for the list soon; a burst of stream messages costs one request.
   * `retry` asks a host that lacked the routes again: a bootstrap may come
   * from a host that was just updated and restarted.
   */
  scheduleRefresh(delayMs = 100, retry = false): void {
    if (retry && this.supported === false) this.supported = undefined;
    if (this.disposed || this.supported === false) return;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.refresh();
    }, delayMs);
  }

  /** Fetch the list and hand it to the webview, which draws the cards. */
  async refresh(): Promise<void> {
    if (this.disposed) return;
    const reply = await this.client.get("/api/changes");
    if (this.disposed) return;
    // An older host has no such route: 404, or 405 from its "not a POST"
    // branch, which is what localharness-web answers to an unknown GET.
    if (reply.status === 404 || reply.status === 405) {
      this.supported = false;
      this.changes = [];
      if (!this.toldTooOld) {
        this.toldTooOld = true;
        this.note(TOO_OLD(this.label), false);
      }
      return;
    }
    if (reply.status !== 200 || !reply.body) return;
    this.supported = true;
    const body = reply.body as unknown as ChangesReply;
    if (body.available !== true) {
      this.changes = [];
      this.post([], { allowed: false, reason: typeof body.reason === "string" ? body.reason : "not available" });
      return;
    }
    this.changes = Array.isArray(body.changes) ? body.changes.filter(isChange) : [];
    this.post(this.changes, body.undo ?? { allowed: false });
  }

  /** The text of one side, for the read-only document provider. */
  async content(id: string, path: string, side: DiffSide): Promise<string> {
    const query = new URLSearchParams({ id, path, side }).toString();
    const reply = await this.client.get(`/api/changes/file?${query}`);
    if (reply.status === 200 && reply.body) {
      return reply.body.exists === false ? "" : String(reply.body.content ?? "");
    }
    if (reply.status === 413) {
      return `[LocalHarness: ${path} is ${String(reply.body?.bytes ?? "too many")} bytes on ${this.label}, too large to show here.]\n`;
    }
    if (reply.status === 404) {
      return `[LocalHarness: ${this.label} no longer holds this version of ${path} (undone, or the host restarted).]\n`;
    }
    return `[LocalHarness: ${this.label} did not send ${path}: ${reply.status === 0 ? (reply.error ?? "no answer") : `HTTP ${reply.status}`}.]\n`;
  }

  /** Open the diff of one file of one change. */
  async showDiff(id: string, path: string): Promise<void> {
    if (this.supported === false) return this.note(TOO_OLD(this.label), false);
    const change = this.changes.find((candidate) => candidate.id === id);
    const file = change?.files.find((candidate) => candidate.path === path);
    if (!change || !file || !change.diff) {
      return this.note(`${this.label} holds no diff for ${path} in this chat any more.`, false);
    }
    if (!this.host.openDiff) return this.note("This editor cannot show the diff.", false);
    const what = file.change === "added" ? "added" : file.change === "deleted" ? "deleted" : "before ↔ after";
    await this.host.openDiff(
      remoteDiffUri(id, path, "before"),
      remoteDiffUri(id, path, "after"),
      `LocalHarness: ${path} on ${this.label} (${what})`,
    );
  }

  /**
   * Undo `id` (the change the card shows as next) or every change from the
   * newest back. Asked first, because the files on the host are rewritten.
   */
  async undo(target: { id: string } | { all: true }): Promise<void> {
    if (this.supported === false) return this.note(TOO_OLD(this.label), false);
    const count = "all" in target ? this.changes.filter((change) => change.undo !== "none").length : 1;
    const change = "id" in target ? this.changes.find((candidate) => candidate.id === target.id) : undefined;
    if ("id" in target && !change) return this.note("That change is no longer in the list.", false);
    const what = change
      ? `${change.tool} · ${change.files.map((file) => file.path).join(", ")}`
      : `${count} change(s) of this chat, newest first`;
    if (!this.host.confirmUndo) return this.note("This editor cannot ask for confirmation: Undo not sent.", false);
    const go = await this.host.confirmUndo(
      `Undo on ${this.label}?`,
      `${what}\n\nThe host restores the files only if they still match what the agent wrote; a newer change is never overwritten.`,
      "all" in target ? "Undo all" : "Undo",
    );
    if (this.disposed) return;
    // Declined: draw the cards again, so their buttons are enabled once more.
    if (!go) return this.post(this.changes, this.undoState);
    const reply = await this.client.post("/api/changes/undo", "all" in target ? { all: true } : { id: target.id });
    if (reply.status === 404 || reply.status === 405) {
      this.supported = false;
      this.note(TOO_OLD(this.label), false);
    } else if (reply.status === 200) {
      const results = Array.isArray(reply.body?.results) ? (reply.body.results as Array<Record<string, unknown>>) : [];
      const restored = results.filter((result) => result.status === "restored");
      const stopped = results.find((result) => result.status !== "restored");
      const lines = [
        ...restored.map((result) => `✓ ${String(result.detail)}`),
        ...(stopped ? [`✗ ${String(stopped.detail)}`] : []),
      ];
      this.note(lines.join("\n") || "Nothing was undone.", stopped === undefined && restored.length > 0);
    } else {
      const reason = typeof reply.body?.error === "string"
        ? reply.body.error
        : reply.status === 0
          ? `${this.label} is not reachable: ${reply.error ?? "no answer"}`
          : `HTTP ${reply.status}`;
      this.note(`Undo not applied: ${reason}.`, false);
    }
    await this.refresh();
  }

  /** What an old host answers to a review action, and a hint otherwise. */
  unavailableText(): string {
    return this.supported === false
      ? TOO_OLD(this.label)
      : "Remote mode: changes on the host are already written. Each one has its card on the tool call: View diff and Undo are there.";
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private post(changes: ChangeView[], undo: { allowed: boolean; reason?: string }): void {
    this.undoState = undo;
    this.host.post({ type: "remote_changes", label: this.label, changes, undo });
  }

  private note(text: string, ok: boolean): void {
    this.host.post({ type: "command_output", title: "Changes", text, ok });
  }
}

function isChange(value: unknown): value is ChangeView {
  if (typeof value !== "object" || value === null) return false;
  const change = value as Record<string, unknown>;
  return typeof change.id === "string" && typeof change.callId === "string" && Array.isArray(change.files);
}
